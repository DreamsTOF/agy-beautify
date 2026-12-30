// DSH ACP adapter: connection pool (permission mode + additional writable roots),
// turn execution with model/reasoning overrides, timeout/abort watchdog, and probe cache.
// Ported from agent-commander/src/server/adapters/acp-adapter.ts (DSH-only subset).
import os from 'node:os';
import path from 'node:path';
import {
  type ClientContext,
  methods,
  type SessionConfigOption,
  type SessionModeState,
} from '@agentclientprotocol/sdk';
import {
  DEFAULT_DSH_COMMAND,
  DEFAULT_DSH_FALLBACK_COMMANDS,
  detectCommand,
  DshAcpClient,
  isSameUsage,
  mergePromptUsage,
  parseAcpConfigOptions,
} from './acp-client.js';
import { mapPermissionToDshMode } from './dsh-overlay.js';
import type {
  DshAcpClientConfig,
  DshAcpInstallInfo,
  DshAcpLaunchProfile,
  DshAcpLegacySessionModels,
  DshAcpModelOption,
  DshAcpParsedConfigOptions,
  DshAcpPermissionMode,
  DshAcpProbeOptions,
  DshAcpProbeResult,
  DshAcpReasoningOption,
  DshAcpTurnOptions,
  DshAcpTurnResult,
  DshAcpUsage,
} from './types.js';

export const PROBE_CACHE_HEALTHY_TTL_MS = 300_000;
export const PROBE_CACHE_NEGATIVE_TTL_MS = 600_000;
export const PROBE_CACHE_TIMEOUT_TTL_MS = 3_000;
export const PROBE_CACHE_ERROR_TTL_MS = 30_000;
export const DEFAULT_TURN_TIMEOUT_MS = 360_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 60_000;
const CANCEL_GRACE_MS = 5_000;
const MAX_POOLED_CLIENTS = 4;

const DSH_ACP_ARGS = ['--profile', 'acp'];
const DSH_AGENT_ID = 'dsh';
const DSH_AGENT_NAME = 'DeepSeek Harness (DSH)';

