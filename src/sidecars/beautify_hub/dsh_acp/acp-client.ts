// DSH ACP client: spawns/connects one `dsh --profile acp` child process and multiplexes
// ACP sessions over it. Ported from agent-commander's acp-client.ts (DSH-only subset),
// plus the minimal spawn resolution helpers from its config/presets.ts.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  type AgentApp,
  type ClientConnection,
  type ClientContext,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type Stream,
  client as createAcpClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import {
  buildDshLlmOverlay,
  buildDshSandboxOverlay,
  isDshAcpCommand,
  isDshCommand,
  resolveDshTargetProfile,
} from './dsh-overlay.js';
import type {
  DshAcpClientConfig,
  DshAcpLaunchProfile,
  DshAcpLegacySessionModels,
  DshAcpModelOption,
  DshAcpParsedConfigOptions,
  DshAcpPermissionOption,
  DshAcpReasoningOption,
  DshAcpSessionListener,
  DshAcpToolCallInfo,
  DshAcpTransportFactory,
  DshAcpUsage,
} from './types.js';

const CLIENT_INFO = { name: 'agy-beautify', version: '2.3.4' };

// ---------------------------------------------------------------------------
// Spawn resolution (ported from agent-commander/src/server/config/presets.ts)
// ---------------------------------------------------------------------------

export interface SpawnSpec {
  executable: string;
  args: string[];
  env?: Record<string, string>;
  resolvedFrom?: string;
}

export interface CommandDetectionResult {
  installed: boolean;
  resolvedExecutable?: string;
}

export interface WindowsCmdShimParseOptions {
  existsSync?: (filePath: string) => boolean;
  isFile?: (filePath: string) => boolean;
  nodeExecutable?: string;
}

export interface ParsedWindowsCmdShim {
  kind: 'executable' | 'node-script';
  executable: string;
  prefixArgs: string[];
  suffixArgs: string[];
  env?: Record<string, string>;
  scriptPath?: string;
}

export interface PrepareSpawnInvocationOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  comSpec?: string;
}

export interface PreparedSpawnInvocation {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  shell: false;
  windowsVerbatimArguments?: boolean;
}

type CmdShimPathStyle = 'win32' | 'posix';

const UNRESOLVED_BATCH_VAR_RE = /%[^%\r\n]+%/;
const IGNORED_SHIM_ENV_KEYS = new Set(['dp0', '_prog', 'pathext', 'errorlevel', '_node']);
const NODE_SCRIPT_EXT_RE = /\.(?:[cm]?js)$/i;
const NODE_FLAGS_WITH_VALUE = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '--conditions',
  '-C',
  '--input-type',
  '--inspect-port',
  '--title',
  '--watch-path',
  '--test-reporter',
  '--test-reporter-destination',
  '--experimental-config-file',
]);
const CMD_FALLBACK_FORBIDDEN_CHAR_RE = /[\r\n\0]/;
const CMD_FALLBACK_META_RE = /([()!%^&"`<>|])/g;

function detectCmdShimPathStyle(dir: string): CmdShimPathStyle {
  return /^[A-Za-z]:[\\/]/.test(dir) || dir.startsWith('\\\\') || dir.includes('\\')
    ? 'win32'
    : 'posix';
}

function cmdShimDirWithTrailingSeparator(dir: string, style: CmdShimPathStyle): string {
  if (style === 'win32') {
    const normalized = path.win32.normalize(dir);
    return normalized.endsWith('\\') ? normalized : `${normalized}\\`;
  }
  const normalized = path.posix.normalize(dir.replace(/\\/g, '/'));
  return normalized.endsWith('/') ? normalized : `${normalized}/`;
}

function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function normalizeExpandedDp0Token(expanded: string, style: CmdShimPathStyle): string {
  if (style === 'win32') {
    const eqIndex = expanded.indexOf('=');
    if (eqIndex >= 0) {
      const prefix = expanded.slice(0, eqIndex + 1);
      const value = expanded.slice(eqIndex + 1);
      if (isWindowsAbsolutePath(value)) {
        return `${prefix}${path.win32.normalize(value)}`;
      }
    }
    if (isWindowsAbsolutePath(expanded)) {
      return path.win32.normalize(expanded);
    }
    return expanded.replace(/\\{2,}/g, '\\');
  }
  const eqIndex = expanded.indexOf('=');
  if (eqIndex >= 0) {
    const prefix = expanded.slice(0, eqIndex + 1);
    const value = expanded.slice(eqIndex + 1);
    if (value.startsWith('/')) {
      return `${prefix}${path.posix.normalize(value)}`;
    }
  }
  if (expanded.startsWith('/')) {
    return path.posix.normalize(expanded);
  }
  return expanded.replace(/\/{2,}/g, '/');
}

function expandCmdShimToken(raw: string, dp0: string, style: CmdShimPathStyle): string {
  if (!/%~dp0|%dp0%/i.test(raw)) {
    return raw;
  }
  let expanded = raw.replace(/%~dp0/gi, dp0).replace(/%dp0%/gi, dp0);
  if (style === 'posix') {
    expanded = expanded.replace(/\\/g, '/');
  }
  return normalizeExpandedDp0Token(expanded, style);
}

function resolveCmdShimPath(token: string, cmdDir: string, style: CmdShimPathStyle): string {
  if (style === 'win32') {
    return path.win32.resolve(cmdDir, token);
  }
  return path.posix.resolve(cmdDir, token.replace(/\\/g, '/'));
}

function splitCmdSegments(line: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if ((ch === '&' || ch === '|') && !inQuotes) {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

function stripCmdPrefixes(segment: string): string {
  let rest = segment.trim();
  for (;;) {
    const before = rest;
    rest = rest.replace(/^@\s*/, '');
    rest = rest.replace(/^call(?:\s+|$)/i, '');
    if (rest === before) {
      return rest.trim();
    }
  }
}

function tokenizeCmdShimLine(line: string): string[] | undefined {
  const tokens: string[] = [];
  let index = 0;
  while (index < line.length) {
    while (index < line.length && /\s/.test(line[index]!)) {
      index += 1;
    }
    if (index >= line.length) {
      break;
    }
    let token = '';
    let hasToken = false;
    while (index < line.length && !/\s/.test(line[index]!)) {
      if (line[index] === '"') {
        index += 1;
        while (index < line.length && line[index] !== '"') {
          token += line[index];
          index += 1;
        }
        if (index >= line.length) {
          return undefined;
        }
        index += 1;
        hasToken = true;
        continue;
      }
      token += line[index];
      index += 1;
      hasToken = true;
    }
    if (hasToken) {
      tokens.push(token);
    }
  }
  return tokens;
}

function hasUnquotedCmdRedirection(segment: string): boolean {
  let inQuotes = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (ch === '<' || ch === '>')) {
      return true;
    }
  }
  return false;
}

function updateCmdParenDepth(segment: string, depth: number): number {
  let inQuotes = false;
  let next = depth;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === '(') {
        next += 1;
      } else if (ch === ')') {
        next = Math.max(0, next - 1);
      }
    }
  }
  return next;
}

