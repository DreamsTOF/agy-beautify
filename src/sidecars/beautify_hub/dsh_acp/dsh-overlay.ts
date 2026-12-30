// DSH overlay helpers: LLM provider overlay (inherit sibling profile model pools),
// sandbox-policy overlay (extra writable roots), and permission mapping.
// Ported from agent-commander/src/server/config/dsh-overlay.ts (DSH-only subset).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';

export interface DshOverlayResult {
  overlayPath?: string;
  hash: string;
  providerIds: string[];
  sourceProfiles: string[];
}

export type DshSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface DshSandboxOverlayResult {
  overlayPath: string;
  hash: string;
  roots: string[];
}

const TARGET_LLM_ROW_IDS = new Set(['llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account']);
const SIBLING_PROFILES = ['tui', 'qq', 'desktop', 'web'] as const;

const JS_EXPR_MARKER = '__dshJsExpr';

const DSH_YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([
  new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    construct: () => ({ [JS_EXPR_MARKER]: true }),
  }),
  new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'sequence',
    construct: () => ({ [JS_EXPR_MARKER]: true }),
  }),
  new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'mapping',
    construct: () => ({ [JS_EXPR_MARKER]: true }),
  }),
]);

function isJsMarker(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>)[JS_EXPR_MARKER] === true,
  );
}

/** Recursively drops `!!js` expression placeholders so they never leak into generated overlays. */
export function stripJsMarkers(value: unknown): unknown {
  if (isJsMarker(value)) return undefined;
  if (Array.isArray(value)) {
    const cleaned = value.map(stripJsMarkers).filter((item) => item !== undefined);
    return cleaned;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = stripJsMarkers(v);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return out;
  }
  return value;
}

function commandBaseName(command: string): string {
  const trimmed = command.trim();
  const base = trimmed.split(/[\\/]/).pop() ?? '';
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

/** True for any DeepSeek Harness executable name (dsh, dsh.cmd, dsh-headless, ...). */
export function isDshCommand(command: string): boolean {
  const base = commandBaseName(command);
  return base === 'dsh' || base === 'dsh-headless';
}

/**
 * True when the command is a DSH ACP launch that this module may augment with
 * `--patch <overlay>`. Explicit `--patch` args opt the user out of the LLM overlay.
 */
export function isDshAcpCommand(command: string, args: readonly string[] = []): boolean {
  if (!isDshCommand(command)) return false;
  if (args.some((arg) => arg === '--patch' || arg.startsWith('--patch='))) {
    return false;
  }
  return true;
}

export function mapPermissionToDshMode(
  permission?: string,
): DshSandboxMode | undefined {
  switch (permission) {
    case 'read-only':
      return 'read-only';
    case 'workspace-write':
    case 'workspace-exec':
      return 'workspace-write';
    case 'danger-full-access':
    case 'full-access':
      return 'danger-full-access';
    default:
      return undefined;
  }
}

function canonicalizeWritableRoot(root: string): string {
  const resolved = path.resolve(root);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

async function atomicWriteText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, content, 'utf8');
  await rename(tmpPath, filePath);
}

export async function buildDshSandboxOverlay(options: {
  dataDir: string;
  mode: DshSandboxMode;
  additionalWritableRoots: string[];
  workspaceRootFallback?: string;
}): Promise<DshSandboxOverlayResult> {
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const raw of options.additionalWritableRoots) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const canonical = canonicalizeWritableRoot(raw.trim());
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(canonical);
  }

  const yamlText = yaml.dump(
    [
      {
        id: 'sandbox-policy',
        name: '@deepseek-ai/dsh-sandbox-policy',
        config: {
          mode: options.mode,
          workspaceRoot: options.workspaceRootFallback ?? os.tmpdir(),
          additionalWritableRoots: roots,
        },
      },
    ],
    { lineWidth: 120, noRefs: true },
  );
  const hash = createHash('sha256').update(yamlText).digest('hex');
  const overlayPath = path.join(
    options.dataDir,
    `dsh-sandbox-overlay-${hash.slice(0, 12)}.yml`,
  );
  await atomicWriteText(overlayPath, yamlText);

  return { overlayPath, hash, roots };
}

export function resolveDshTargetProfile(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a) continue;
    if (a === '--profile' && args[i + 1]) {
      return args[i + 1]!;
    }
    if (a.startsWith('--profile=')) {
      return a.slice('--profile='.length);
    }
  }
  return 'acp';
}

const TARGET_AGENT_ROW_IDS = new Set(['agent-default-model', 'agent-preset-registry']);

