// Public API for the self-contained DSH ACP transport module.
// Bundled by esbuild into sidecars/beautify_hub/dsh_acp.mjs (zero external runtime deps).
import { DshAcpAdapter } from './acp-adapter.js';
import type {
  DshAcpInstallInfo,
  DshAcpProbeOptions,
  DshAcpProbeResult,
  DshAcpTurnOptions,
  DshAcpTurnResult,
} from './types.js';

export type {
  DshAcpClientConfig,
  DshAcpInstallInfo,
  DshAcpLaunchProfile,
  DshAcpLegacySessionModels,
  DshAcpModelOption,
  DshAcpParsedConfigOptions,
  DshAcpPermissionDecision,
  DshAcpPermissionMode,
  DshAcpPermissionOption,
  DshAcpPermissionRequest,
  DshAcpProbeOptions,
  DshAcpProbeResult,
  DshAcpReasoningOption,
  DshAcpSessionListener,
  DshAcpToolCallInfo,
  DshAcpTransportFactory,
  DshAcpTransportTarget,
  DshAcpTurnOptions,
  DshAcpTurnResult,
  DshAcpUsage,
} from './types.js';

export {
  buildDshLlmOverlay,
  buildDshSandboxOverlay,
  isDshAcpCommand,
  isDshCommand,
  mapPermissionToDshMode,
  resolveDshTargetProfile,
  stripJsMarkers,
} from './dsh-overlay.js';
export type { DshOverlayResult, DshSandboxMode, DshSandboxOverlayResult } from './dsh-overlay.js';

export {
  DEFAULT_DSH_COMMAND,
  DEFAULT_DSH_FALLBACK_COMMANDS,
  DshAcpClient,
  detectCommand,
  findExecutableOnPath,
  isSameUsage,
  mapUsageUpdateToUsage,
  mergePromptUsage,
  parseAcpConfigOptions,
  parseWindowsCmdShimContent,
  prepareSpawnInvocation,
  resolveSpawnSpec,
  resolveWindowsCmdShim,
} from './acp-client.js';
export type {
  CommandDetectionResult,
  ParsedWindowsCmdShim,
  PreparedSpawnInvocation,
  PrepareSpawnInvocationOptions,
  SpawnSpec,
  WindowsCmdShimParseOptions,
} from './acp-client.js';

export {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_TURN_TIMEOUT_MS,
  DshAcpAdapter,
  DshAcpConfigError,
  PROBE_CACHE_ERROR_TTL_MS,
  PROBE_CACHE_HEALTHY_TTL_MS,
  PROBE_CACHE_NEGATIVE_TTL_MS,
  PROBE_CACHE_TIMEOUT_TTL_MS,
} from './acp-adapter.js';

const adapter = new DshAcpAdapter();

/** Runs one prompt turn against DSH over ACP (creating, resuming, or loading the session). */
export async function runDshAcpTurn(opts: DshAcpTurnOptions): Promise<DshAcpTurnResult> {
  return adapter.runTurn(opts);
}

/** Probes DSH over ACP: connects, opens a throwaway session, and reads the model catalog. */
export async function probeDshAcp(opts: DshAcpProbeOptions = {}): Promise<DshAcpProbeResult> {
  return adapter.probe(opts);
}

/** Sends session/cancel for a session known to this module (no-op when not connected). */
export async function cancelDshAcpSession(sessionId: string): Promise<void> {
  return adapter.cancelSession(sessionId);
}

/** Disposes every pooled DSH ACP connection and clears probe caches. */
export async function disposeDshAcp(): Promise<void> {
  return adapter.dispose();
}

/** Synchronous PATH lookup for the DSH executable (dsh / dsh.cmd / dsh.exe / dsh-headless). */
export function isDshAcpInstalled(dshCommand?: string): DshAcpInstallInfo {
  return adapter.isInstalled(dshCommand);
}

/** Shared adapter instance (exposed for tests / advanced integration). */
export function getDshAcpAdapter(): DshAcpAdapter {
  return adapter;
}