function parseCmdShimSetCommand(
  segment: string,
  dp0: string,
  style: CmdShimPathStyle,
): { key: string; value: string } | undefined {
  const trimmed = segment.trim();
  if (!/^set(?=\s|$)/i.test(trimmed)) {
    return undefined;
  }
  const rest = trimmed.slice(3).trimStart();
  if (!rest || /^\/[a-z]/i.test(rest)) {
    return undefined;
  }
  let assignment: string;
  if (rest.startsWith('"')) {
    const closing = rest.lastIndexOf('"');
    if (closing <= 0) {
      return undefined;
    }
    assignment = rest.slice(1, closing);
  } else {
    assignment = rest.trimEnd();
  }
  const eqIndex = assignment.indexOf('=');
  if (eqIndex <= 0) {
    return undefined;
  }
  const key = assignment.slice(0, eqIndex).trim();
  if (!key || /[\s"%]/.test(key)) {
    return undefined;
  }
  if (IGNORED_SHIM_ENV_KEYS.has(key.toLowerCase())) {
    return undefined;
  }
  const expandedValue = expandCmdShimToken(assignment.slice(eqIndex + 1), dp0, style);
  if (UNRESOLVED_BATCH_VAR_RE.test(expandedValue)) {
    return undefined;
  }
  return { key, value: expandedValue };
}

interface CmdShimInvocationContext {
  cmdDir: string;
  dp0: string;
  style: CmdShimPathStyle;
  nodeExecutable: string;
  fileExistsAsRegular: (filePath: string) => boolean;
}

function expandCmdShimArgs(rawArgs: string[], ctx: CmdShimInvocationContext): string[] | undefined {
  const expandedArgs: string[] = [];
  for (const raw of rawArgs) {
    const expanded = expandCmdShimToken(raw, ctx.dp0, ctx.style);
    if (UNRESOLVED_BATCH_VAR_RE.test(expanded)) {
      return undefined;
    }
    expandedArgs.push(expanded);
  }
  return expandedArgs;
}

function isGenericNodeShimCommand(rawExe: string): boolean {
  const trimmed = rawExe.trim();
  return /^%_prog%$/i.test(trimmed) || /^node(?:\.exe)?$/i.test(trimmed);
}

function parseNodeCmdShimInvocation(
  rawExe: string,
  expandedExe: string,
  rawArgs: string[],
  rawSuffix: string[],
  ctx: CmdShimInvocationContext,
): ParsedWindowsCmdShim | undefined {
  if (
    UNRESOLVED_BATCH_VAR_RE.test(expandedExe) &&
    !/^%_prog%$/i.test(rawExe.trim())
  ) {
    return undefined;
  }
  const expandedArgs = expandCmdShimArgs(rawArgs, ctx);
  const expandedSuffix = expandCmdShimArgs(rawSuffix, ctx);
  if (!expandedArgs || !expandedSuffix) {
    return undefined;
  }

  let scriptIndex = -1;
  let skipNext = false;
  for (let i = 0; i < expandedArgs.length; i += 1) {
    const token = expandedArgs[i]!;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token.startsWith('-')) {
      skipNext = NODE_FLAGS_WITH_VALUE.has(token);
      continue;
    }
    if (NODE_SCRIPT_EXT_RE.test(token)) {
      scriptIndex = i;
      break;
    }
    return undefined;
  }
  if (scriptIndex < 0) {
    return undefined;
  }
  const expandedScript = expandedArgs[scriptIndex]!;
  const scriptPath = resolveCmdShimPath(expandedScript, ctx.cmdDir, ctx.style);
  if (!NODE_SCRIPT_EXT_RE.test(scriptPath) || !ctx.fileExistsAsRegular(scriptPath)) {
    return undefined;
  }
  return {
    kind: 'node-script',
    executable: ctx.nodeExecutable,
    prefixArgs: [
      ...expandedArgs.slice(0, scriptIndex),
      scriptPath,
      ...expandedArgs.slice(scriptIndex + 1),
    ],
    suffixArgs: expandedSuffix,
    scriptPath,
  };
}