function resolveSiblingBundleEntry(dshHome: string, profile: string, bundle: string): string {
  const pkgDir = path.join(dshHome, 'profiles', profile, 'node_modules', ...bundle.split('/'));
  const candidates = [path.join(pkgDir, 'index.js'), path.join(pkgDir, 'lib', 'index.js')];
  try {
    const pkgPath = path.join(pkgDir, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { main?: unknown; exports?: unknown };
      const exportsField = pkg.exports;
      const dotExport =
        typeof exportsField === 'string'
          ? exportsField
          : exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)
            ? (exportsField as Record<string, unknown>)['.']
            : undefined;
      const rootExport =
        typeof dotExport === 'string'
          ? dotExport
          : dotExport && typeof dotExport === 'object' && !Array.isArray(dotExport)
            ? (dotExport as Record<string, unknown>).default
            : undefined;
      for (const rel of [pkg.main, rootExport]) {
        if (typeof rel === 'string' && rel.trim()) candidates.push(path.resolve(pkgDir, rel.trim()));
      }
    }
  } catch {}
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

export async function buildDshLlmOverlay(options: {
  dataDir: string;
  dshHome?: string;
  targetProfile?: string;
}): Promise<DshOverlayResult> {
  const dshHome = path.resolve(
    options.dshHome ??
      (process.env.DSH_HOME && process.env.DSH_HOME.trim()
        ? process.env.DSH_HOME.trim()
        : path.join(os.homedir(), '.dsh')),
  );
  const targetProfile = (options.targetProfile ?? 'acp').toLowerCase();

  const mergedPiAiProviders: Record<string, Record<string, unknown>> = {};
  let piAiRowName = '@deepseek-ai/dsh-llm-pi-ai';
  let hasPiAi = false;

  const latestOtherRows = new Map<string, Record<string, unknown>>();
  const agentRows = new Map<string, Record<string, unknown>>();
  const profileBundles = new Map<string, string[]>();
  const presetProfiles = new Set<string>();
  const sourceProfiles: string[] = [];

  for (const profile of SIBLING_PROFILES) {
    if (profile.toLowerCase() === targetProfile) continue;
    const patchPath = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
    if (!existsSync(patchPath)) continue;

    try {
      const pkgPath = path.join(dshHome, 'profiles', profile, 'package.json');
      if (existsSync(pkgPath)) {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as {
          dsh?: { profile?: { bundles?: unknown } };
        };
        const bundles = pkg?.dsh?.profile?.bundles;
        if (Array.isArray(bundles)) {
          profileBundles.set(
            profile,
            bundles.filter((bundle): bundle is string => typeof bundle === 'string' && bundle.trim().length > 0),
          );
        }
      }
    } catch {}

    let parsed: unknown;
    try {
      const content = await readFile(patchPath, 'utf8');
      parsed = yaml.load(content, { schema: DSH_YAML_SCHEMA });
    } catch (error) {
      process.stderr.write(
        `[agy-beautify] Failed to parse DSH patch ${patchPath}: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      continue;
    }

    if (!Array.isArray(parsed)) continue;

    let profileContributed = false;
    for (const rawRow of parsed) {
      if (!rawRow || typeof rawRow !== 'object') continue;
      const row = rawRow as Record<string, unknown>;
      const id = typeof row.id === 'string' ? row.id : '';
      if (TARGET_AGENT_ROW_IDS.has(id)) {
        const cleanedAgentConfig = stripJsMarkers(row.config);
        if (
          cleanedAgentConfig &&
          typeof cleanedAgentConfig === 'object' &&
          !Array.isArray(cleanedAgentConfig) &&
          Object.keys(cleanedAgentConfig as Record<string, unknown>).length > 0
        ) {
          // Prefer the desktop profile's agent rows; other siblings (e.g. web) may
          // carry stale or partial copies (such as a truncated provider id).
          const replaceAgentRow = !agentRows.has(id) || profile === 'desktop';
          if (replaceAgentRow) {
            agentRows.set(id, {
              id,
              ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}),
              config: cleanedAgentConfig,
            });
            if (id === 'agent-preset-registry') {
              presetProfiles.clear();
              presetProfiles.add(profile);
            }
            profileContributed = true;
          }
        }
        continue;
      }
      if (!TARGET_LLM_ROW_IDS.has(id)) continue;

      const cleanedConfig = stripJsMarkers(row.config);
      if (
        !cleanedConfig ||
        typeof cleanedConfig !== 'object' ||
        Array.isArray(cleanedConfig) ||
        Object.keys(cleanedConfig as Record<string, unknown>).length === 0
      ) {
        continue;
      }

      if (id === 'llm-pi-ai') {
        const cfgObj = cleanedConfig as Record<string, unknown>;
        const providers = cfgObj.providers;
        if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
          if (typeof row.name === 'string' && row.name) {
            piAiRowName = row.name;
          }
          for (const [providerId, providerCfg] of Object.entries(
            providers as Record<string, unknown>,
          )) {
            if (providerCfg && typeof providerCfg === 'object' && !Array.isArray(providerCfg)) {
              mergedPiAiProviders[providerId] = providerCfg as Record<string, unknown>;
              hasPiAi = true;
              profileContributed = true;
            }
          }
        }
      } else {
        const entry: Record<string, unknown> = {
          id,
          ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}),
          config: cleanedConfig,
        };
        latestOtherRows.set(id, entry);
        profileContributed = true;
      }
    }

    if (profileContributed) {
      sourceProfiles.push(profile);
    }
  }

  const outputRows: Record<string, unknown>[] = [];
  const providerIds = Object.keys(mergedPiAiProviders);

  if (hasPiAi && providerIds.length > 0) {
    outputRows.push({
      id: 'llm-pi-ai',
      name: piAiRowName,
      config: {
        providers: mergedPiAiProviders,
      },
    });
  }

  for (const rowId of ['llm-deepseek', 'llm-deepseek-account']) {
    const row = latestOtherRows.get(rowId);
    if (row) {
      outputRows.push(row);
    }
  }

  const isAcpTarget = targetProfile === 'acp';
  const defaultModelRow = agentRows.get('agent-default-model');
  if (defaultModelRow) outputRows.push(defaultModelRow);
  const defaultModelConfig =
    defaultModelRow && defaultModelRow.config && typeof defaultModelRow.config === 'object'
      ? (defaultModelRow.config as Record<string, unknown>)
      : undefined;
  const defaultProvider = typeof defaultModelConfig?.provider === 'string' ? defaultModelConfig.provider.trim() : '';
  const defaultModel = typeof defaultModelConfig?.model === 'string' ? defaultModelConfig.model.trim() : '';
  const defaultProviderAvailable =
    providerIds.includes(defaultProvider) ||
    defaultProvider === 'deepseek-account' ||
    defaultProvider === 'deepseek-official';
  if (isAcpTarget && defaultProvider && defaultModel && defaultProviderAvailable) {
    // The ACP plugin passes its own row config as each new agent's default route;
    // align it with the desktop profile so a session never falls back to the
    // keyless deepseek-official route when the client omits a model choice.
    outputRows.push({ id: 'acp', config: { provider: defaultProvider, model: defaultModel } });
  }

  const presetRegistryRow = agentRows.get('agent-preset-registry');
  if (presetRegistryRow) {
    outputRows.push(isAcpTarget ? { ...presetRegistryRow, disabled: false } : presetRegistryRow);
  }
  const presetRegistryConfig =
    presetRegistryRow && presetRegistryRow.config && typeof presetRegistryRow.config === 'object'
      ? (presetRegistryRow.config as Record<string, unknown>)
      : undefined;
  const selectedPreset =
    typeof presetRegistryConfig?.selectedDefault === 'string' ? presetRegistryConfig.selectedDefault.trim() : '';

  if (isAcpTarget && selectedPreset && /^[a-zA-Z0-9._-]+$/.test(selectedPreset)) {
    const presetSourceProfile =
      ['desktop', ...[...presetProfiles].filter((p) => p !== 'desktop')].find((p) => presetProfiles.has(p)) ?? '';
    const presetBundle = (profileBundles.get(presetSourceProfile) ?? []).find((bundle) =>
      /compact-batching|ptc/i.test(bundle),
    );
    const presetEntry = presetBundle
      ? resolveSiblingBundleEntry(dshHome, presetSourceProfile, presetBundle)
      : '';
    outputRows.push(
      { id: 'ptc-runtime', config: { timeoutMs: 2147483647, maxTimeoutMs: 2147483647 } },
      { id: 'tool-registry-native', disabled: true },
      { id: 'tool-registry-ptc', disabled: false },
    );
    if (presetEntry && presetBundle) {
      outputRows.push({
        insert: [
          {
            id: presetBundle,
            name: pathToFileURL(presetEntry).href,
          },
        ],
      });
    }
    try {
      const bridgeSrc = await readFile(new URL('./dsh_preset_bridge.mjs', import.meta.url), 'utf8');
      const bridgePath = path.join(options.dataDir, 'dsh-preset-bridge.mjs');
      await atomicWriteText(bridgePath, bridgeSrc.replace('__DSH_PRESET_ID__', JSON.stringify(selectedPreset)));
      outputRows.push({
        insert: [
          {
            id: 'agy-dsh-preset-bridge',
            name: pathToFileURL(bridgePath).href,
          },
        ],
      });
    } catch (error) {
      process.stderr.write(
        `[agy-beautify] Failed to prepare DSH preset bridge: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
  }

  if (outputRows.length === 0) {
    return {
      hash: 'empty',
      providerIds: [],
      sourceProfiles: [],
    };
  }

  const yamlText = `# Auto-generated by agy-beautify from DSH profiles (${sourceProfiles.join(', ')})\n${yaml.dump(
    outputRows,
    { lineWidth: 120, noRefs: true },
  )}`;
  const hash = createHash('sha256').update(yamlText).digest('hex');
  const overlayPath = path.join(options.dataDir, 'dsh-llm-overlay.yml');
  await atomicWriteText(overlayPath, yamlText);

  return {
    overlayPath,
    hash,
    providerIds,
    sourceProfiles,
  };
}
