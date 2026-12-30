// DSH (DeepSeek Harness) ACP transport: shared type declarations.
// Self-contained port of agent-commander's DSH ACP client/adapter types.

export type DshAcpPermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export type DshAcpPermissionDecision = 'allow' | 'deny' | 'cancelled';

export interface DshAcpModelOption {
  value: string;
  name: string;
  provider?: string;
  description?: string;
}

export interface DshAcpReasoningOption {
  value: string;
  name: string;
  description?: string;
}

export interface DshAcpUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  contextWindow?: number;
}

export interface DshAcpToolCallInfo {
  callId: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
}

export interface DshAcpPermissionOption {
  optionId: string;
  kind?: string;
}

export interface DshAcpPermissionRequest {
  toolName: string;
  options: DshAcpPermissionOption[];
}

export interface DshAcpTurnOptions {
  cwd: string;
  prompt: string;
  permission?: DshAcpPermissionMode;
  sessionId?: string;
  model?: string;
  reasoningEffort?: string;
  /** When true (default), an unmatched model / reasoningEffort is skipped instead of throwing. */
  lenientModel?: boolean;
  /** Test hook: forces strict model/reasoning matching (throws on mismatch) even if lenientModel is true. */
  strictModel?: boolean;
  dshCommand?: string;
  dshHome?: string;
  dataDir?: string;
  additionalDirectories?: string[];
  timeoutMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  /** Unit-test seam: replaces spawning a real dsh process. */
  transportFactory?: () => Promise<{ stream?: unknown; agentApp?: unknown }>;
  onSessionCreated?: (sessionId: string) => void;
  onText?: (chunk: string) => void;
  onThought?: (chunk: string) => void;
  onToolCall?: (info: DshAcpToolCallInfo) => void;
  onToolResult?: (callId: string, status: 'completed' | 'failed', preview?: string) => void;
  onUsage?: (usage: DshAcpUsage) => void;
  onPermissionRequest?: (request: DshAcpPermissionRequest) => Promise<DshAcpPermissionDecision>;
}

export interface DshAcpTurnResult {
  ok: boolean;
  sessionId: string;
  stopReason?: string;
  outputText: string;
  thoughtSummary?: string;
  usage?: DshAcpUsage;
  model?: string;
  error?: string;
  aborted?: boolean;
  timedOut?: boolean;
  /** True when a requested model override was skipped (lenient mode). */
  modelSkipped?: boolean;
  /** Human-readable note about skipped model / reasoning overrides. */
  modelNote?: string;
  /** True when a requested reasoningEffort override was skipped (lenient mode). */
  reasoningSkipped?: boolean;
}

export interface DshAcpProbeOptions {
  cwd?: string;
  dshCommand?: string;
  dshHome?: string;
  dataDir?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  force?: boolean;
  /** Unit-test seam; same shape as DshAcpTurnOptions.transportFactory. */
  transportFactory?: () => Promise<{ stream?: unknown; agentApp?: unknown }>;
}

export interface DshAcpProbeResult {
  installed: boolean;
  resolvedExecutable?: string;
  connected: boolean;
  models: DshAcpModelOption[];
  currentModel?: string;
  reasoningOptions: DshAcpReasoningOption[];
  currentReasoningEffort?: string;
  error?: string;
  probedAt: number;
}

export interface DshAcpInstallInfo {
  installed: boolean;
  resolvedExecutable?: string;
}

export interface DshAcpParsedConfigOptions {
  models: DshAcpModelOption[];
  currentModel?: string;
  reasoningOptions: DshAcpReasoningOption[];
  currentReasoningEffort?: string;
}

export interface DshAcpLegacySessionModels {
  availableModels?: Array<{
    modelId: string;
    name?: string;
    description?: string | null;
  }>;
  currentModelId?: string;
}

/** Minimal DSH agent configuration needed to launch the ACP child process. */
export interface DshAcpClientConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  fallbackCommands?: string[];
  env?: Record<string, string>;
  dshHome?: string;
}

export interface DshAcpLaunchProfile {
  dshPermissionMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  dshAdditionalWritableRoots?: string[];
  workspaceRootFallback?: string;
}

export interface DshAcpSessionListener {
  onText?: (chunk: string) => void;
  onThought?: (chunk: string) => void;
  onToolCall?: (info: DshAcpToolCallInfo) => void;
  onToolResult?: (callId: string, status: 'completed' | 'failed', preview?: string) => void;
  onUsage?: (usage: DshAcpUsage) => void;
  onPermissionRequest?: (
    request: DshAcpPermissionRequest,
    signal: AbortSignal,
  ) => Promise<DshAcpPermissionDecision>;
}

export type DshAcpTransportTarget = { stream?: unknown; agentApp?: unknown };
export type DshAcpTransportFactory = () => Promise<DshAcpTransportTarget>;