function parseCmdShimInvocation(
  segment: string,
  ctx: CmdShimInvocationContext,
): ParsedWindowsCmdShim | undefined {
  if (hasUnquotedCmdRedirection(segment)) {
    return undefined;
  }
  const tokens = tokenizeCmdShimLine(segment);
  if (!tokens || tokens.length === 0) {
    return undefined;
  }
  const splatIndex = tokens.indexOf('%*');
  if (splatIndex <= 0 || tokens.indexOf('%*', splatIndex + 1) !== -1) {
    return undefined;
  }
  const rawExe = tokens[0]!;
  const rawArgs = tokens.slice(1, splatIndex);
  const rawSuffix = tokens.slice(splatIndex + 1);
  const expandedExe = expandCmdShimToken(rawExe, ctx.dp0, ctx.style);

  if (isGenericNodeShimCommand(rawExe)) {
    return parseNodeCmdShimInvocation(rawExe, expandedExe, rawArgs, rawSuffix, ctx);
  }
  if (UNRESOLVED_BATCH_VAR_RE.test(expandedExe) || !/\.(?:exe|com)$/i.test(expandedExe)) {
    return undefined;
  }
  const exePath = resolveCmdShimPath(expandedExe, ctx.cmdDir, ctx.style);
  if (!/\.(?:exe|com)$/i.test(exePath) || !ctx.fileExistsAsRegular(exePath)) {
    return undefined;
  }
  const prefixArgs = expandCmdShimArgs(rawArgs, ctx);
  const suffixArgs = expandCmdShimArgs(rawSuffix, ctx);
  if (!prefixArgs || !suffixArgs) {
    return undefined;
  }
  return {
    kind: 'executable',
    executable: exePath,
    prefixArgs,
    suffixArgs,
  };
}

function defaultIsRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function parseWindowsCmdShimContent(
  content: string,
  cmdDir: string,
  options: WindowsCmdShimParseOptions = {},
): ParsedWindowsCmdShim | undefined {
  const style = detectCmdShimPathStyle(cmdDir);
  const dp0 = cmdShimDirWithTrailingSeparator(cmdDir, style);
  const checkExists = options.existsSync ?? existsSync;
  const checkIsFile =
    options.isFile ??
    (options.existsSync ? () => true : defaultIsRegularFile);
  const fileExistsAsRegular = (filePath: string): boolean =>
    checkExists(filePath) && checkIsFile(filePath);
  const ctx: CmdShimInvocationContext = {
    cmdDir,
    dp0,
    style,
    nodeExecutable: options.nodeExecutable ?? process.execPath,
    fileExistsAsRegular,
  };

  const env: Record<string, string> = {};
  let parenDepth = 0;
  for (const line of content.split(/\r\n|\n|\r/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine || /^(?:rem\b|::)/i.test(trimmedLine)) {
      continue;
    }
    for (const segment of splitCmdSegments(line)) {
      const topLevel = parenDepth === 0;
      const cleaned = stripCmdPrefixes(segment);
      if (cleaned) {
        const envAssignment = topLevel
          ? parseCmdShimSetCommand(cleaned, dp0, style)
          : undefined;
        if (envAssignment) {
          env[envAssignment.key] = envAssignment.value;
        } else if (cleaned.includes('%*')) {
          const parsed = parseCmdShimInvocation(cleaned, ctx);
          if (parsed) {
            return {
              ...parsed,
              ...(Object.keys(env).length > 0 ? { env: { ...env } } : {}),
            };
          }
        }
      }
      parenDepth = updateCmdParenDepth(segment, parenDepth);
    }
  }
  return undefined;
}

function dirnameForCmdShimPath(cmdPath: string): string {
  if (/^[A-Za-z]:[\\/]/.test(cmdPath) || cmdPath.includes('\\')) {
    return path.win32.dirname(cmdPath);
  }
  return path.dirname(cmdPath);
}

export function resolveWindowsCmdShim(cmdPath: string): ParsedWindowsCmdShim | undefined {
  if (!/\.(?:cmd|bat)$/i.test(cmdPath)) {
    return undefined;
  }
  try {
    const content = readFileSync(cmdPath, 'utf8');
    return parseWindowsCmdShimContent(content, dirnameForCmdShimPath(cmdPath));
  } catch {
    return undefined;
  }
}