/** Thrown for configuration/contract violations (e.g. strict model mismatch). */
export class DshAcpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DshAcpConfigError';
  }
}

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function raceAgainstAbort<T>(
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

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function normalizeTimeout(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function isTransientProbeTimeoutError(error?: string): boolean {
  return Boolean(error && /timed out|timeout|aborted|cancelled/i.test(error));
}

function matchModelChoice(models: DshAcpModelOption[], requested: string): string | undefined {
  const needle = requested.trim();
  if (!needle) return undefined;

  // 1. Exact value match (including opaque JSON strings like '["deepseek-official","deepseek-flash"]')
  const exactValue = models.find((m) => m.value === needle);
  if (exactValue) return exactValue.value;

  // 2. Match JSON-encoded [provider, model] emitted by DSH
  for (const m of models) {
    if (m.value.startsWith('[')) {
      try {
        const decoded = JSON.parse(m.value) as unknown;
        if (Array.isArray(decoded) && decoded.length >= 2) {
          const provider = String(decoded[0]);
          const modelId = String(decoded[1]);
          if (
            `${provider}/${modelId}` === needle ||
            `${provider}::${modelId}` === needle ||
            modelId === needle
          ) {
            return m.value;
          }
        }
      } catch {
        // ignore non-JSON opaque value
      }
    }
  }

  // 3. Exact or case-insensitive name match
  const lower = needle.toLowerCase();
  const byName =
    models.find((m) => m.name === needle) ??
    models.find((m) => m.name.toLowerCase() === lower) ??
    models.find((m) => m.value.toLowerCase() === lower);
  return byName?.value;
}

function matchReasoningChoice(
  options: DshAcpReasoningOption[],
  requested: string,
): string | undefined {
  const needle = requested.trim();
  const exact = options.find((o) => o.value === needle);
  if (exact) return exact.value;
  const lower = needle.toLowerCase();
  return options.find((o) => o.name.toLowerCase() === lower || o.value.toLowerCase() === lower)?.value;
}

type SessionResponseWithLegacyModels = {
  models?: DshAcpLegacySessionModels | null;
};

type SessionSetupResponse = {
  configOptions?: SessionConfigOption[] | null;
  modes?: SessionModeState | null;
  models?: DshAcpLegacySessionModels | null;
};

function hasModelConfigOption(options?: SessionConfigOption[] | null): boolean {
  return Boolean(options?.some((option) => option.id === 'model'));
}

function shouldUseLegacyModelFallback(
  configOptions: SessionConfigOption[] | null | undefined,
  legacyModels: DshAcpLegacySessionModels | undefined,
): boolean {
  return !hasModelConfigOption(configOptions) && Boolean(legacyModels?.availableModels?.length);
}

async function requestLegacySetModel(
  agent: ClientContext,
  sessionId: string,
  modelId: string,
  signal?: AbortSignal,
): Promise<void> {
  const sessionMethods = methods.agent.session as typeof methods.agent.session & {
    setModel?: string;
  };
  const method =
    typeof sessionMethods.setModel === 'string' ? sessionMethods.setModel : 'session/set_model';
  await agent.request<unknown, { sessionId: string; modelId: string }>(
    method,
    {
      sessionId,
      modelId,
    },
    signal ? { cancellationSignal: signal } : undefined,
  );
}

async function applySessionModelChoice(
  agent: ClientContext,
  sessionId: string,
  matchedModel: string,
  parsed: DshAcpParsedConfigOptions,
  configOptions: SessionConfigOption[] | null | undefined,
  legacyModels: DshAcpLegacySessionModels | undefined,
  signal?: AbortSignal,
): Promise<DshAcpParsedConfigOptions> {
  try {
    const updated = await agent.request(
      methods.agent.session.setConfigOption,
      {
        sessionId,
        configId: 'model',
        value: matchedModel,
      },
      signal ? { cancellationSignal: signal } : undefined,
    );
    const next = parseAcpConfigOptions(updated.configOptions, legacyModels);
    if (!updated.configOptions?.length && next.models.length > 0) {
      next.currentModel = matchedModel;
    }
    return next;
  } catch (error) {
    if (signal?.aborted || !shouldUseLegacyModelFallback(configOptions, legacyModels)) {
      throw error;
    }
    await requestLegacySetModel(agent, sessionId, matchedModel, signal);
    return { ...parsed, currentModel: matchedModel };
  }
}

function permissionConfigValueCandidates(permission: DshAcpPermissionMode): string[] {
  switch (permission) {
    case 'read-only':
      return ['read-only'];
    case 'workspace-write':
      return ['workspace-write'];
    case 'danger-full-access':
      return ['danger-full-access', 'full-access', 'bypassPermissions'];
  }
}

function permissionSessionModeCandidates(permission: DshAcpPermissionMode): string[] {
  switch (permission) {
    case 'read-only':
      return ['read-only', 'read_only', 'readonly', 'plan', 'ask'];
    case 'workspace-write':
      return [
        'workspace-write',
        'workspace_write',
        'workspacewrite',
        'acceptedits',
        'accept-edits',
        'accept_edits',
        'edit',
        'auto-edit',
      ];
    case 'danger-full-access':
      return [
        'danger-full-access',
        'danger_full_access',
        'full-access',
        'full_access',
        'fullaccess',
        'bypasspermissions',
        'bypass-permissions',
        'bypass_permissions',
        'yolo',
      ];
  }
}

function isSandboxModeConfigOption(option: SessionConfigOption): boolean {
  if (option.type !== 'select') return false;
  const id = option.id.trim().toLowerCase();
  const category = (option.category ?? '').trim().toLowerCase();
  if (
    id === 'model' ||
    category === 'model' ||
    category === 'model_config' ||
    id === 'reasoning_effort' ||
    category === 'thought_level'
  ) {
    return false;
  }
  const matches = (value: string): boolean =>
    value === 'mode' ||
    value === 'sandbox' ||
    value === 'sandbox_mode' ||
    value === 'permission_mode' ||
    value.endsWith('_mode') ||
    value.endsWith('-mode') ||
    value.includes('sandbox') ||
    value.includes('permission');
  return matches(id) || matches(category);
}

function flattenSelectOptionValues(
  option: SessionConfigOption,
): Array<{ value: string; name: string }> {
  if (option.type !== 'select') return [];
  const out: Array<{ value: string; name: string }> = [];
  for (const item of option.options) {
    if ('group' in item) {
      for (const entry of item.options) {
        out.push({ value: entry.value, name: entry.name });
      }
    } else {
      out.push({ value: item.value, name: item.name });
    }
  }
  return out;
}

async function syncPermissionModeToSession(
  agent: ClientContext,
  sessionId: string,
  permission: DshAcpPermissionMode,
  sessionConfigOptions: SessionConfigOption[] | null | undefined,
  sessionModes: SessionModeState | null | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const configOption = sessionConfigOptions?.find(
    (option) => option && isSandboxModeConfigOption(option),
  );
  if (configOption) {
    const candidates = new Set(
      permissionConfigValueCandidates(permission).map((value) => value.toLowerCase()),
    );
    const matched = flattenSelectOptionValues(configOption).find((choice) =>
      candidates.has(choice.value.trim().toLowerCase()),
    );
    if (matched && matched.value !== configOption.currentValue) {
      try {
        await agent.request(
          methods.agent.session.setConfigOption,
          {
            sessionId,
            configId: configOption.id,
            value: matched.value,
          },
          signal ? { cancellationSignal: signal } : undefined,
        );
      } catch {
        // Best-effort permission sync; agents may not support runtime mode changes.
      }
    }
  }

  const availableModes = sessionModes?.availableModes;
  if (availableModes && availableModes.length > 0) {
    const candidates = new Set(
      permissionSessionModeCandidates(permission).map((value) => value.toLowerCase()),
    );
    const matchedMode = availableModes.find((mode) => {
      const id = (mode.id ?? '').trim().toLowerCase();
      const name = (mode.name ?? '').trim().toLowerCase();
      return candidates.has(id) || candidates.has(name);
    });
    if (matchedMode && matchedMode.id !== sessionModes?.currentModeId) {
      try {
        await agent.request(
          methods.agent.session.setMode,
          {
            sessionId,
            modeId: matchedMode.id,
          },
          signal ? { cancellationSignal: signal } : undefined,
        );
      } catch {
        // Best-effort permission sync; agents may not support session/set_mode.
      }
    }
  }
}

function normalizeAdditionalRoots(directories?: string[]): string[] {
  if (!directories || directories.length === 0) return [];
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const raw of directories) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(resolved);
  }
  return roots;
}