function assertCmdFallbackTokenSafe(token: string): void {
  if (CMD_FALLBACK_FORBIDDEN_CHAR_RE.test(token)) {
    throw new Error(
      'Refusing to spawn Windows .cmd/.bat fallback with raw CR/LF/NUL characters in command line.',
    );
  }
}

function quoteCmdFallbackExecutable(token: string): string {
  assertCmdFallbackTokenSafe(token);
  return `"${token}"`;
}

function quoteCmdFallbackArgument(arg: string): string {
  assertCmdFallbackTokenSafe(arg);
  // C-runtime backslash/quote escaping, then double caret-escape cmd.exe
  // metacharacters because batch files parse %* a second time.
  let quoted = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  quoted = `"${quoted}"`;
  quoted = quoted.replace(CMD_FALLBACK_META_RE, '^$1');
  return quoted.replace(CMD_FALLBACK_META_RE, '^$1');
}

function mergeEnvCaseInsensitive(
  target: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv | undefined,
): void {
  if (!source) {
    return;
  }
  for (const [key, value] of Object.entries(source)) {
    const lowerKey = key.toLowerCase();
    for (const existingKey of Object.keys(target)) {
      if (existingKey !== key && existingKey.toLowerCase() === lowerKey) {
        delete target[existingKey];
      }
    }
    target[key] = value;
  }
}

export function prepareSpawnInvocation(
  spec: SpawnSpec,
  options: PrepareSpawnInvocationOptions = {},
): PreparedSpawnInvocation {
  const platform = options.platform ?? process.platform;
  let env: NodeJS.ProcessEnv;
  if (platform === 'win32') {
    env = {};
    mergeEnvCaseInsensitive(env, process.env);
    mergeEnvCaseInsensitive(env, spec.env);
    mergeEnvCaseInsensitive(env, options.env);
  } else {
    env = {
      ...process.env,
      ...(spec.env ?? {}),
      ...(options.env ?? {}),
    };
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(spec.executable)) {
    const comSpec = options.comSpec || process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    const commandLine = [
      quoteCmdFallbackExecutable(spec.executable),
      ...spec.args.map((arg) => quoteCmdFallbackArgument(arg)),
    ].join(' ');
    return {
      executable: comSpec,
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      env,
      shell: false,
      windowsVerbatimArguments: true,
    };
  }
  return {
    executable: spec.executable,
    args: [...spec.args],
    env,
    shell: false,
  };
}

function isFileExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getCandidateExtensions(command: string): string[] {
  if (process.platform !== 'win32') {
    return [''];
  }
  if (path.extname(command)) {
    return [''];
  }
  const pathext = process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
  const parsed = pathext
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
  const preferred = ['.EXE', '.CMD', '.BAT', '.COM'];
  return [
    ...preferred.filter((ext) => parsed.some((p) => p.toUpperCase() === ext)),
    ...parsed.filter((p) => !preferred.includes(p.toUpperCase())),
  ];
}

export function findExecutableOnPath(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) {
    return undefined;
  }

  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\') || path.isAbsolute(trimmed);
  const extensions = getCandidateExtensions(trimmed);

  if (hasSeparator) {
    const resolved = path.resolve(trimmed);
    for (const ext of extensions) {
      const candidate =
        !ext || resolved.toLowerCase().endsWith(ext.toLowerCase()) ? resolved : `${resolved}${ext}`;
      if (existsSync(candidate) && isFileExecutable(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(
        dir,
        ext && !trimmed.toLowerCase().endsWith(ext.toLowerCase()) ? `${trimmed}${ext}` : trimmed,
      );
      if (existsSync(candidate) && isFileExecutable(candidate)) {
        return candidate;
      }
    }
  }

  return undefined;
}

function resolveDetectedCommandExecutable(found: string): string {
  const parsed = resolveWindowsCmdShim(found);
  if (!parsed) {
    return found;
  }
  if (parsed.kind === 'node-script' && parsed.scriptPath) {
    return parsed.scriptPath;
  }
  return parsed.executable;
}

function resolveFallbackExecutable(
  command: string,
  fallbackCommands?: string[],
): string | undefined {
  const primaryLower = command.trim().toLowerCase();
  const candidates: string[] = [];
  const seen = new Set<string>([primaryLower]);

  const pushCandidate = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    candidates.push(trimmed);
  };

  for (const alias of fallbackCommands ?? []) {
    pushCandidate(alias);
  }

  for (const candidate of candidates) {
    const resolved = findExecutableOnPath(candidate);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

export const DEFAULT_DSH_COMMAND = 'dsh';
export const DEFAULT_DSH_FALLBACK_COMMANDS = ['dsh.cmd', 'dsh.exe', 'dsh-headless'];

export function detectCommand(
  command: string,
  fallbackCommands?: string[],
): CommandDetectionResult {
  const found = findExecutableOnPath(command);
  if (found) {
    return {
      installed: true,
      resolvedExecutable: resolveDetectedCommandExecutable(found),
    };
  }
  const fallback = resolveFallbackExecutable(command, fallbackCommands);
  if (fallback) {
    return {
      installed: true,
      resolvedExecutable: resolveDetectedCommandExecutable(fallback),
    };
  }
  return { installed: false };
}

export function resolveSpawnSpec(
  command: string,
  args: string[],
  fallbackCommands?: string[],
): SpawnSpec {
  const found = findExecutableOnPath(command);
  const resolved = found ?? resolveFallbackExecutable(command, fallbackCommands);
  if (!resolved) {
    throw new Error(
      `Command not found on PATH: ${command}${
        fallbackCommands?.length ? ` (fallbacks: ${fallbackCommands.join(', ')})` : ''
      }`,
    );
  }
  const parsedShim = resolveWindowsCmdShim(resolved);
  if (parsedShim) {
    return {
      executable: parsedShim.executable,
      args: [...parsedShim.prefixArgs, ...args, ...parsedShim.suffixArgs],
      ...(parsedShim.env ? { env: { ...parsedShim.env } } : {}),
      resolvedFrom: resolved,
    };
  }
  if (/\.(?:mjs|cjs|js)$/i.test(resolved)) {
    return {
      executable: process.execPath,
      args: [resolved, ...args],
    };
  }
  return {
    executable: resolved,
    args: [...args],
  };
}

// ---------------------------------------------------------------------------
// ACP helpers
// ---------------------------------------------------------------------------

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  message: string,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(createAbortError(message));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(createAbortError(message));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function parseAcpConfigOptions(
  options?: SessionConfigOption[] | null,
  legacyModels?: DshAcpLegacySessionModels | null,
): DshAcpParsedConfigOptions {
  const models: DshAcpModelOption[] = [];
  const reasoningOptions: DshAcpReasoningOption[] = [];
  let currentModel: string | undefined;
  let currentReasoningEffort: string | undefined;

  if (options) {
    for (const opt of options) {
      if (opt.type !== 'select') continue;

      if (opt.id === 'model' || opt.category === 'model') {
        currentModel = opt.currentValue;
        for (const item of opt.options) {
          if ('group' in item) {
            for (const entry of item.options) {
              models.push({
                value: entry.value,
                name: entry.name,
                provider: item.group,
                ...(entry.description ? { description: entry.description } : {}),
              });
            }
          } else {
            models.push({
              value: item.value,
              name: item.name,
              ...(item.description ? { description: item.description } : {}),
            });
          }
        }
      } else if (opt.id === 'reasoning_effort' || opt.category === 'thought_level') {
        currentReasoningEffort = opt.currentValue;
        for (const item of opt.options) {
          if ('group' in item) {
            for (const entry of item.options) {
              reasoningOptions.push({
                value: entry.value,
                name: entry.name,
                ...(entry.description ? { description: entry.description } : {}),
              });
            }
          } else {
            reasoningOptions.push({
              value: item.value,
              name: item.name,
              ...(item.description ? { description: item.description } : {}),
            });
          }
        }
      }
    }
  }

  if (models.length === 0 && legacyModels?.availableModels?.length) {
    for (const model of legacyModels.availableModels) {
      if (!model || typeof model.modelId !== 'string' || !model.modelId) {
        continue;
      }
      models.push({
        value: model.modelId,
        name: model.name || model.modelId,
        ...(model.description ? { description: model.description } : {}),
      });
    }
    currentModel = legacyModels.currentModelId;
  }

  return {
    models,
    currentModel,
    reasoningOptions,
    currentReasoningEffort,
  };
}

function extractTextFromContentBlock(block: unknown): string {
  if (!block || typeof block !== 'object') return '';
  const record = block as Record<string, unknown>;
  if (record.type === 'text' && typeof record.text === 'string') {
    return record.text;
  }
  if (record.type === 'resource_link' && typeof record.uri === 'string') {
    return `[resource_link ${String(record.name ?? '')} ${record.uri}]`;
  }
  if (record.type === 'content' && record.content) {
    return extractTextFromContentBlock(record.content);
  }
  return '';
}

function extractToolResultPreview(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    const text = extractTextFromContentBlock(item);
    if (text) {
      parts.push(text);
    } else if (item && typeof item === 'object' && (item as Record<string, unknown>).type === 'diff') {
      const diffItem = item as Record<string, unknown>;
      parts.push(`[diff ${String(diffItem.path ?? '')}]`);
    } else if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      if (record.type === 'image') {
        const mime =
          typeof record.mimeType === 'string'
            ? record.mimeType
            : typeof record.mediaType === 'string'
              ? record.mediaType
              : 'image';
        parts.push(`[image ${mime}]`);
      }
    }
  }
  if (parts.length === 0) return undefined;
  const joined = parts.join('\n').trim();
  return joined.length > 600 ? `${joined.slice(0, 597)}...` : joined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Maps an ACP `usage_update` notification (context usage) to DshAcpUsage. */
export function mapUsageUpdateToUsage(update: { used?: unknown; size?: unknown }): DshAcpUsage {
  const used = isFiniteNumber(update.used) ? update.used : 0;
  const size = isFiniteNumber(update.size) ? update.size : undefined;
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: used,
    ...(size !== undefined ? { contextWindow: size } : {}),
  };
}