function resolveDshPaths(opts: {
  dshCommand?: string;
  dshHome?: string;
  dataDir?: string;
}): { command: string; dshHome: string; dataDir: string; explicitDshHome?: string } {
  const command =
    typeof opts.dshCommand === 'string' && opts.dshCommand.trim()
      ? opts.dshCommand.trim()
      : DEFAULT_DSH_COMMAND;
  const explicitDshHome =
    typeof opts.dshHome === 'string' && opts.dshHome.trim() ? opts.dshHome.trim() : undefined;
  const envDshHome =
    process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : undefined;
  const dshHome = path.resolve(explicitDshHome ?? envDshHome ?? path.join(os.homedir(), '.dsh'));
  const dataDir =
    typeof opts.dataDir === 'string' && opts.dataDir.trim()
      ? path.resolve(opts.dataDir.trim())
      : path.join(os.homedir(), '.gemini', 'config', 'agy-beautify', 'dsh-acp');
  return {
    command,
    dshHome,
    dataDir,
    ...(explicitDshHome ? { explicitDshHome } : {}),
  };
}

function buildClientConfig(paths: ReturnType<typeof resolveDshPaths>): DshAcpClientConfig {
  return {
    id: DSH_AGENT_ID,
    name: DSH_AGENT_NAME,
    command: paths.command,
    args: [...DSH_ACP_ARGS],
    fallbackCommands: [...DEFAULT_DSH_FALLBACK_COMMANDS],
    ...(paths.explicitDshHome ? { env: { DSH_HOME: paths.explicitDshHome } } : {}),
    dshHome: paths.dshHome,
  };
}

interface ProbeCacheEntry {
  result: DshAcpProbeResult;
  probedAt: number;
}

export class DshAcpAdapter {
  private readonly profileClients = new Map<string, DshAcpClient>();
  private readonly sessionClients = new Map<string, DshAcpClient>();
  private readonly clientConfigs = new Map<DshAcpClient, DshAcpParsedConfigOptions>();
  private readonly probeCache = new Map<string, ProbeCacheEntry>();
  private readonly transportIds = new WeakMap<object, number>();
  private nextTransportId = 1;