/** Merges the `session/prompt` response usage with the latest usage_update. */
export function mergePromptUsage(
  latest: DshAcpUsage | undefined,
  promptUsage: unknown,
): DshAcpUsage | undefined {
  if (!promptUsage || typeof promptUsage !== 'object') return latest;
  const usage = promptUsage as {
    totalTokens?: unknown;
    inputTokens?: unknown;
    outputTokens?: unknown;
    cachedReadTokens?: unknown;
  };
  const inputTokens = isFiniteNumber(usage.inputTokens) ? usage.inputTokens : (latest?.inputTokens ?? 0);
  const outputTokens = isFiniteNumber(usage.outputTokens) ? usage.outputTokens : (latest?.outputTokens ?? 0);
  const cachedInputTokens = isFiniteNumber(usage.cachedReadTokens)
    ? usage.cachedReadTokens
    : (latest?.cachedInputTokens ?? 0);
  const totalTokens = isFiniteNumber(usage.totalTokens)
    ? usage.totalTokens
    : inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens,
    ...(latest?.contextWindow !== undefined ? { contextWindow: latest.contextWindow } : {}),
  };
}

export function isSameUsage(a: DshAcpUsage | undefined, b: DshAcpUsage | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.totalTokens === b.totalTokens &&
    a.contextWindow === b.contextWindow
  );
}

// ---------------------------------------------------------------------------
// DshAcpClient: one pooled ACP connection (child process or injected transport)
// ---------------------------------------------------------------------------

interface CachedToolCall {
  toolCallId: string;
  title: string;
  name?: string;
  kind?: string;
  rawInput?: unknown;
}

export class DshAcpClient {
  private connection: ClientConnection | undefined;
  private child: ChildProcessWithoutNullStreams | undefined;
  private initResponse: InitializeResponse | undefined;
  private connectingPromise: Promise<ClientContext> | undefined;
  private readonly sessionListeners = new Map<string, DshAcpSessionListener>();
  private readonly toolCallsBySession = new Map<string, Map<string, CachedToolCall>>();
  private readonly activeSessions = new Set<string>();
  private readonly stderrLines: string[] = [];
  private disposed = false;
  private activeOverlayHash: string | undefined;

  constructor(
    private readonly config: DshAcpClientConfig,
    private readonly transportFactory?: DshAcpTransportFactory,
    private readonly dataDir?: string,
    private readonly launchProfile?: DshAcpLaunchProfile,
  ) {}

  /**
   * Rebuilds the LLM overlay when sibling DSH profiles changed. Returns true when
   * a stale idle connection was reset so the next connect picks up the new overlay.
   */
  async syncOverlayIfChanged(): Promise<boolean> {
    if (this.transportFactory || !this.dataDir || !isDshAcpCommand(this.config.command, this.config.args)) {
      return false;
    }
    const overlay = await buildDshLlmOverlay({
      dataDir: this.dataDir,
      ...(this.config.dshHome ? { dshHome: this.config.dshHome } : {}),
      targetProfile: resolveDshTargetProfile(this.config.args),
    });
    if (this.activeOverlayHash === undefined) {
      this.activeOverlayHash = overlay.hash;
      return false;
    }
    if (overlay.hash === this.activeOverlayHash) {
      return false;
    }
    this.activeOverlayHash = overlay.hash;
    if (!this.isConnected()) {
      return true;
    }
    if (this.activeSessions.size === 0) {
      await this.resetConnection();
      return true;
    }
    return false;
  }

  isConnected(): boolean {
    return this.connection !== undefined && !this.disposed;
  }

  hasActiveSession(sessionId: string): boolean {
    return this.activeSessions.has(sessionId) && this.isConnected();
  }

  hasActiveSessions(): boolean {
    return this.activeSessions.size > 0;
  }

  markSessionActive(sessionId: string): void {
    this.activeSessions.add(sessionId);
  }

  markSessionClosed(sessionId: string): void {
    this.activeSessions.delete(sessionId);
    this.toolCallsBySession.delete(sessionId);
  }