  private transportIdFor(factory?: () => Promise<unknown>): string {
    if (!factory) return 'none';
    const key = factory as unknown as object;
    let id = this.transportIds.get(key);
    if (id === undefined) {
      id = this.nextTransportId;
      this.nextTransportId += 1;
      this.transportIds.set(key, id);
    }
    return `transport:${id}`;
  }

  private baseKey(opts: {
    dshCommand?: string;
    dshHome?: string;
    dataDir?: string;
    transportFactory?: () => Promise<unknown>;
  }): { key: string; paths: ReturnType<typeof resolveDshPaths> } {
    const paths = resolveDshPaths(opts);
    const transportId = this.transportIdFor(opts.transportFactory);
    const key = [paths.command, paths.dataDir, paths.dshHome, transportId].join('\u0000');
    return { key, paths };
  }

  private selectTurnClient(opts: DshAcpTurnOptions): DshAcpClient {
    const { key: baseKey, paths } = this.baseKey(opts);
    const dshMode = mapPermissionToDshMode(opts.permission);
    const requestedRoots = normalizeAdditionalRoots(opts.additionalDirectories);
    const effectiveRoots = dshMode === 'danger-full-access' ? [] : requestedRoots;
    const poolKey = dshMode
      ? `${baseKey}\u0000${dshMode}\u0000${effectiveRoots.join('\u0000')}`
      : `${baseKey}\u0000default`;
    const existing = this.profileClients.get(poolKey);
    if (existing) return existing;

    const launchProfile: DshAcpLaunchProfile = dshMode
      ? {
          dshPermissionMode: dshMode,
          ...(effectiveRoots.length > 0 ? { dshAdditionalWritableRoots: effectiveRoots } : {}),
          ...(opts.cwd ? { workspaceRootFallback: path.resolve(opts.cwd) } : {}),
        }
      : {};
    const created = new DshAcpClient(
      buildClientConfig(paths),
      opts.transportFactory,
      paths.dataDir,
      launchProfile,
    );
    this.profileClients.set(poolKey, created);
    this.evictIdleProfileClients(poolKey);
    return created;
  }

  private evictIdleProfileClients(activeKey: string): void {
    if (this.profileClients.size <= MAX_POOLED_CLIENTS) return;
    for (const [key, client] of [...this.profileClients.entries()]) {
      if (this.profileClients.size <= MAX_POOLED_CLIENTS) break;
      if (key === activeKey) continue;
      if (client.hasActiveSessions()) continue;
      this.profileClients.delete(key);
      this.clientConfigs.delete(client);
      for (const [sessionId, mapped] of [...this.sessionClients.entries()]) {
        if (mapped === client) {
          this.sessionClients.delete(sessionId);
        }
      }
      void client.dispose().catch(() => undefined);
    }
  }

  isConnected(): boolean {
    for (const client of this.profileClients.values()) {
      if (client.isConnected()) return true;
    }
    return false;
  }

  isInstalled(dshCommand?: string): DshAcpInstallInfo {
    const paths = resolveDshPaths({ dshCommand });
    const detection = detectCommand(paths.command, DEFAULT_DSH_FALLBACK_COMMANDS);
    return {
      installed: detection.installed,
      ...(detection.resolvedExecutable !== undefined
        ? { resolvedExecutable: detection.resolvedExecutable }
        : {}),
    };
  }

  private probeTtl(result: DshAcpProbeResult): number {
    if (result.installed && !result.error) return PROBE_CACHE_HEALTHY_TTL_MS;
    if (isTransientProbeTimeoutError(result.error)) return PROBE_CACHE_TIMEOUT_TTL_MS;
    if (result.installed && result.error) return PROBE_CACHE_ERROR_TTL_MS;
    return PROBE_CACHE_NEGATIVE_TTL_MS;
  }

  async probe(opts: DshAcpProbeOptions = {}): Promise<DshAcpProbeResult> {
    const { key: baseKey, paths } = this.baseKey(opts);
    const now = Date.now();
    const cached = this.probeCache.get(baseKey);
    if (!opts.force && cached && now - cached.probedAt < this.probeTtl(cached.result)) {
      const probeClient = this.profileClients.get(`${baseKey}\u0000probe`);
      return { ...cached.result, connected: probeClient ? probeClient.isConnected() : false };
    }

    const detection: DshAcpInstallInfo = opts.transportFactory
      ? { installed: true }
      : this.isInstalled(paths.command);

    if (!detection.installed) {
      const result: DshAcpProbeResult = {
        installed: false,
        connected: false,
        models: [],
        reasoningOptions: [],
        probedAt: now,
      };
      this.probeCache.set(baseKey, { result, probedAt: now });
      return result;
    }

    const client = this.selectProbeClient(opts, baseKey, paths);
    const timeoutMs = normalizeTimeout(opts.timeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = (): void => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : undefined;

    try {
      await client.syncOverlayIfChanged().catch(() => false);
      const agent = await client.ensureConnected(controller.signal);
      const probeCwd = path.resolve(opts.cwd ?? os.tmpdir());
      const created = await raceAgainstAbort(
        agent.request(
          methods.agent.session.new,
          { cwd: probeCwd, mcpServers: [] },
          { cancellationSignal: controller.signal },
        ),
        controller.signal,
        'DSH ACP probe was aborted.',
      );
      const legacyModels = (created as unknown as SessionResponseWithLegacyModels).models ?? undefined;
      const parsed = parseAcpConfigOptions(created.configOptions, legacyModels);

      await raceAgainstAbort(
        agent.request(
          methods.agent.session.close,
          { sessionId: created.sessionId },
          { cancellationSignal: controller.signal },
        ),
        controller.signal,
        'DSH ACP probe was aborted.',
      ).catch(() => undefined);
      if (controller.signal.aborted) {
        throw createAbortError('DSH ACP probe was aborted.');
      }

      const result: DshAcpProbeResult = {
        installed: true,
        ...(detection.resolvedExecutable !== undefined
          ? { resolvedExecutable: detection.resolvedExecutable }
          : {}),
        connected: true,
        models: parsed.models,
        ...(parsed.currentModel !== undefined ? { currentModel: parsed.currentModel } : {}),
        reasoningOptions: parsed.reasoningOptions,
        ...(parsed.currentReasoningEffort !== undefined
          ? { currentReasoningEffort: parsed.currentReasoningEffort }
          : {}),
        probedAt: Date.now(),
      };
      this.probeCache.set(baseKey, { result, probedAt: result.probedAt });
      return result;
    } catch (error) {
      if (controller.signal.aborted && !client.hasActiveSessions()) {
        await client.resetConnection().catch(() => undefined);
      }
      const message = timedOut
        ? `DSH ACP probe timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
      const result: DshAcpProbeResult = {
        installed: true,
        ...(detection.resolvedExecutable !== undefined
          ? { resolvedExecutable: detection.resolvedExecutable }
          : {}),
        connected: false,
        models: [],
        reasoningOptions: [],
        error: message,
        probedAt: Date.now(),
      };
      this.probeCache.set(baseKey, { result, probedAt: result.probedAt });
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onCallerAbort);
    }
  }

  private selectProbeClient(
    opts: DshAcpProbeOptions,
    baseKey: string,
    paths: ReturnType<typeof resolveDshPaths>,
  ): DshAcpClient {
    const poolKey = `${baseKey}\u0000probe`;
    const existing = this.profileClients.get(poolKey);
    if (existing) return existing;
    const created = new DshAcpClient(buildClientConfig(paths), opts.transportFactory, paths.dataDir);
    this.profileClients.set(poolKey, created);
    this.evictIdleProfileClients(poolKey);
    return created;
  }

  async runTurn(opts: DshAcpTurnOptions): Promise<DshAcpTurnResult> {
    if (!opts || typeof opts !== 'object') {
      throw new TypeError('runDshAcpTurn requires an options object.');
    }
    if (typeof opts.cwd !== 'string' || !opts.cwd.trim()) {
      throw new TypeError('runDshAcpTurn requires a non-empty cwd.');
    }
    if (typeof opts.prompt !== 'string') {
      throw new TypeError('runDshAcpTurn requires a prompt string.');
    }

    const lenient = opts.strictModel === true ? false : opts.lenientModel !== false;
    const absCwd = path.resolve(opts.cwd);
    const totalTimeoutMs = normalizeTimeout(opts.timeoutMs, DEFAULT_TURN_TIMEOUT_MS);
    const idleTimeoutMs = normalizeTimeout(opts.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);

    const turnAbort = new AbortController();
    let abortReason: 'aborted' | 'timeout' | 'idle' | undefined;
    let sessionId = opts.sessionId ?? '';
    let agentRef: ClientContext | undefined;
    let parsedConfig: DshAcpParsedConfigOptions = { models: [], reasoningOptions: [] };
    let outputText = '';
    let thoughtSummary = '';
    let latestUsage: DshAcpUsage | undefined;
    let unregister: (() => void) | undefined;
    let idleTimer: NodeJS.Timeout | undefined;

    const triggerAbort = (reason: 'aborted' | 'timeout' | 'idle'): void => {
      if (abortReason) return;
      abortReason = reason;
      turnAbort.abort();
      const agent = agentRef;
      const sid = sessionId;
      if (agent && sid) {
        void agent.notify(methods.agent.session.cancel, { sessionId: sid }).catch(() => undefined);
      }
    };

    const touch = (): void => {
      if (idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => triggerAbort('idle'), idleTimeoutMs);
    };

    const abortResult = (): DshAcpTurnResult => {
      const base: DshAcpTurnResult = {
        ok: false,
        sessionId,
        outputText: outputText.trim(),
        ...(thoughtSummary.trim() ? { thoughtSummary: thoughtSummary.trim() } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        ...(parsedConfig.currentModel ? { model: parsedConfig.currentModel } : {}),
      };
      if (abortReason === 'aborted') {
        return { ...base, aborted: true, error: 'DSH ACP turn aborted by caller.' };
      }
      if (abortReason === 'timeout') {
        return { ...base, timedOut: true, error: `DSH ACP turn timed out after ${totalTimeoutMs}ms.` };
      }
      return {
        ...base,
        timedOut: true,
        error: `DSH ACP turn produced no output for ${idleTimeoutMs}ms (idle timeout).`,
      };
    };

    const onCallerAbort = (): void => triggerAbort('aborted');
    if (opts.signal?.aborted) {
      return {
        ok: false,
        sessionId,
        outputText: '',
        aborted: true,
        error: 'DSH ACP turn aborted before start.',
      };
    }
    opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const totalTimer =
      totalTimeoutMs > 0 ? setTimeout(() => triggerAbort('timeout'), totalTimeoutMs) : undefined;
    touch();

    try {
      const client = this.selectTurnClient(opts);
      const agent = await client.ensureConnected(turnAbort.signal);
      agentRef = agent;
      const caps = client.getInitializeResponse()?.agentCapabilities;
      const additionalDirectories =
        opts.additionalDirectories &&
        opts.additionalDirectories.length > 0 &&
        Boolean(caps?.sessionCapabilities?.additionalDirectories)
          ? opts.additionalDirectories
          : undefined;

      let sessionConfigOptions: SessionConfigOption[] | null | undefined;
      let sessionModes: SessionModeState | null | undefined;
      let legacyModels: DshAcpLegacySessionModels | undefined;

      if (sessionId) {
        const previousOwner = this.sessionClients.get(sessionId);
        if (
          previousOwner &&
          previousOwner !== client &&
          previousOwner.hasActiveSession(sessionId)
        ) {
          try {
            const previousAgent = await previousOwner.ensureConnected();
            await previousAgent.request(methods.agent.session.close, { sessionId });
          } catch {
            // Best-effort close on the old profile client before resuming on the target client.
          } finally {
            previousOwner.markSessionClosed(sessionId);
          }
        }
      }

      if (!sessionId) {
        const created = await agent.request(
          methods.agent.session.new,
          {
            cwd: absCwd,
            mcpServers: [],
            ...(additionalDirectories ? { additionalDirectories } : {}),
          },
          { cancellationSignal: turnAbort.signal },
        );
        sessionId = created.sessionId;
        client.markSessionActive(sessionId);
        this.sessionClients.set(sessionId, client);
        sessionConfigOptions = created.configOptions;
        sessionModes = created.modes;
        legacyModels = (created as unknown as SessionResponseWithLegacyModels).models ?? undefined;
        parsedConfig = parseAcpConfigOptions(sessionConfigOptions, legacyModels);
      } else if (!client.hasActiveSession(sessionId)) {
        if (caps?.sessionCapabilities?.resume) {
          const resumed = await agent.request(
            methods.agent.session.resume,
            {
              sessionId,
              cwd: absCwd,
              mcpServers: [],
              ...(additionalDirectories ? { additionalDirectories } : {}),
            },
            { cancellationSignal: turnAbort.signal },
          );
          client.markSessionActive(sessionId);
          this.sessionClients.set(sessionId, client);
          sessionConfigOptions = resumed.configOptions;
          sessionModes = resumed.modes;
          legacyModels = (resumed as unknown as SessionResponseWithLegacyModels).models ?? undefined;
          parsedConfig = parseAcpConfigOptions(sessionConfigOptions, legacyModels);
        } else if (caps?.loadSession) {
          const loaded = (await agent.request(
            methods.agent.session.load,
            {
              sessionId,
              cwd: absCwd,
              mcpServers: [],
              ...(additionalDirectories ? { additionalDirectories } : {}),
            },
            { cancellationSignal: turnAbort.signal },
          )) as unknown as SessionSetupResponse | undefined;
          client.markSessionActive(sessionId);
          this.sessionClients.set(sessionId, client);
          sessionConfigOptions = loaded?.configOptions;
          sessionModes = loaded?.modes;
          legacyModels = loaded?.models ?? undefined;
          parsedConfig = parseAcpConfigOptions(sessionConfigOptions, legacyModels);
        } else {
          throw new DshAcpConfigError(
            `DSH ACP does not support session/resume or session/load for session ${sessionId}.`,
          );
        }
      } else {
        this.sessionClients.set(sessionId, client);
        const remembered = this.clientConfigs.get(client);
        if (remembered) {
          parsedConfig = { ...remembered };
        }
      }

      if (opts.permission) {
        await syncPermissionModeToSession(
          agent,
          sessionId,
          opts.permission,
          sessionConfigOptions,
          sessionModes,
          turnAbort.signal,
        );
      }

      opts.onSessionCreated?.(sessionId);

      let modelSkipped = false;
      let reasoningSkipped = false;
      const notes: string[] = [];

      if (opts.model !== undefined && opts.model !== '') {
        if (parsedConfig.models.length > 0) {
          const matchedModel = matchModelChoice(parsedConfig.models, opts.model);
          if (!matchedModel) {
            if (lenient) {
              modelSkipped = true;
              notes.push(
                `Requested model "${opts.model}" not found in dsh catalog; using session default${
                  parsedConfig.currentModel ? ` "${parsedConfig.currentModel}"` : ''
                }.`,
              );
            } else {
              throw new DshAcpConfigError(
                `Requested model "${opts.model}" not found in dsh catalog.`,
              );
            }
          } else if (matchedModel !== parsedConfig.currentModel) {
            parsedConfig = await applySessionModelChoice(
              agent,
              sessionId,
              matchedModel,
              parsedConfig,
              sessionConfigOptions,
              legacyModels,
              turnAbort.signal,
            );
          }
        } else if (lenient) {
          modelSkipped = true;
          notes.push(
            `DSH ACP session exposes no model catalog; model "${opts.model}" was not applied.`,
          );
        } else {
          throw new DshAcpConfigError(
            `DSH ACP session exposes no model catalog; cannot apply model "${opts.model}".`,
          );
        }
      }

      if (opts.reasoningEffort !== undefined && opts.reasoningEffort !== '') {
        if (parsedConfig.reasoningOptions.length > 0) {
          const matchedEffort = matchReasoningChoice(
            parsedConfig.reasoningOptions,
            opts.reasoningEffort,
          );
          if (!matchedEffort) {
            if (lenient) {
              reasoningSkipped = true;
              notes.push(
                `Requested reasoningEffort "${opts.reasoningEffort}" is not offered by the selected model; keeping session default${
                  parsedConfig.currentReasoningEffort
                    ? ` "${parsedConfig.currentReasoningEffort}"`
                    : ''
                }.`,
              );
            } else {
              throw new DshAcpConfigError(
                `Requested reasoningEffort "${opts.reasoningEffort}" is not supported by the selected model.`,
              );
            }
          } else if (matchedEffort !== parsedConfig.currentReasoningEffort) {
            const updated = await agent.request(
              methods.agent.session.setConfigOption,
              {
                sessionId,
                configId: 'reasoning_effort',
                value: matchedEffort,
              },
              { cancellationSignal: turnAbort.signal },
            );
            parsedConfig = parseAcpConfigOptions(updated.configOptions, legacyModels);
          }
        } else if (lenient) {
          reasoningSkipped = true;
          notes.push(
            `DSH ACP session exposes no reasoning_effort option; reasoningEffort "${opts.reasoningEffort}" was not applied.`,
          );
        } else {
          throw new DshAcpConfigError(
            `DSH ACP session exposes no reasoning_effort option; cannot apply "${opts.reasoningEffort}".`,
          );
        }
      }

      this.clientConfigs.set(client, { ...parsedConfig });

      unregister = client.registerSessionListener(sessionId, {
        onText: (chunk) => {
          outputText += chunk;
          touch();
          opts.onText?.(chunk);
        },
        onThought: (chunk) => {
          thoughtSummary += chunk;
          touch();
          opts.onThought?.(chunk);
        },
        onToolCall: (info) => {
          touch();
          opts.onToolCall?.(info);
        },
        onToolResult: (callId, status, preview) => {
          touch();
          opts.onToolResult?.(callId, status, preview);
        },
        onUsage: (usage) => {
          touch();
          latestUsage = usage;
          opts.onUsage?.(usage);
        },
        ...(opts.onPermissionRequest
          ? {
              onPermissionRequest: (request) => opts.onPermissionRequest!(request),
            }
          : {}),
      });

      const promptPromise = agent.request(
        methods.agent.session.prompt,
        {
          sessionId,
          prompt: [{ type: 'text', text: opts.prompt }],
        },
        { cancellationSignal: turnAbort.signal },
      );

      const abortPromise = new Promise<'aborted'>((resolve) => {
        if (turnAbort.signal.aborted) {
          resolve('aborted');
        } else {
          turnAbort.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
        }
      });
      const outcome = await Promise.race([
        promptPromise.then(
          (res) => ({ kind: 'response' as const, res }),
          (error) => ({ kind: 'error' as const, error }),
        ),
        abortPromise.then(() => ({ kind: 'aborted' as const })),
      ]);

      if (outcome.kind === 'error') {
        if (abortReason) return abortResult();
        throw outcome.error;
      }
      if (outcome.kind === 'aborted' || abortReason) {
        // Give the agent a brief grace period to settle session/prompt after cancel.
        await Promise.race([
          promptPromise.then(
            () => undefined,
            () => undefined,
          ),
          delay(CANCEL_GRACE_MS),
        ]);
        return abortResult();
      }

      const promptRes = outcome.res;
      const mergedUsage = mergePromptUsage(latestUsage, promptRes.usage);
      if (mergedUsage && !isSameUsage(latestUsage, mergedUsage)) {
        latestUsage = mergedUsage;
        opts.onUsage?.(mergedUsage);
      }

      const stopReason: string = promptRes.stopReason;
      const ok = stopReason !== 'cancelled' && stopReason !== 'error';
      return {
        ok,
        sessionId,
        stopReason,
        outputText: outputText.trim(),
        ...(thoughtSummary.trim() ? { thoughtSummary: thoughtSummary.trim() } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        ...(parsedConfig.currentModel ? { model: parsedConfig.currentModel } : {}),
        ...(modelSkipped ? { modelSkipped: true } : {}),
        ...(notes.length > 0 ? { modelNote: notes.join(' ') } : {}),
        ...(reasoningSkipped ? { reasoningSkipped: true } : {}),
      };
    } catch (error) {
      if (error instanceof DshAcpConfigError) throw error;
      if (abortReason) return abortResult();
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        sessionId,
        outputText: outputText.trim(),
        ...(thoughtSummary.trim() ? { thoughtSummary: thoughtSummary.trim() } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        ...(parsedConfig.currentModel ? { model: parsedConfig.currentModel } : {}),
        error: message,
      };
    } finally {
      if (totalTimer) clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      opts.signal?.removeEventListener('abort', onCallerAbort);
      unregister?.();
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    const client = this.sessionClients.get(sessionId);
    if (!client || !client.isConnected()) return;
    const agent = await client.ensureConnected();
    await agent.notify(methods.agent.session.cancel, { sessionId });
  }

  async dispose(): Promise<void> {
    const clients = [...this.profileClients.values()];
    this.profileClients.clear();
    this.sessionClients.clear();
    this.clientConfigs.clear();
    this.probeCache.clear();
    await Promise.allSettled(clients.map((client) => client.dispose()));
  }
}