  registerSessionListener(sessionId: string, listener: DshAcpSessionListener): () => void {
    this.sessionListeners.set(sessionId, listener);
    return () => {
      if (this.sessionListeners.get(sessionId) === listener) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  getStderrTail(): string {
    return this.stderrLines.join('\n');
  }

  getInitializeResponse(): InitializeResponse | undefined {
    return this.initResponse;
  }

  async ensureConnected(signal?: AbortSignal): Promise<ClientContext> {
    if (this.disposed) {
      throw new Error(`ACP client for ${this.config.id} has been disposed.`);
    }
    const abortMessage = `ACP connection for ${this.config.id} was aborted.`;
    if (signal?.aborted) {
      throw createAbortError(abortMessage);
    }
    if (this.connection) {
      return this.connection.agent;
    }
    if (this.connectingPromise) {
      return await raceWithAbort(this.connectingPromise, signal, abortMessage);
    }

    const connecting = this.openConnection(signal);
    this.connectingPromise = connecting;
    const clearConnecting = (): void => {
      if (this.connectingPromise === connecting) {
        this.connectingPromise = undefined;
      }
    };
    let detachAbortClear: (() => void) | undefined;
    if (signal) {
      const onAbort = (): void => {
        clearConnecting();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      detachAbortClear = () => signal.removeEventListener('abort', onAbort);
    }
    connecting.then(
      () => {
        detachAbortClear?.();
        clearConnecting();
      },
      () => {
        detachAbortClear?.();
        clearConnecting();
      },
    );
    return await raceWithAbort(connecting, signal, abortMessage);
  }

  private async openConnection(signal?: AbortSignal): Promise<ClientContext> {
    const abortMessage = `ACP connection for ${this.config.id} was aborted.`;
    if (signal?.aborted) {
      throw createAbortError(abortMessage);
    }
    this.stderrLines.length = 0;

    const app = createAcpClientApp({ name: `agy-beautify-${this.config.id}` })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.handleSessionUpdate(params);
      })
      .onRequest(methods.client.session.requestPermission, async ({ params, signal: reqSignal }) => {
        return await this.handlePermissionRequest(params, reqSignal);
      });

    let conn: ClientConnection;

    if (this.transportFactory) {
      const target = await raceWithAbort(this.transportFactory(), signal, abortMessage);
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      if (target.agentApp) {
        conn = app.connect(target.agentApp as AgentApp);
      } else if (target.stream) {
        conn = app.connect(target.stream as Stream);
      } else {
        throw new Error('transportFactory returned neither agentApp nor stream.');
      }
    } else {
      const isDsh = isDshCommand(this.config.command);
      let launchArgs = [...this.config.args];
      if (this.dataDir && isDshAcpCommand(this.config.command, this.config.args)) {
        const overlay = await raceWithAbort(
          buildDshLlmOverlay({
            dataDir: this.dataDir,
            ...(this.config.dshHome ? { dshHome: this.config.dshHome } : {}),
            targetProfile: resolveDshTargetProfile(this.config.args),
          }),
          signal,
          abortMessage,
        );
        this.activeOverlayHash = overlay.hash;
        if (overlay.overlayPath) {
          launchArgs = [...launchArgs, '--patch', overlay.overlayPath];
        }
      }
      if (
        isDsh &&
        this.dataDir &&
        this.launchProfile?.dshAdditionalWritableRoots &&
        this.launchProfile.dshAdditionalWritableRoots.length > 0 &&
        this.launchProfile.dshPermissionMode !== 'danger-full-access'
      ) {
        const sandboxOverlay = await raceWithAbort(
          buildDshSandboxOverlay({
            dataDir: this.dataDir,
            mode: this.launchProfile.dshPermissionMode ?? 'workspace-write',
            additionalWritableRoots: this.launchProfile.dshAdditionalWritableRoots,
            workspaceRootFallback: this.launchProfile.workspaceRootFallback,
          }),
          signal,
          abortMessage,
        );
        launchArgs = [...launchArgs, '--patch', sandboxOverlay.overlayPath];
      }
      const spec = resolveSpawnSpec(
        this.config.command,
        launchArgs,
        this.config.fallbackCommands,
      );
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      const explicitPermissionMode = this.config.env?.DSH_PERMISSION_MODE;
      const permissionEnv: NodeJS.ProcessEnv = {};
      if (
        isDsh &&
        this.launchProfile?.dshPermissionMode &&
        (explicitPermissionMode === undefined || explicitPermissionMode === '')
      ) {
        permissionEnv.DSH_PERMISSION_MODE = this.launchProfile.dshPermissionMode;
      }
      const prepared = prepareSpawnInvocation(spec, {
        env: { ...(this.config.env ?? {}), ...permissionEnv },
      });
      const child = spawn(prepared.executable, prepared.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: prepared.shell,
        windowsHide: true,
        env: prepared.env,
        ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      this.child = child;

      let stderrCarry = '';
      child.stderr.on('data', (chunk: Buffer) => {
        const text = stderrCarry + chunk.toString('utf8');
        const lines = text.split(/\r?\n/);
        stderrCarry = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          this.stderrLines.push(line);
          if (this.stderrLines.length > 80) {
            this.stderrLines.shift();
          }
        }
      });

      child.on('exit', (code, sig) => {
        if (this.child === child) {
          this.cleanupConnectionState(
            `External ACP process ${this.config.id} exited (code=${String(code)}, signal=${String(sig)})`,
          );
        }
      });
      child.on('error', (err) => {
        this.stderrLines.push(`[spawn error] ${err.message}`);
      });

      const stream = ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      conn = app.connect(stream);
    }

    this.connection = conn;

    void conn.closed
      .catch(() => undefined)
      .then(() => {
        if (this.connection === conn) {
          this.cleanupConnectionState(`ACP connection closed for ${this.config.id}`);
        }
      });

    let abortListener: (() => void) | undefined;
    try {
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      if (signal) {
        abortListener = () => {
          if (!this.hasActiveSessions()) {
            void this.resetConnection(conn);
          }
        };
        signal.addEventListener('abort', abortListener, { once: true });
        if (signal.aborted) {
          abortListener();
        }
      }
      const init = await conn.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: CLIENT_INFO,
        },
        signal ? { cancellationSignal: signal } : undefined,
      );
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      this.initResponse = init as InitializeResponse;
      return conn.agent;
    } catch (error) {
      await this.resetConnection(conn);
      if (signal?.aborted) {
        throw createAbortError(abortMessage);
      }
      const tail = this.getStderrTail();
      const suffix = tail ? `\n[stderr tail]\n${tail}` : '';
      throw new Error(
        `Failed to initialize ACP agent "${this.config.id}": ${
          error instanceof Error ? error.message : String(error)
        }${suffix}`,
      );
    } finally {
      if (signal && abortListener) {
        signal.removeEventListener('abort', abortListener);
      }
    }
  }

  private handleSessionUpdate(notification: SessionNotification): void {
    const sessionId = notification.sessionId;
    const update = notification.update;
    const listener = this.sessionListeners.get(sessionId);

    let sessionTools = this.toolCallsBySession.get(sessionId);
    if (!sessionTools) {
      sessionTools = new Map();
      this.toolCallsBySession.set(sessionId, sessionTools);
    }

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = extractTextFromContentBlock(update.content);
        if (text) listener?.onText?.(text);
        break;
      }
      case 'agent_thought_chunk': {
        const text = extractTextFromContentBlock(update.content);
        if (text) listener?.onThought?.(text);
        break;
      }
      case 'tool_call': {
        const toolName = update.name ?? update.title;
        sessionTools.set(update.toolCallId, {
          toolCallId: update.toolCallId,
          title: update.title,
          ...(update.name ? { name: update.name } : {}),
          ...(update.kind ? { kind: update.kind } : {}),
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
        });
        const info: DshAcpToolCallInfo = {
          callId: update.toolCallId,
          title: toolName,
          ...(update.kind ? { kind: update.kind } : {}),
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
        };
        listener?.onToolCall?.(info);
        break;
      }
      case 'tool_call_update': {
        const cached = sessionTools.get(update.toolCallId);
        if (cached) {
          if (update.title) cached.title = update.title;
          if (update.kind) cached.kind = update.kind;
          if (update.rawInput !== undefined) cached.rawInput = update.rawInput;
        }
        const status =
          update.status === 'failed'
            ? 'failed'
            : update.status === 'completed'
              ? 'completed'
              : undefined;
        if (status) {
          listener?.onToolResult?.(
            update.toolCallId,
            status,
            extractToolResultPreview(update.content),
          );
        }
        break;
      }
      case 'usage_update': {
        listener?.onUsage?.(mapUsageUpdateToUsage(update));
        break;
      }
      default:
        break;
    }
  }

  private async handlePermissionRequest(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const sessionTools = this.toolCallsBySession.get(params.sessionId);
    const cached = sessionTools?.get(params.toolCall.toolCallId);
    const rawToolCall = params.toolCall as {
      name?: string | null;
      title?: string | null;
      kind?: string | null;
      rawInput?: unknown;
    };
    const toolName =
      rawToolCall.name ??
      cached?.name ??
      params.toolCall.title ??
      cached?.title ??
      params.toolCall.toolCallId;

    const options: DshAcpPermissionOption[] = params.options.map((o) => ({
      optionId: o.optionId,
      ...(o.kind ? { kind: o.kind } : {}),
    }));

    const listener = this.sessionListeners.get(params.sessionId);
    // Default policy: DSH itself is already confined by DSH_PERMISSION_MODE and the
    // sandbox overlay, so auto-allow matches the caller's permission ceiling.
    const decision = listener?.onPermissionRequest
      ? await listener.onPermissionRequest({ toolName, options }, signal)
      : 'allow';

    if (decision === 'cancelled' || signal.aborted) {
      return { outcome: { outcome: 'cancelled' } };
    }

    if (decision === 'allow') {
      const allowOpt =
        params.options.find((o) => o.kind === 'allow_once') ??
        params.options.find((o) => o.kind === 'allow_always') ??
        params.options.find((o) => o.optionId.includes('allow'));
      if (allowOpt) {
        return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
      }
    }

    const rejectOpt =
      params.options.find((o) => o.kind === 'reject_once') ??
      params.options.find((o) => o.kind === 'reject_always') ??
      params.options.find((o) => o.optionId.includes('reject'));
    if (rejectOpt) {
      return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  private cleanupConnectionState(_reason: string): void {
    this.connection = undefined;
    this.initResponse = undefined;
    this.activeSessions.clear();
    this.toolCallsBySession.clear();
    this.child = undefined;
  }

  async resetConnection(expectedConnection?: ClientConnection): Promise<void> {
    if (expectedConnection !== undefined && this.connection !== expectedConnection) {
      return;
    }
    const conn = this.connection;
    const child = this.child;
    this.cleanupConnectionState('reset');

    if (conn) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    if (child && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
          resolve();
        }, 1200);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.resetConnection();
    this.sessionListeners.clear();
  }
}
