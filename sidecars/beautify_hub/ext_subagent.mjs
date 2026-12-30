import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rawFs, withNoAsar } from "./raw_fs.mjs";
import { getConfigDir, MAX_SUBAGENT_TIMEOUT_SEC } from "./settings.mjs";
import { isDshAcpInstalled, runDshAcpTurn } from "./dsh_acp.mjs";
import {
  allocateBatchId,
  createOrUpdateBatch,
  evaluateBatchWakeup,
  handleSidecarExternalWake,
  isAgentApiWakeAvailable,
  isPreToolHookConfigured,
  listArmedBatchesForSession,
  markBatchAcked,
  markBatchDispatched,
  recordBatchMemberResult,
  suppressBatchesForShutdown
} from "./ext_wakeup.mjs";
import {
  CODEX_DEFAULT_MODELS,
  OPENAI_API_PRESETS,
  buildCodexSpawnSpec,
  collectAllProviderSecrets,
  createHttpSessionStore,
  deleteApiConnectionKey,
  detectCodexCli,
  discoverOpenAiModels,
  getApiConnectionKey,
  isLocalOrPrivateHost,
  normalizeOpenAiBaseUrl,
  parseCodexJsonLine,
  resolveBackendForProvider,
  runOpenAiAgentLoop,
  sanitizeApiConnections,
  sanitizeConnSlug,
  saveApiConnectionKey
} from "./ext_providers.mjs";
function findInPath(cmd, envPath = process.env.PATH || "") {
  if (!cmd || !envPath) return "";
  for (const dir of String(envPath).split(delimiter)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, "");
    if (!cleanDir) continue;
    const full = join(cleanDir, cmd);
    try {
      accessSync(full, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
      return full;
    } catch {
    }
  }
  return "";
}
const EXT_SUBAGENT_BACKENDS = [
  { id: "deepseek-harness", name: "DeepSeek Harness CLI (dsh)", shortName: "DeepSeek CLI", icon: "\u26A1", ready: true },
  { id: "codex-cli", name: "OpenAI Codex CLI (codex)", shortName: "Codex CLI", icon: "\u{1F9EC}", ready: true },
  { id: "openai-api", name: "\u901A\u7528 OpenAI \u517C\u5BB9 API (Key)", shortName: "OpenAI API", icon: "\u{1F50C}", ready: true }
];
const MODEL_ROUTING_POLICIES = [
  {
    id: "orchestrator-free",
    name: "\u{1F916} \u514D\u8D39/\u767D\u540D\u5355\u5185\u4E3B\u6A21\u578B\u81EA\u9009\uFF08\u63A8\u8350\uFF09",
    shortName: "\u514D\u8D39\u767D\u540D\u5355",
    desc: "\u5141\u8BB8\u4E3B\u6A21\u578B\u4ECE 0x \u514D\u8D39\u6A21\u578B\u4E0E\u4F60\u52FE\u9009\u7684\u767D\u540D\u5355\u4E2D\u6309\u5B50\u4EFB\u52A1\u81EA\u7531\u7F16\u6392\uFF0C\u4E25\u7981\u8D8A\u6743\u8C03\u7528\u9AD8\u500D\u7387/\u4ED8\u8D39\u6A21\u578B"
  },
  {
    id: "user-locked",
    name: "\u{1F512} \u4E25\u683C\u9501\u5B9A\u6211\u6307\u5B9A\u7684\u6A21\u578B",
    shortName: "\u7528\u6237\u9501\u5B9A",
    desc: "\u4E3B\u6A21\u578B\u6240\u6709\u5916\u90E8\u5B50\u4EE3\u7406\u6D3E\u53D1\u5747\u5F3A\u5236\u4F7F\u7528\u4F60\u6307\u5B9A\u7684\u9ED8\u8BA4/\u89D2\u8272\u6A21\u578B\uFF0C\u4E0D\u5141\u8BB8\u4E3B\u6A21\u578B\u81EA\u884C\u66F4\u6362"
  },
  {
    id: "orchestrator-any",
    name: "\u2728 \u4E3B\u6A21\u578B\u81EA\u7531\u9009\u7528\u684C\u9762\u5168\u90E8\u6A21\u578B",
    shortName: "\u5168\u90E8\u5F00\u653E",
    desc: "\u5141\u8BB8\u4E3B\u6A21\u578B\u4ECE\u4F60 DeepSeek Harness \u684C\u9762\u7AEF\u5DF2\u63A5\u5165\u7684\u5168\u90E8\u6A21\u578B\u4E2D\u6309\u9700\u7F16\u6392"
  }
];
const ORCHESTRATION_MODES = [
  {
    id: "balanced",
    name: "\u2696\uFE0F \u5747\u8861\u7F16\u6392\uFF08\u63A8\u8350\uFF09",
    shortName: "\u5747\u8861\u534F\u4F5C",
    desc: "\u591A\u6587\u4EF6\u8C03\u7814\u3001Bug\u6839\u56E0\u6392\u67E5\u3001\u957F\u62A5\u544A\u64B0\u5199\u3001\u6279\u91CF\u7F16\u7801/\u5355\u6D4B\u4EA4\u7ED9\u5916\u90E8\u5B50\u4EE3\u7406\uFF1B1-3\u884C\u5FAE\u6539\u3001\u8054\u7F51\u641C\u7D22\u4E0E\u9A8C\u6536\u7531\u4E3B\u6A21\u578B\u76F4\u63A5\u5B8C\u6210"
  },
  {
    id: "aggressive",
    name: "\u{1F680} \u6781\u9650\u7701 Token",
    shortName: "\u6781\u9650\u7701\u6D41",
    desc: "\u9664\u6781\u7B80\u95EE\u7B54\u5916\uFF0C\u6240\u6709\u4EE3\u7801\u68C0\u7D22\u3001\u5206\u6790\u3001\u6587\u6863\u8349\u62DF\u4E0E\u7F16\u7801\u5747\u4F18\u5148\u59D4\u6258\u5916\u90E8\u5B50\u4EE3\u7406\uFF0C\u4E3B\u6A21\u578B\u4E13\u6CE8\u62C6\u89E3\u89C4\u5212\u4E0E\u6700\u7EC8\u628A\u5173"
  },
  {
    id: "manual",
    name: "\u{1F590}\uFE0F \u6309\u9700\u8F85\u52A9",
    shortName: "\u6309\u9700\u8F85\u52A9",
    desc: "\u4EC5\u5F53\u4F60\u660E\u786E\u8981\u6C42\u6216\u9047\u5230\u9AD8\u6D88\u8017\u5927\u4EFB\u52A1\u65F6\u624D\u8C03\u7528\u5916\u90E8\u5B50\u4EE3\u7406\uFF0C\u65E5\u5E38\u4FDD\u6301\u4E3B\u6A21\u578B\u76F4\u51FA"
  },
  {
    id: "smart-matrix",
    name: "\u{1F9ED} \u667A\u80FD\u6D3E\u5355\u77E9\u9635",
    shortName: "\u6D3E\u5355\u77E9\u9635",
    desc: "\u6BCF\u8F6E\u6309\u96BE\u5EA6\u4E0E\u9700\u6C42\uFF08\u8D28\u91CF\u6216\u901F\u5EA6\uFF09\u5224\u65AD\u3002\u4E3B\u6A21\u578B\u8D1F\u8D23\u6838\u5FC3\u96BE\u70B9\u4E0E\u9AD8\u8FDE\u7EED\u6027\u4EFB\u52A1\uFF0C\u4EC5\u5C06\u8303\u56F4\u660E\u786E\u7684\u5916\u56F4\u4EFB\u52A1\u4EA4\u7ED9\u5916\u90E8\u5B50\u4EE3\u7406\u3002"
  }
];
const STICKY_SESSION_TTL_MS = 15 * 6e4;
const STICKY_SESSION_MAX_TOKENS = 48e3;
const STICKY_SESSION_MAX_TURNS = 8;
const DEFAULT_ROLE_PRESETS = [
  { id: "research", name: "\u4EE3\u7801\u8C03\u7814\u5458", icon: "\u{1F50D}", permissionMode: "read-only", modelKey: "" },
  { id: "coder", name: "\u7F16\u7801\u5B9E\u73B0\u5458", icon: "\u{1F6E0}\uFE0F", permissionMode: "workspace-write", modelKey: "" },
  { id: "debugger", name: "\u6392\u9519\u67B6\u6784\u5E08", icon: "\u{1F9E0}", permissionMode: "read-only", modelKey: "" },
  { id: "tester", name: "\u5355\u6D4B\u5BA1\u67E5\u5458", icon: "\u{1F9EA}", permissionMode: "workspace-write", modelKey: "" }
];
const DSH_MODEL_PRESETS = [
  { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", desc: "DeepSeek Harness \u5B98\u65B9\u9ED8\u8BA4\u6A21\u578B\uFF08\u9AD8\u901F \xB7 1M \u4E0A\u4E0B\u6587\uFF09", nativeOfficial: true },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", desc: "DeepSeek Harness \u5B98\u65B9\u65D7\u8230\u7F16\u7801\u4E0E\u6DF1\u5EA6\u63A8\u7406\u6A21\u578B", nativeOfficial: true },
  { id: "deepseek-chat", name: "DeepSeek Chat", desc: "DeepSeek \u5B98\u65B9 API \u517C\u5BB9\u65E7\u522B\u540D", legacy: true },
  { id: "deepseek-reasoner", name: "DeepSeek Reasoner", desc: "DeepSeek \u5B98\u65B9 API \u6DF1\u5EA6\u63A8\u7406\u65E7\u522B\u540D", legacy: true }
];
const DRAFT_OVERRIDE_TTL_MS = 15 * 6e4;
const PERMISSION_MODES = ["read-only", "workspace-write", "danger-full-access"];
const PERMISSION_RANK = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };
const DEFAULT_EXT_SUBAGENT_STATE = {
  version: 2,
  moduleEnabled: false,
  globalEnabled: false,
  sessionOverrides: {},
  pendingDraftOverride: null,
  backend: "deepseek-harness",
  dshCliPath: "",
  codexCliPath: "",
  apiConnections: [],
  dshAuthMode: "desktop-models",
  dshProvider: "",
  dshModel: "",
  reasoningEffort: "",
  modelRoutingPolicy: "orchestrator-free",
  orchestrationMode: "balanced",
  autoSessionReuse: true,
  dshTransport: "auto",
  wakeupEnabled: true,
  customDirective: "",
  allowedModels: [],
  rolePresets: DEFAULT_ROLE_PRESETS,
  permissionMode: "read-only",
  timeoutSec: 0,
  // 0 = unlimited total task time; positive values cap a single task (up to MAX_SUBAGENT_TIMEOUT_SEC)
  maxConcurrent: 2,
  cooldownSec: 2,
  activeConversationId: "",
  activeWorkspacePath: "",
  conversations: {},
  updatedAt: 0
};
function getExtSubagentDir(configDir = "") {
  return configDir || getConfigDir();
}
function getExtSubagentStatePath(configDir = "") {
  return join(getExtSubagentDir(configDir), "ext-subagent-state.json");
}
function getExtSubagentBridgePath(configDir = "") {
  return join(getExtSubagentDir(configDir), "dsh-bridge.json");
}
function getExtSubagentSecretPath(configDir = "") {
  return join(getExtSubagentDir(configDir), "dsh-api-key.secret");
}
function getExtSubagentHistoryPath(configDir = "") {
  return join(getExtSubagentDir(configDir), "dsh-jobs-history.json");
}
function sanitizeDshIdentifier(raw, fallback = "") {
  const s = String(raw || "").trim();
  if (/^[a-zA-Z0-9._:/-]{1,96}$/.test(s)) return s;
  return fallback;
}
function sanitizeDshModel(raw, fallback = "deepseek-flash") {
  return sanitizeDshIdentifier(raw, fallback);
}
function sanitizeDshProvider(raw, fallback = "") {
  const s = String(raw || "").trim();
  if (/^[a-zA-Z0-9._-]{1,64}$/.test(s)) return s;
  return fallback;
}
function makeModelKey(provider, model) {
  const p = sanitizeDshProvider(provider, "");
  const m = sanitizeDshIdentifier(model, "");
  if (!p || !m) return "";
  return `${p}::${m}`;
}
function splitModelKey(key) {
  const raw = String(key || "").trim();
  const idx = raw.indexOf("::");
  if (idx <= 0) return { provider: "", model: sanitizeDshIdentifier(raw, "") };
  return {
    provider: sanitizeDshProvider(raw.slice(0, idx), ""),
    model: sanitizeDshIdentifier(raw.slice(idx + 2), "")
  };
}
function sanitizeApiReasoningEffort(raw, fallback = "") {
  const s = String(raw || "").trim().toLowerCase();
  if (["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(s)) return s;
  return fallback;
}
function sanitizeReasoningEffort(raw, fallback = "") {
  const s = String(raw || "").trim().toLowerCase();
  if (["none", "minimal", "low", "medium", "high", "xhigh", "max", "deep", "standard", "default", "ultra", "persistent"].includes(s)) return s;
  return fallback;
}
const PLACEHOLDER_MODEL_RE = /^(?:no\s+model(?:\s+selected)?|select(?:\s+a)?\s+model|choose\s+model|loading\.{0,3}|未选择?模型|选择模型|未知模型)$/i;
function parseMainModelLabel(raw) {
  const text = String(raw || "").replace(/\s+/g, " ").trim();
  if (!text || PLACEHOLDER_MODEL_RE.test(text)) return { displayName: "", effort: "", raw: "" };
  const m = /^(.*?)\s*\(([^()]{1,32})\)\s*$/.exec(text);
  if (m && m[1].trim()) {
    const tag = m[2].trim();
    const effort = /^(?:none|minimal|low|medium|high|xhigh|max|ultra|thinking|fast|flash|reasoning)$/i.test(tag) ? tag : "";
    return {
      displayName: m[1].trim(),
      effort,
      raw: text
    };
  }
  return { displayName: text, effort: "", raw: text };
}
function formatReasoningEffortLabel(effort, backend = "") {
  const s = String(effort || "").trim().toLowerCase();
  if (!s || s === "default") return backend === "deepseek-harness" ? "\u6807\u51C6" : "\u9ED8\u8BA4";
  const map = {
    none: "\u65E0",
    minimal: "\u6781\u7B80",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "XHigh",
    max: "Max",
    ultra: "Ultra",
    persistent: "Persistent",
    deep: "\u6DF1\u5EA6\u601D\u8003",
    standard: "\u6807\u51C6"
  };
  return map[s] || effort;
}
function sanitizePermissionMode(raw, fallback = "read-only") {
  const s = String(raw || "").trim();
  return PERMISSION_MODES.includes(s) ? s : fallback;
}
function capPermissionMode(requested, ceiling) {
  const ceil = sanitizePermissionMode(ceiling, "read-only");
  if (!requested) return ceil;
  const req = sanitizePermissionMode(requested, ceil);
  return PERMISSION_RANK[req] <= PERMISSION_RANK[ceil] ? req : ceil;
}
function maxPermissionMode(a, b) {
  const left = sanitizePermissionMode(a, "read-only");
  const right = sanitizePermissionMode(b, "read-only");
  return PERMISSION_RANK[right] > PERMISSION_RANK[left] ? right : left;
}
function sanitizeAuthMode(raw, fallback = "desktop-models") {
  const s = String(raw || "").trim();
  if (["desktop-models", "auto", "deepseek-account", "deepseek-official"].includes(s)) return s;
  return fallback;
}
function sanitizeRoutingPolicy(raw, fallback = "orchestrator-free") {
  const s = String(raw || "").trim();
  if (["user-locked", "orchestrator-free", "orchestrator-any"].includes(s)) return s;
  return fallback;
}
function sanitizeOrchestrationMode(raw, fallback = "balanced") {
  const s = String(raw || "").trim();
  if (["balanced", "aggressive", "manual", "smart-matrix"].includes(s)) return s;
  return fallback;
}
function computePromptTokens(usage) {
  const u = usage && typeof usage === "object" ? usage : {};
  const inputMiss = Math.max(0, Number(u.inputTokens) || 0);
  const cacheRead = Math.max(0, Number(u.cacheReadTokens) || 0);
  const cacheWrite = Math.max(0, Number(u.cacheWriteTokens) || 0);
  return inputMiss + cacheRead + cacheWrite;
}
function computeCacheHitPct(usage) {
  const u = usage && typeof usage === "object" ? usage : {};
  const cacheRead = Math.max(0, Number(u.cacheReadTokens) || 0);
  const promptTotal = computePromptTokens(u);
  if (promptTotal <= 0) return 0;
  return Math.min(100, Math.round(cacheRead / promptTotal * 100));
}
function makeStickySessionKey(provider, model, permissionMode, roleId = "") {
  const mk = makeModelKey(provider, model) || `${provider || "default"}::${model || "default"}`;
  const perm = sanitizePermissionMode(permissionMode, "read-only");
  const role = sanitizeDshProvider(roleId, "") || "default";
  return `${mk}|${perm}|${role}`;
}
const AUTO_FINALIZE_PROMPT = [
  "STOP calling tools immediately. Do NOT read any more files, run any commands, or search further.",
  "Synthesize and output your complete, dense, structured final answer right now based strictly on the files and evidence you have already gathered in this session.",
  "Include exact filenames and line numbers you already verified; note briefly if any minor secondary detail was skipped due to budget."
].join("\n");
const MCP_SAFE_SYNC_WAIT_MS = 14e4;
const MAX_FANOUT_TASKS = 32;
function clampFanoutConcurrency(requested, ceiling) {
  const cap = Math.max(1, Math.min(16, Number(ceiling) || 2));
  const n = Number(requested);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(cap, Math.round(n))) : cap;
}
function mapFanoutTaskFields(raw) {
  const item = raw && typeof raw === "object" ? raw : {};
  return {
    ...item,
    roleId: item.roleId ?? item.role_id ?? "",
    permissionMode: item.permissionMode ?? item.permission_mode ?? "",
    modelKey: item.modelKey ?? item.model_key ?? "",
    reasoningEffort: item.reasoningEffort ?? item.reasoning_effort ?? "",
    sessionId: item.sessionId ?? item.session_id ?? "",
    newSession: item.newSession ?? item.new_session ?? false,
    contextFiles: Array.isArray(item.contextFiles) ? item.contextFiles : Array.isArray(item.context_files) ? item.context_files : [],
    acceptanceCriteria: item.acceptanceCriteria ?? item.acceptance_criteria ?? "",
    outputFormat: item.outputFormat ?? item.output_format ?? "",
    maxOutputChars: Number(item.maxOutputChars ?? item.max_output_chars) || 0
  };
}
function normalizeFanoutTasks(tasks = [], defaults = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const base = mapFanoutTaskFields(defaults);
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    const item = typeof raw === "string" ? { task: raw } : raw && typeof raw === "object" ? raw : {};
    const task = String(item.task || "").trim();
    if (!task) return { ok: false, error: `tasks[${i}].task \u4E0D\u80FD\u4E3A\u7A7A` };
    out.push({ ...base, ...mapFanoutTaskFields(item), task });
  }
  return { ok: true, tasks: out };
}
const ACP_IDLE_TIMEOUT_MS = 6e5;
function computeTimeoutPlan(timeoutSec = 0, permissionMode = "read-only") {
  const rawSec = Math.round(Number(timeoutSec) || 0);
  const unlimited = rawSec <= 0;
  const sec = unlimited ? 0 : Math.max(20, Math.min(MAX_SUBAGENT_TIMEOUT_SEC, rawSec));
  const totalMs = unlimited ? 0 : sec * 1e3;
  const canAutoFinalize = !unlimited && sec >= 60;
  const finalizeReserveMs = canAutoFinalize ? Math.min(65e3, Math.max(4e4, Math.round(totalMs * 0.22))) : 0;
  const softTimeoutMs = canAutoFinalize ? Math.max(2e4, totalMs - finalizeReserveMs) : totalMs;
  const isReadOnly = sanitizePermissionMode(permissionMode, "read-only") === "read-only";
  const maxExplorationSteps = isReadOnly ? 14 : 22;
  return {
    totalMs,
    softTimeoutMs,
    finalizeReserveMs,
    canAutoFinalize,
    maxExplorationSteps
  };
}
function buildSubagentPrompt({
  task = "",
  roleName = "",
  contextFiles = [],
  acceptanceCriteria = "",
  outputFormat = "",
  maxOutputChars = 0,
  isResumedSession = false,
  enforceDiscipline = false,
  permissionMode = "read-only",
  maxSteps = 0
} = {}) {
  const cleanTask = String(task || "").trim();
  const files = Array.isArray(contextFiles) ? contextFiles.map((f) => String(f || "").trim()).filter(Boolean).slice(0, 12) : [];
  const criteria = String(acceptanceCriteria || "").trim().slice(0, 800);
  const fmt = String(outputFormat || "").trim().toLowerCase();
  const budget = Number.isFinite(Number(maxOutputChars)) && Number(maxOutputChars) >= 200 ? Math.min(12e3, Math.round(Number(maxOutputChars))) : 0;
  const includeDiscipline = Boolean(enforceDiscipline && !isResumedSession);
  if (!files.length && !criteria && !fmt && !budget && !includeDiscipline) {
    return cleanTask;
  }
  const fmtInstructions = {
    concise: "Output a concise, high-signal summary directly answering the task (no filler).",
    bullets: "Output structured bullet points with file paths / line numbers or concrete takeaways.",
    table: "Output a compact Markdown comparison table followed by 2-3 crisp conclusions.",
    json: "Output valid JSON only (no surrounding markdown prose).",
    patch_plan: "Output target file paths, exact edit plan, edge cases, and verification command."
  };
  const parts = [];
  if (!isResumedSession && roleName) {
    parts.push(`[Role] ${roleName}`);
  }
  if (includeDiscipline) {
    const safePerm = sanitizePermissionMode(permissionMode, "read-only");
    const isReadOnly = safePerm === "read-only";
    const disciplineLines = [
      "[Execution Discipline]",
      "- Scope: own the whole assigned workstream end to end. When the task assigns modules, directories, files, or a feature, that entire scope is yours to explore, edit, and verify \u2014 size is expected. For a single-fact lookup, use targeted grep + a narrow line slice instead of full-reading unrelated files.",
      "- Completion: finish only when every acceptance criterion is implemented and verified. Use as many tool steps as the work needs, skip redundant re-reads, keep internal thinking crisp, and return partial results only when genuinely blocked (name the blocker and what remains).",
      "- Anti-False-Positive Guard Check: before claiming ANY bug, security risk, or broken branch, read at least 20 lines BEFORE the target line (and relevant callers) to verify no earlier `if (...) continue/return` or platform guard already prevents the path; state the verified guard check briefly. During security audits, explicitly check shell/command/template interpolation sinks (`bash -c`, `exec`, `eval`, config newline injection)."
    ];
    if (isReadOnly) {
      disciplineLines.push(
        "- Self-Verifying Compact Return: keep final response under ~3,600 chars (dense Markdown tables/bullets, zero filler) so the main orchestrator can use it directly without re-reading files. For every claimed bug, risk, or key branch, cite exact `file:Lstart-Lend` plus a 1-2 line verbatim code quote."
      );
    } else {
      disciplineLines.push(
        "- Write-Mode Disk-First Rule: create/edit target files DIRECTLY on disk using file tools (and run verification tests when shell execution is permitted). NEVER paste complete file contents back into your final reply \u2014 return ONLY a compact (<2,500 chars) summary listing created/edited file paths, key exported symbols, edge cases handled, and exact test pass/fail output."
      );
    }
    parts.push(disciplineLines.join("\n"));
  }
  if (fmt && fmtInstructions[fmt]) {
    parts.push(`[Output Contract] ${fmtInstructions[fmt]}${budget ? ` Keep response under ${budget} chars.` : ""}`);
  } else if (budget) {
    parts.push(`[Output Budget] Keep response concise and under ${budget} chars.`);
  }
  if (files.length) {
    parts.push(`[Target Files]
${files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (criteria) {
    parts.push(`[Acceptance Criteria]
${criteria}`);
  }
  parts.push(`[Task]
${cleanTask}`);
  return parts.join("\n\n");
}
function sanitizeRolePresets(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_ROLE_PRESETS.map((r) => ({ ...r }));
  const byId = /* @__PURE__ */ new Map();
  for (const def of DEFAULT_ROLE_PRESETS) byId.set(def.id, { ...def });
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const id = sanitizeDshProvider(item.id, "");
    if (!id) continue;
    const base = byId.get(id) || { id, name: id, icon: "\u{1F916}", permissionMode: "read-only", modelKey: "" };
    const mk = item.modelKey ? makeModelKey(splitModelKey(item.modelKey).provider, splitModelKey(item.modelKey).model) : "";
    byId.set(id, {
      id,
      name: String(item.name || base.name).trim().slice(0, 24) || base.name,
      icon: String(item.icon || base.icon).trim().slice(0, 6) || base.icon,
      permissionMode: sanitizePermissionMode(item.permissionMode, base.permissionMode),
      modelKey: mk
    });
  }
  return [...byId.values()];
}
function writeJsonAtomic(filePath, data, mode = 420) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode });
  try {
    renameSync(tmp, filePath);
  } catch {
    writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode });
    try {
      unlinkSync(tmp);
    } catch {
    }
  }
}
function sanitizeExtSubagentState(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const overrides = {};
  if (obj.sessionOverrides && typeof obj.sessionOverrides === "object") {
    const entries = Object.entries(obj.sessionOverrides).filter(([k, v]) => typeof k === "string" && k.trim().length > 0 && k.length <= 120 && typeof v === "boolean").slice(-80);
    for (const [k, v] of entries) overrides[k.trim()] = v;
  }
  const conversations = {};
  if (obj.conversations && typeof obj.conversations === "object") {
    const entries = Object.entries(obj.conversations).filter(([k, v]) => typeof k === "string" && k.trim().length > 0 && k.length <= 120 && v && typeof v === "object").sort((a, b) => (Number(b[1]?.lastSeenAt) || 0) - (Number(a[1]?.lastSeenAt) || 0)).slice(0, 60);
    for (const [k, v] of entries) {
      const sticky = {};
      if (v.stickySessions && typeof v.stickySessions === "object") {
        const sEntries = Object.entries(v.stickySessions).filter(([sk, sv]) => typeof sk === "string" && sk.length <= 160 && sv && typeof sv === "object" && typeof sv.sessionId === "string" && sv.sessionId.trim()).sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0)).slice(0, 12);
        for (const [sk, sv] of sEntries) {
          sticky[sk] = {
            sessionId: sv.sessionId.trim().slice(0, 120),
            updatedAt: Number(sv.updatedAt) || 0,
            totalTokens: Math.max(0, Number(sv.totalTokens) || 0),
            turns: Math.max(1, Number(sv.turns) || 1),
            cwd: typeof sv.cwd === "string" ? sv.cwd.slice(0, 400) : "",
            modelKey: typeof sv.modelKey === "string" ? sv.modelKey.slice(0, 140) : "",
            roleId: typeof sv.roleId === "string" ? sv.roleId.slice(0, 48) : "",
            permissionMode: sanitizePermissionMode(sv.permissionMode, "read-only")
          };
        }
      }
      conversations[k.trim()] = {
        cwd: typeof v.cwd === "string" ? v.cwd.slice(0, 400) : "",
        lastSeenAt: Number(v.lastSeenAt) || 0,
        lastInjectedSignature: typeof v.lastInjectedSignature === "string" ? v.lastInjectedSignature.slice(0, 320) : "",
        lastSessionId: typeof v.lastSessionId === "string" ? v.lastSessionId.slice(0, 120) : "",
        totalRuns: Math.max(0, Number(v.totalRuns) || 0),
        totalTokens: Math.max(0, Number(v.totalTokens) || 0),
        totalPromptTokens: Math.max(0, Number(v.totalPromptTokens) || 0),
        totalCacheReadTokens: Math.max(0, Number(v.totalCacheReadTokens) || 0),
        lastCacheHitPct: Math.max(0, Math.min(100, Number(v.lastCacheHitPct) || 0)),
        stickySessions: sticky
      };
    }
  }
  const allowedModels = Array.isArray(obj.allowedModels) ? [...new Set(obj.allowedModels.map((x) => {
    const { provider, model } = splitModelKey(x);
    return makeModelKey(provider, model);
  }).filter(Boolean))].slice(0, 60) : [];
  const clamp = (n, min, max, def) => {
    const v = Number(n);
    return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
  };
  let pendingDraftOverride = null;
  if (obj.pendingDraftOverride && typeof obj.pendingDraftOverride === "object" && typeof obj.pendingDraftOverride.enabled === "boolean") {
    const ts = Number(obj.pendingDraftOverride.updatedAt) || 0;
    if (!ts || Date.now() - ts <= DRAFT_OVERRIDE_TTL_MS) {
      pendingDraftOverride = {
        enabled: obj.pendingDraftOverride.enabled,
        updatedAt: ts || Date.now()
      };
    }
  }
  return {
    version: 2,
    moduleEnabled: Boolean(obj.moduleEnabled),
    globalEnabled: Boolean(obj.globalEnabled),
    sessionOverrides: overrides,
    pendingDraftOverride,
    backend: ["deepseek-harness", "codex-cli", "openai-api"].includes(obj.backend) ? obj.backend : "deepseek-harness",
    dshCliPath: typeof obj.dshCliPath === "string" ? obj.dshCliPath.trim().slice(0, 320) : "",
    codexCliPath: typeof obj.codexCliPath === "string" ? obj.codexCliPath.trim().slice(0, 320) : "",
    apiConnections: sanitizeApiConnections(obj.apiConnections),
    dshAuthMode: sanitizeAuthMode(obj.dshAuthMode, "desktop-models"),
    dshProvider: sanitizeDshProvider(obj.dshProvider, "") === "chatgpt-siwc" ? "" : sanitizeDshProvider(obj.dshProvider, ""),
    dshModel: sanitizeDshProvider(obj.dshProvider, "") === "chatgpt-siwc" ? "" : sanitizeDshIdentifier(obj.dshModel, ""),
    reasoningEffort: sanitizeReasoningEffort(obj.reasoningEffort, ""),
    modelRoutingPolicy: sanitizeRoutingPolicy(obj.modelRoutingPolicy, "orchestrator-free"),
    orchestrationMode: sanitizeOrchestrationMode(obj.orchestrationMode, "balanced"),
    autoSessionReuse: obj.autoSessionReuse !== false,
    dshTransport: ["auto", "acp", "headless"].includes(obj.dshTransport) ? obj.dshTransport : "auto",
    wakeupEnabled: obj.wakeupEnabled !== false,
    customDirective: typeof obj.customDirective === "string" ? obj.customDirective.trim().slice(0, 400) : "",
    allowedModels,
    rolePresets: sanitizeRolePresets(obj.rolePresets),
    permissionMode: sanitizePermissionMode(obj.permissionMode, "read-only"),
    timeoutSec: clamp(obj.timeoutSec, 0, MAX_SUBAGENT_TIMEOUT_SEC, 0),
    maxConcurrent: clamp(obj.maxConcurrent, 1, 16, 2),
    cooldownSec: clamp(obj.cooldownSec, 0, 30, 2),
    activeConversationId: typeof obj.activeConversationId === "string" ? obj.activeConversationId.trim().slice(0, 120) : "",
    activeWorkspacePath: typeof obj.activeWorkspacePath === "string" ? obj.activeWorkspacePath.trim().slice(0, 400) : "",
    conversations,
    updatedAt: Number(obj.updatedAt) || 0
  };
}
const LOCK_SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
function sleepSyncMs(ms) {
  const wait = Math.max(1, Math.min(200, Math.round(Number(ms) || 8)));
  if (LOCK_SLEEP_BUF) {
    try {
      Atomics.wait(LOCK_SLEEP_BUF, 0, 0, wait);
      return;
    } catch {
    }
  }
  const end = Date.now() + wait;
  while (Date.now() < end) {
  }
}
function withStateFileLock(statePath, fn, { timeoutMs = 1500, staleMs = 4500 } = {}) {
  mkdirSync(dirname(statePath), { recursive: true });
  const lockPath = `${statePath}.lock`;
  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 1500);
  let lockFd = -1;
  while (lockFd < 0) {
    try {
      lockFd = openSync(lockPath, "wx", 384);
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") break;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          try {
            unlinkSync(lockPath);
          } catch {
          }
          continue;
        }
      } catch {
      }
      if (Date.now() >= deadline) break;
      sleepSyncMs(8);
    }
  }
  try {
    return fn();
  } finally {
    if (lockFd >= 0) {
      try {
        closeSync(lockFd);
      } catch {
      }
      try {
        unlinkSync(lockPath);
      } catch {
      }
    }
  }
}
function readExtSubagentState(statePath = getExtSubagentStatePath()) {
  try {
    if (!existsSync(statePath)) return sanitizeExtSubagentState(DEFAULT_EXT_SUBAGENT_STATE);
    return sanitizeExtSubagentState(JSON.parse(readFileSync(statePath, "utf8")));
  } catch {
    return sanitizeExtSubagentState(DEFAULT_EXT_SUBAGENT_STATE);
  }
}
function writeExtSubagentState(next, statePath = getExtSubagentStatePath()) {
  const clean = sanitizeExtSubagentState({ ...next, updatedAt: Date.now() });
  writeJsonAtomic(statePath, clean);
  return clean;
}
function mutateExtSubagentState(mutator, statePath = getExtSubagentStatePath()) {
  return withStateFileLock(statePath, () => {
    const cur = readExtSubagentState(statePath);
    const next = typeof mutator === "function" ? mutator(cur) : cur;
    if (!next || next === cur) return cur;
    return writeExtSubagentState(next, statePath);
  });
}
function updateExtSubagentState(patch, statePath = getExtSubagentStatePath()) {
  const p = patch && typeof patch === "object" ? patch : {};
  return mutateExtSubagentState((cur) => ({
    ...cur,
    ...p,
    sessionOverrides: p.sessionOverrides ? { ...p.sessionOverrides } : cur.sessionOverrides,
    conversations: p.conversations ? { ...p.conversations } : cur.conversations,
    allowedModels: Array.isArray(p.allowedModels) ? [...p.allowedModels] : cur.allowedModels,
    rolePresets: Array.isArray(p.rolePresets) ? p.rolePresets : cur.rolePresets
  }), statePath);
}
function getFreshDraftOverride(state, now = Date.now()) {
  const d = state?.pendingDraftOverride;
  if (!d || typeof d !== "object" || typeof d.enabled !== "boolean") return null;
  const ts = Number(d.updatedAt) || 0;
  if (ts > 0 && now - ts > DRAFT_OVERRIDE_TTL_MS) return null;
  return d.enabled;
}
function isExtSubagentEffective(state, conversationId = "", { strictConversation = false } = {}) {
  if (!state || !state.moduleEnabled) return false;
  const cid = String(conversationId || "").trim();
  if (cid && state.sessionOverrides && Object.prototype.hasOwnProperty.call(state.sessionOverrides, cid)) {
    return Boolean(state.sessionOverrides[cid]);
  }
  if (strictConversation && !cid) {
    const draft = getFreshDraftOverride(state);
    if (draft !== null) return draft;
  }
  return Boolean(state.globalEnabled);
}
function getConversationToggleState(state, conversationId = "", { strictConversation = false } = {}) {
  const cid = String(conversationId || "").trim();
  const isDraft = Boolean(strictConversation && !cid);
  const hasOverride = Boolean(cid && state?.sessionOverrides && Object.prototype.hasOwnProperty.call(state.sessionOverrides, cid));
  const draftOverride = isDraft ? getFreshDraftOverride(state) : null;
  const override = isDraft ? draftOverride : hasOverride ? Boolean(state.sessionOverrides[cid]) : null;
  const effective = isExtSubagentEffective(state, cid, { strictConversation });
  return {
    conversationId: cid,
    isDraft,
    moduleEnabled: Boolean(state?.moduleEnabled),
    globalEnabled: Boolean(state?.globalEnabled),
    override,
    effective
  };
}
function setDraftOverride(mode, statePath = getExtSubagentStatePath()) {
  return mutateExtSubagentState((cur) => {
    const next = { ...cur };
    if (mode === "on" || mode === true) {
      next.pendingDraftOverride = { enabled: true, updatedAt: Date.now() };
      if (!cur.moduleEnabled) next.moduleEnabled = true;
    } else if (mode === "off" || mode === false) {
      next.pendingDraftOverride = { enabled: false, updatedAt: Date.now() };
    } else {
      next.pendingDraftOverride = null;
    }
    return next;
  }, statePath);
}
function claimDraftOverrideForConversation(conversationId, statePath = getExtSubagentStatePath()) {
  const cid = String(conversationId || "").trim();
  if (!cid) return readExtSubagentState(statePath);
  return mutateExtSubagentState((cur) => {
    const draft = getFreshDraftOverride(cur);
    if (draft === null) return cur;
    const hasOverride = Boolean(cur.sessionOverrides && Object.prototype.hasOwnProperty.call(cur.sessionOverrides, cid));
    const hasConvHistory = Boolean(cur.conversations && Object.prototype.hasOwnProperty.call(cur.conversations, cid));
    if (hasOverride || hasConvHistory) return cur;
    const overrides = { ...cur.sessionOverrides, [cid]: draft };
    return {
      ...cur,
      sessionOverrides: overrides,
      pendingDraftOverride: null
    };
  }, statePath);
}
function setConversationOverride(conversationId, mode, statePath = getExtSubagentStatePath()) {
  const cid = String(conversationId || "").trim();
  if (!cid) return setDraftOverride(mode, statePath);
  return mutateExtSubagentState((cur) => {
    const overrides = { ...cur.sessionOverrides };
    if (mode === "on" || mode === true) overrides[cid] = true;
    else if (mode === "off" || mode === false) overrides[cid] = false;
    else delete overrides[cid];
    const next = { ...cur, sessionOverrides: overrides, activeConversationId: cid };
    if ((mode === "on" || mode === true) && !cur.moduleEnabled) next.moduleEnabled = true;
    return next;
  }, statePath);
}
function readSavedDshApiKey(configDir = "") {
  const secretPath = getExtSubagentSecretPath(configDir);
  try {
    if (!existsSync(secretPath)) return "";
    return readFileSync(secretPath, "utf8").trim();
  } catch {
    return "";
  }
}
function saveDshApiKey(apiKey, configDir = "") {
  const secretPath = getExtSubagentSecretPath(configDir);
  const cleaned = String(apiKey || "").trim();
  if (!cleaned) {
    try {
      if (existsSync(secretPath)) unlinkSync(secretPath);
    } catch {
    }
    return { ok: true, cleared: true, hasSavedApiKey: false, masked: "" };
  }
  mkdirSync(dirname(secretPath), { recursive: true });
  writeFileSync(secretPath, cleaned + "\n", { encoding: "utf8", mode: 384 });
  if (process.platform !== "win32") {
    try {
      chmodSync(secretPath, 384);
    } catch {
    }
  }
  return {
    ok: true,
    cleared: false,
    hasSavedApiKey: true,
    masked: maskSecret(cleaned)
  };
}
function maskSecret(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "****";
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}
function redactSecrets(text, extraSecrets = []) {
  let out = String(text ?? "");
  if (!out) return "";
  for (const sec of extraSecrets) {
    const clean = String(sec || "").trim();
    if (clean.length >= 6) {
      out = out.split(clean).join("****REDACTED****");
    }
  }
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-****REDACTED****");
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, "$1****REDACTED****");
  return out;
}
function splitCordisPatchEntries(yamlText) {
  const lines = String(yamlText || "").split(/\r?\n/);
  const entries = [];
  let cur = null;
  for (const ln of lines) {
    const m = /^- id:\s*([^\s#]+)/.exec(ln);
    if (m) {
      cur = { id: m[1].trim(), lines: [ln] };
      entries.push(cur);
    } else if (cur) {
      cur.lines.push(ln);
    }
  }
  return entries;
}
function readDesktopProfileDefaults(dshHome = process.env.DSH_HOME || join(homedir(), ".dsh")) {
  const desktopDir = join(dshHome, "profiles", "desktop");
  const patchPath = join(desktopDir, "cordis.patch.yml");
  const pkgPath = join(desktopDir, "package.json");
  const result = { provider: "", model: "", reasoningEffort: "", selectedDefault: "", bundles: [] };
  try {
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      result.bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
    }
  } catch {
  }
  try {
    if (existsSync(patchPath)) {
      for (const entry of splitCordisPatchEntries(readFileSync(patchPath, "utf8"))) {
        if (entry.id === "agent-default-model") {
          const p = entry.lines.find((l) => /^\s*provider:\s*/.test(l));
          const m = entry.lines.find((l) => /^\s*model:\s*/.test(l));
          const e = entry.lines.find((l) => /^\s*reasoningEffort:\s*/.test(l));
          result.provider = String(p || "").replace(/^\s*provider:\s*/, "").replace(/['"]/g, "").trim();
          result.model = String(m || "").replace(/^\s*model:\s*/, "").replace(/['"]/g, "").trim();
          result.reasoningEffort = String(e || "").replace(/^\s*reasoningEffort:\s*/, "").replace(/['"]/g, "").trim();
        } else if (entry.id === "agent-preset-registry") {
          const sel = entry.lines.find((l) => /^\s*selectedDefault:\s*/.test(l));
          result.selectedDefault = String(sel || "").replace(/^\s*selectedDefault:\s*/, "").replace(/['"]/g, "").trim();
        }
      }
    }
  } catch {
  }
  return result;
}
const nativeAsarModelsCache = /* @__PURE__ */ new Map();
function parseDefaultModelsFromText(text) {
  const blockMatch = /const\s+DEFAULT_MODELS\s*=\s*\[([\s\S]*?)\];/.exec(String(text || ""));
  if (!blockMatch) return [];
  const parsed = [];
  const itemRe = /\{([\s\S]*?)\}/g;
  let m;
  while (m = itemRe.exec(blockMatch[1])) {
    const body = m[1];
    const idM = /\bid\s*:\s*["']([^"']+)["']/.exec(body);
    if (!idM) continue;
    const id = sanitizeDshIdentifier(idM[1], "");
    if (!id || parsed.some((x) => x.id === id)) continue;
    const nameM = /\bname\s*:\s*["']([^"']+)["']/.exec(body);
    parsed.push({
      id,
      name: (nameM?.[1] || id).trim(),
      nativeOfficial: true
    });
  }
  return parsed;
}
function readNativeDshOfficialModels(appAsarPath = "") {
  const fp = String(appAsarPath || "").trim();
  if (!fp) return [];
  return withNoAsar(() => {
    if (!rawFs.existsSync(fp)) return [];
    let fd = -1;
    try {
      const st = rawFs.statSync(fp);
      if (st.isDirectory()) {
        const idxPath = join(fp, "dsh", "node_modules", "@deepseek-ai", "dsh-llm-deepseek", "lib", "index.js");
        if (!rawFs.existsSync(idxPath)) return [];
        const idxSt = rawFs.statSync(idxPath);
        const cacheKey2 = `${idxPath}:${idxSt.size}:${Math.trunc(idxSt.mtimeMs)}`;
        if (nativeAsarModelsCache.has(cacheKey2)) return nativeAsarModelsCache.get(cacheKey2);
        const parsed2 = parseDefaultModelsFromText(rawFs.readFileSync(idxPath, "utf8").slice(0, 12e3));
        nativeAsarModelsCache.set(cacheKey2, parsed2);
        return parsed2;
      }
      const cacheKey = `${fp}:${st.size}:${Math.trunc(st.mtimeMs)}`;
      if (nativeAsarModelsCache.has(cacheKey)) return nativeAsarModelsCache.get(cacheKey);
      fd = rawFs.openSync(fp, "r");
      const hdr = Buffer.alloc(16);
      if (rawFs.readSync(fd, hdr, 0, 16, 0) < 16) return [];
      const jsonLen = hdr.readUInt32LE(12);
      if (!jsonLen || jsonLen > 32 * 1024 * 1024) return [];
      const headerBuf = Buffer.alloc(jsonLen);
      if (rawFs.readSync(fd, headerBuf, 0, jsonLen, 16) < jsonLen) return [];
      const baseOffset = 8 + hdr.readUInt32LE(4);
      const tree = JSON.parse(headerBuf.toString("utf8"));
      let node = tree;
      for (const seg of ["dsh", "node_modules", "@deepseek-ai", "dsh-llm-deepseek", "lib", "index.js"]) {
        node = node?.files?.[seg];
      }
      if (!node || !node.size) return [];
      const readLen = Math.min(Number(node.size), 12e3);
      const slice = Buffer.alloc(readLen);
      rawFs.readSync(fd, slice, 0, readLen, baseOffset + Number(node.offset));
      const parsed = parseDefaultModelsFromText(slice.toString("utf8"));
      nativeAsarModelsCache.set(cacheKey, parsed);
      return parsed;
    } catch {
      return [];
    } finally {
      if (fd >= 0) {
        try {
          rawFs.closeSync(fd);
        } catch {
        }
      }
    }
  });
}
function parseDesktopModelCatalog(dshHome = process.env.DSH_HOME || join(homedir(), ".dsh"), { appAsarPath = "" } = {}) {
  const patchPath = join(dshHome, "profiles", "desktop", "cordis.patch.yml");
  const models = [];
  const seen = /* @__PURE__ */ new Set();
  let desktopDefault = { provider: "", model: "" };
  const pushModel = (item) => {
    const key = makeModelKey(item.provider, item.id);
    if (!key || seen.has(key)) return null;
    seen.add(key);
    const stored = { ...item, key };
    models.push(stored);
    return stored;
  };
  if (existsSync(patchPath)) {
    try {
      const txt = readFileSync(patchPath, "utf8");
      const lines = txt.split(/\r?\n/);
      let topId = "";
      let piProvider = "";
      let piDisplay = "";
      let wbRegion = "";
      let curModel = null;
      for (const ln of lines) {
        const topM = /^- id:\s*([^\s#]+)/.exec(ln);
        if (topM) {
          topId = topM[1].trim();
          piProvider = "";
          piDisplay = "";
          wbRegion = "";
          curModel = null;
          continue;
        }
        if (topId === "agent-default-model") {
          const pm = /^\s+provider:\s*["']?([^"'\s#]+)["']?/.exec(ln);
          if (pm) desktopDefault.provider = sanitizeDshProvider(pm[1], "");
          const mm = /^\s+model:\s*["']?([^"'\s#]+)["']?/.exec(ln);
          if (mm) desktopDefault.model = sanitizeDshIdentifier(mm[1], "");
          continue;
        }
        if (topId === "llm-pi-ai") {
          const provM = /^      ([A-Za-z0-9_.-]+):\s*$/.exec(ln);
          if (provM) {
            piProvider = sanitizeDshProvider(provM[1], "");
            piDisplay = piProvider;
            curModel = null;
            continue;
          }
          const dispM = /^        displayName:\s*["']?([^"'\r\n]+?)["']?\s*$/.exec(ln);
          if (dispM && piProvider) {
            piDisplay = dispM[1].trim();
            continue;
          }
          const mId = /^          - id:\s*["']?([^"'\s]+)["']?/.exec(ln);
          if (mId && piProvider) {
            const id = sanitizeDshIdentifier(mId[1], "");
            if (id) {
              curModel = pushModel({
                provider: piProvider,
                providerLabel: `${piDisplay} (\u684C\u9762\u63A5\u5165)`,
                id,
                name: id,
                free: /free/i.test(id),
                creditMultiplier: null,
                source: "llm-pi-ai",
                isPaidOfficial: false
              });
            } else {
              curModel = null;
            }
            continue;
          }
          if (curModel) {
            const mName = /^            name:\s*["']?([^"'\r\n]+?)["']?\s*$/.exec(ln);
            if (mName) curModel.name = mName[1].trim();
          }
          continue;
        }
        if (topId === "dsh-connect-workbuddy") {
          if (/^      global:\s*$/.test(ln)) {
            wbRegion = "workbuddy-global";
            curModel = null;
            continue;
          }
          if (/^      cn:\s*$/.test(ln)) {
            wbRegion = "workbuddy";
            curModel = null;
            continue;
          }
          const mId = /^          - id:\s*["']?([^"'\s]+)["']?/.exec(ln);
          if (mId && wbRegion) {
            const id = sanitizeDshIdentifier(mId[1], "");
            if (id) {
              curModel = pushModel({
                provider: wbRegion,
                providerLabel: wbRegion === "workbuddy" ? "WorkBuddy (\u56FD\u5185)" : "WorkBuddy (\u56FD\u9645)",
                id,
                name: id,
                free: /free/i.test(id),
                creditMultiplier: null,
                source: "dsh-connect-workbuddy",
                isPaidOfficial: false
              });
            } else {
              curModel = null;
            }
            continue;
          }
          if (curModel) {
            const mName = /^            name:\s*["']?([^"'\r\n]+?)["']?\s*$/.exec(ln);
            if (mName) curModel.name = mName[1].trim();
            const cm = /^            creditMultiplier:\s*([0-9.]+)/.exec(ln);
            if (cm) {
              const num = Number(cm[1]);
              if (Number.isFinite(num)) {
                curModel.creditMultiplier = num;
                curModel.free = num === 0;
              }
            }
          }
        }
      }
    } catch {
    }
  }
  const nativeOfficial = readNativeDshOfficialModels(appAsarPath);
  const officialSpecs = [];
  const pushOfficialSpec = (spec) => {
    const id = sanitizeDshIdentifier(spec?.id, "");
    if (!id || officialSpecs.some((x) => x.id === id)) return;
    officialSpecs.push({
      id,
      name: String(spec?.name || id).trim(),
      legacy: Boolean(spec?.legacy)
    });
  };
  for (const nm of nativeOfficial) pushOfficialSpec(nm);
  for (const pm of DSH_MODEL_PRESETS) pushOfficialSpec(pm);
  for (const spec of officialSpecs) {
    const tagSuffix = spec.legacy ? "\u65E7\u522B\u540D" : "\u5B98\u65B9";
    pushModel({
      provider: "deepseek-account",
      providerLabel: "DeepSeek \u5B98\u65B9\u8D26\u53F7 (\u6309\u91CF/\u8D26\u53F7\u989D\u5EA6)",
      id: spec.id,
      name: `${spec.name} (${tagSuffix})`,
      free: false,
      creditMultiplier: null,
      source: "official",
      isPaidOfficial: true,
      isLegacyOfficial: spec.legacy
    });
  }
  for (const spec of officialSpecs) {
    const tagSuffix = spec.legacy ? "API Key \u65E7\u522B\u540D" : "API Key";
    pushModel({
      provider: "deepseek-official",
      providerLabel: "DeepSeek API Key (\u4ED8\u8D39\u6309\u91CF)",
      id: spec.id,
      name: `${spec.name} (${tagSuffix})`,
      free: false,
      creditMultiplier: null,
      source: "official",
      isPaidOfficial: true,
      isLegacyOfficial: spec.legacy
    });
  }
  const rankModel = (m) => {
    if (m.free && !m.isPaidOfficial) return m.provider === "workbuddy-global" ? 0 : 1;
    if (!m.isPaidOfficial && m.source === "llm-pi-ai") return 2;
    if (!m.isPaidOfficial && m.creditMultiplier !== null && m.creditMultiplier <= 0.15) return 3;
    if (!m.isPaidOfficial) return 4;
    if (!m.isLegacyOfficial) return m.id === "deepseek-flash" ? 8 : 9;
    return 10;
  };
  models.sort((a, b) => {
    const d = rankModel(a) - rankModel(b);
    if (d !== 0) return d;
    if (a.creditMultiplier !== null && b.creditMultiplier !== null && a.creditMultiplier !== b.creditMultiplier) {
      return a.creditMultiplier - b.creditMultiplier;
    }
    return a.name.localeCompare(b.name);
  });
  const providerMap = /* @__PURE__ */ new Map();
  for (const m of models) {
    if (!providerMap.has(m.provider)) {
      providerMap.set(m.provider, {
        id: m.provider,
        label: m.providerLabel,
        source: m.source,
        isPaidOfficial: m.isPaidOfficial,
        totalCount: 0,
        freeCount: 0
      });
    }
    const p = providerMap.get(m.provider);
    p.totalCount++;
    if (m.free) p.freeCount++;
  }
  return {
    patchPath,
    hasDesktopPatch: existsSync(patchPath),
    desktopDefault,
    providers: [...providerMap.values()],
    models,
    freeModels: models.filter((m) => m.free && !m.isPaidOfficial)
  };
}
function buildUnifiedModelCatalog(dshCatalog, state = {}, { codexDetected = null } = {}) {
  const base = dshCatalog && typeof dshCatalog === "object" ? dshCatalog : { patchPath: "", hasDesktopPatch: false, desktopDefault: { provider: "", model: "" }, providers: [], models: [], freeModels: [] };
  const models = [];
  const seen = /* @__PURE__ */ new Set();
  const push = (item) => {
    const key = makeModelKey(item.provider, item.id);
    if (!key || seen.has(key)) return;
    seen.add(key);
    models.push({ ...item, key });
  };
  for (const m of base.models || []) {
    push({ ...m, backend: m.backend || "deepseek-harness" });
  }
  const includeCodex = Boolean(
    codexDetected?.installed || state.backend === "codex-cli" || state.dshProvider === "codex-cli"
  );
  if (includeCodex) {
    const codexList = [];
    const defaultItem = CODEX_DEFAULT_MODELS.find((x) => x.id === "default");
    if (defaultItem) codexList.push(defaultItem);
    if (codexDetected?.configuredModel && !codexList.some((x) => x.id === codexDetected.configuredModel)) {
      codexList.push({ id: codexDetected.configuredModel, name: `${codexDetected.configuredModel} (Codex \u5F53\u524D\u9ED8\u8BA4)` });
    }
    if (Array.isArray(codexDetected?.cachedModels)) {
      for (const cm of codexDetected.cachedModels) {
        if (!codexList.some((x) => x.id === cm.id)) codexList.push(cm);
      }
    }
    for (const cm of CODEX_DEFAULT_MODELS) {
      if (!codexList.some((x) => x.id === cm.id)) codexList.push(cm);
    }
    for (const cm of codexList) {
      push({
        provider: "codex-cli",
        providerLabel: "\u{1F9EC} OpenAI Codex CLI (\u5B98\u65B9\u672C\u5730\u5BA2\u6237\u7AEF)",
        id: cm.id,
        name: cm.name,
        free: false,
        creditMultiplier: null,
        source: "codex-cli",
        backend: "codex-cli",
        isPaidOfficial: false,
        ...cm.defaultReasoningLevel ? { defaultReasoningLevel: cm.defaultReasoningLevel } : {},
        ...Array.isArray(cm.supportedReasoningLevels) && cm.supportedReasoningLevels.length ? { supportedReasoningLevels: cm.supportedReasoningLevels } : {}
      });
    }
  }
  for (const conn of state.apiConnections || []) {
    if (conn.enabled === false) continue;
    const provId = `api-${conn.id}`;
    let isLocal = false;
    try {
      isLocal = isLocalOrPrivateHost(new URL(conn.baseUrl).hostname);
    } catch {
    }
    const connModels = Array.isArray(conn.models) && conn.models.length > 0 ? conn.models : [];
    for (const cm of connModels) {
      push({
        provider: provId,
        providerLabel: `\u{1F50C} ${conn.name}${isLocal ? " (\u672C\u5730\u514D\u8D39)" : " (OpenAI API)"}`,
        id: cm.id,
        name: cm.name || cm.id,
        free: isLocal,
        creditMultiplier: isLocal ? 0 : null,
        source: "openai-api",
        backend: "openai-api",
        isPaidOfficial: false,
        contextTokens: cm.contextTokens || 0
      });
    }
  }
  const providerMap = /* @__PURE__ */ new Map();
  for (const m of models) {
    if (!providerMap.has(m.provider)) {
      providerMap.set(m.provider, {
        id: m.provider,
        label: m.providerLabel,
        source: m.source,
        backend: m.backend || "deepseek-harness",
        isPaidOfficial: Boolean(m.isPaidOfficial),
        totalCount: 0,
        freeCount: 0
      });
    }
    const p = providerMap.get(m.provider);
    p.totalCount++;
    if (m.free) p.freeCount++;
  }
  return {
    ...base,
    providers: [...providerMap.values()],
    models,
    freeModels: models.filter((m) => m.free && !m.isPaidOfficial)
  };
}
function pickDefaultModelTarget(state, catalog) {
  const list = Array.isArray(catalog?.models) ? catalog.models : [];
  if (state?.dshProvider && state?.dshModel) {
    const exact = list.find((m) => m.provider === state.dshProvider && m.id === state.dshModel);
    if (exact) return { provider: exact.provider, model: exact.id, meta: exact };
    return { provider: state.dshProvider, model: state.dshModel, meta: null };
  }
  if (state?.backend === "codex-cli") {
    const found = list.find((m) => m.provider === "codex-cli");
    return found ? { provider: found.provider, model: found.id, meta: found } : { provider: "codex-cli", model: "default", meta: null };
  }
  if (state?.backend === "openai-api") {
    const found = list.find((m) => m.backend === "openai-api" || String(m.provider || "").startsWith("api-"));
    return found ? { provider: found.provider, model: found.id, meta: found } : { provider: "openai-api", model: "", meta: null };
  }
  if (state?.dshAuthMode === "deepseek-official") {
    return { provider: "deepseek-official", model: sanitizeDshModel(state.dshModel, "deepseek-flash"), meta: null };
  }
  if (state?.dshAuthMode === "deepseek-account") {
    return { provider: "deepseek-account", model: sanitizeDshModel(state.dshModel, "deepseek-flash"), meta: null };
  }
  const freeModels = Array.isArray(catalog?.freeModels) ? catalog.freeModels : list.filter((m) => m.free && !m.isPaidOfficial);
  const preferredFree = freeModels.find((m) => m.provider === "workbuddy-global" && /deepseek/i.test(m.id)) || freeModels.find((m) => m.provider === "workbuddy-global") || freeModels[0];
  if (preferredFree) {
    return { provider: preferredFree.provider, model: preferredFree.id, meta: preferredFree };
  }
  if (catalog?.desktopDefault?.provider && catalog?.desktopDefault?.model) {
    const found = list.find((m) => m.provider === catalog.desktopDefault.provider && m.id === catalog.desktopDefault.model);
    return { provider: catalog.desktopDefault.provider, model: catalog.desktopDefault.model, meta: found || null };
  }
  return { provider: "deepseek-account", model: "deepseek-flash", meta: null };
}
function getEffectiveAllowedModelKeys(state, catalog) {
  const list = Array.isArray(catalog?.models) ? catalog.models : [];
  const def = pickDefaultModelTarget(state, catalog);
  const defKey = makeModelKey(def.provider, def.model);
  const policy = sanitizeRoutingPolicy(state?.modelRoutingPolicy, "orchestrator-free");
  if (policy === "user-locked") {
    const roleKeys2 = (state?.rolePresets || []).map((r) => r.modelKey).filter(Boolean);
    return [...new Set([defKey, ...roleKeys2].filter(Boolean))];
  }
  if (policy === "orchestrator-any") {
    return list.map((m) => m.key);
  }
  const freeKeys = list.filter((m) => m.free && !m.isPaidOfficial).map((m) => m.key);
  const explicit = Array.isArray(state?.allowedModels) ? state.allowedModels : [];
  const roleKeys = (state?.rolePresets || []).map((r) => r.modelKey).filter(Boolean);
  return [...new Set([defKey, ...explicit, ...roleKeys, ...freeKeys].filter(Boolean))];
}
function resolveEffectiveModelTarget({
  state,
  catalog,
  requestedProvider = "",
  requestedModel = "",
  requestedModelKey = "",
  roleId = "",
  fromPanel = false
} = {}) {
  const def = pickDefaultModelTarget(state, catalog);
  const list = Array.isArray(catalog?.models) ? catalog.models : [];
  const findMeta = (p, m) => list.find((x) => x.provider === p && x.id === m) || null;
  let reqProv = sanitizeDshProvider(requestedProvider, "");
  let reqMod = sanitizeDshIdentifier(requestedModel, "");
  if (requestedModelKey) {
    const sp = splitModelKey(requestedModelKey);
    if (sp.provider) reqProv = sp.provider;
    if (sp.model) reqMod = sp.model;
  }
  if (!reqProv && reqMod) {
    const matched = list.find((x) => x.id === reqMod && !x.isPaidOfficial) || list.find((x) => x.id === reqMod);
    if (matched) reqProv = matched.provider;
  }
  const matchedRole = roleId ? (state?.rolePresets || []).find((r) => r.id === roleId || r.name === roleId) : null;
  if (!reqProv && !reqMod && matchedRole?.modelKey) {
    const sp = splitModelKey(matchedRole.modelKey);
    if (sp.provider && sp.model) {
      return {
        provider: sp.provider,
        model: sp.model,
        meta: findMeta(sp.provider, sp.model),
        enforcedFallback: false,
        note: `\u4F7F\u7528\u89D2\u8272\u300C${matchedRole.name}\u300D\u6307\u5B9A\u6A21\u578B`
      };
    }
  }
  if (fromPanel) {
    const p = reqProv || def.provider;
    const m = reqMod || def.model;
    return { provider: p, model: m, meta: findMeta(p, m), enforcedFallback: false, note: "" };
  }
  const policy = sanitizeRoutingPolicy(state?.modelRoutingPolicy, "orchestrator-free");
  if (policy === "user-locked" || !reqProv && !reqMod) {
    const fallbackNote = (reqProv || reqMod) && (reqProv !== def.provider || reqMod !== def.model) ? `\u7B56\u7565\u5DF2\u9501\u5B9A\u7528\u6237\u6A21\u578B\uFF0C\u5DF2\u5F3A\u5236\u4F7F\u7528 ${def.provider}::${def.model}` : "";
    return { provider: def.provider, model: def.model, meta: def.meta || findMeta(def.provider, def.model), enforcedFallback: Boolean(fallbackNote), note: fallbackNote };
  }
  const reqKey = makeModelKey(reqProv || def.provider, reqMod || def.model);
  if (policy === "orchestrator-any") {
    const p = reqProv || def.provider;
    const m = reqMod || def.model;
    return { provider: p, model: m, meta: findMeta(p, m), enforcedFallback: false, note: "" };
  }
  const allowed = new Set(getEffectiveAllowedModelKeys(state, catalog));
  if (allowed.has(reqKey)) {
    const p = reqProv || def.provider;
    const m = reqMod || def.model;
    return { provider: p, model: m, meta: findMeta(p, m), enforcedFallback: false, note: "" };
  }
  return {
    provider: def.provider,
    model: def.model,
    meta: def.meta || findMeta(def.provider, def.model),
    enforcedFallback: true,
    note: `\u8BF7\u6C42\u7684\u6A21\u578B ${reqKey} \u4E0D\u5728\u514D\u8D39/\u767D\u540D\u5355\u4E2D\uFF0C\u5DF2\u5B89\u5168\u56DE\u9000\u81F3 ${def.provider}::${def.model}`
  };
}
function resolveDesktopBundleFromPath(candidatePath) {
  if (!candidatePath) return null;
  let cur = resolve(String(candidatePath).trim().replace(/^["']|["']$/g, ""));
  if (!existsSync(cur)) return null;
  for (let i = 0; i < 6; i++) {
    const isWin = process.platform === "win32";
    const isMac = process.platform === "darwin";
    const resourcesDir = isMac && cur.endsWith(".app") ? join(cur, "Contents", "Resources") : join(cur, "resources");
    const exePath = isWin ? join(cur, "DeepSeek Harness.exe") : isMac ? join(cur, "Contents", "MacOS", "DeepSeek Harness") : [join(cur, "deepseek-harness"), join(cur, "DeepSeek Harness")].find((p) => existsSync(p)) || "";
    const dshCmdPath = isWin ? join(resourcesDir, "runtime", "cli", "bin", "dsh.cmd") : join(resourcesDir, "runtime", "cli", "bin", "dsh");
    const cliRel = ["dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"];
    const appAsarPath = join(resourcesDir, "app.asar");
    const appUnpackedPath = join(resourcesDir, "app.asar.unpacked");
    const appDirPath = join(resourcesDir, "app");
    let resolvedAppRoot = "";
    if (withNoAsar(() => rawFs.existsSync(appAsarPath))) {
      resolvedAppRoot = appAsarPath;
    } else if (existsSync(join(appUnpackedPath, ...cliRel))) {
      resolvedAppRoot = appUnpackedPath;
    } else if (existsSync(join(appDirPath, ...cliRel))) {
      resolvedAppRoot = appDirPath;
    }
    const cliJsPath = resolvedAppRoot ? join(resolvedAppRoot, ...cliRel) : "";
    if (exePath && existsSync(exePath) && resolvedAppRoot && cliJsPath && existsSync(dshCmdPath)) {
      let version = "";
      try {
        const verFile = join(cur, "version");
        if (existsSync(verFile)) version = readFileSync(verFile, "utf8").trim().slice(0, 32);
      } catch {
      }
      return {
        mode: "electron-direct",
        installDir: cur,
        exePath,
        appAsarPath: resolvedAppRoot,
        cliJsPath,
        dshCmdPath,
        displayPath: dshCmdPath,
        desktopVersion: version
      };
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}
function probeWindowsDeepSeekPaths() {
  if (process.platform !== "win32") return [];
  const found = [];
  const push = (p) => {
    const clean = String(p || "").trim();
    if (clean && !found.includes(clean)) found.push(clean);
  };
  try {
    const r = spawnSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference='SilentlyContinue'; Get-Process | Where-Object { $_.ProcessName -match 'DeepSeek|dsh' -and $_.Path } | Select-Object -ExpandProperty Path -Unique; $ws = New-Object -ComObject WScript.Shell; foreach ($lnk in @("$env:USERPROFILE\\Desktop\\DeepSeek Harness.lnk", "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\DeepSeek Harness.lnk", "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\DeepSeek Harness\\DeepSeek Harness.lnk")) {   if (Test-Path $lnk) { try { $t = $ws.CreateShortcut($lnk).TargetPath; if ($t) { Write-Output $t } } catch {} } }`
    ], { encoding: "utf8", timeout: 3500, windowsHide: true });
    if (r.stdout) {
      for (const line of r.stdout.split(/\r?\n/)) push(line);
    }
  } catch {
  }
  const localApp = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const progFiles = process.env.ProgramFiles || "C:\\Program Files";
  push(join(localApp, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"));
  push(join(localApp, "Programs", "@deepseek-ai", "dsh-desktop", "resources", "runtime", "cli", "bin", "dsh.cmd"));
  push(join(progFiles, "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"));
  for (const drive of ["C:", "D:", "E:", "F:"]) {
    push(`${drive}\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd`);
    push(`${drive}\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd`);
    push(`${drive}\\Program Files\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd`);
  }
  return found;
}
function probePosixDeepSeekPaths() {
  const found = [];
  const push = (p) => {
    if (p && !found.includes(p)) found.push(p);
  };
  const home = homedir();
  if (process.platform === "darwin") {
    push("/Applications/DeepSeek Harness.app");
    push(join(home, "Applications", "DeepSeek Harness.app"));
    push("/usr/local/bin/dsh");
    push("/opt/homebrew/bin/dsh");
  } else {
    push("/opt/DeepSeek Harness");
    push("/opt/dsh");
    push(join(home, ".local", "bin", "dsh"));
    push("/usr/local/bin/dsh");
    push("/usr/bin/dsh");
  }
  return found;
}
function detectDeepSeekHarness({ customPath = "", configDir = "", home = homedir() } = {}) {
  const dshHome = process.env.DSH_HOME || join(home, ".dsh");
  const dshHomeExists = existsSync(dshHome);
  const credentialsFile = join(dshHome, ".credentials.yaml");
  const hasCredentialsFile = existsSync(credentialsFile);
  const hasDesktopProfile = existsSync(join(dshHome, "profiles", "desktop"));
  const hasEnvApiKey = Boolean(String(process.env.DEEPSEEK_API_KEY || "").trim());
  const savedKey = readSavedDshApiKey(configDir);
  const hasSavedApiKey = Boolean(savedKey);
  let hasDshStoredApiKey = false;
  if (hasCredentialsFile) {
    try {
      const text = readFileSync(credentialsFile, "utf8");
      hasDshStoredApiKey = /^\s+DEEPSEEK_API_KEY\s*:/m.test(text);
    } catch {
    }
  }
  const candidates = [];
  const pushCand = (p, source2) => {
    const clean = String(p || "").trim();
    if (clean && !candidates.some((c) => c.path === clean)) {
      candidates.push({ path: clean, source: source2 });
    }
  };
  if (customPath) pushCand(customPath, "custom");
  for (const name of process.platform === "win32" ? ["dsh.cmd", "dsh.exe", "dsh"] : ["dsh"]) {
    const inPath = findInPath(name);
    if (inPath) pushCand(inPath, "path");
  }
  if (process.platform === "win32") {
    for (const p of probeWindowsDeepSeekPaths()) pushCand(p, "desktop-auto");
  } else {
    for (const p of probePosixDeepSeekPaths()) pushCand(p, "desktop-auto");
  }
  let resolved = null;
  let source = "none";
  for (const cand of candidates) {
    if (!existsSync(cand.path)) continue;
    const bundle = resolveDesktopBundleFromPath(cand.path);
    if (bundle) {
      resolved = bundle;
      source = cand.source;
      break;
    }
    resolved = {
      mode: "cli-binary",
      binPath: resolve(cand.path),
      displayPath: resolve(cand.path),
      installDir: dirname(resolve(cand.path)),
      exePath: "",
      cliJsPath: "",
      dshCmdPath: resolve(cand.path),
      desktopVersion: ""
    };
    source = cand.source;
    break;
  }
  const catalog = parseDesktopModelCatalog(dshHome, { appAsarPath: resolved?.appAsarPath || "" });
  const hasDesktopModels = catalog.models.some((m) => !m.isPaidOfficial);
  const hasAccountHint = Boolean(hasCredentialsFile && (hasDesktopProfile || resolved?.mode === "electron-direct"));
  return {
    installed: Boolean(resolved),
    source,
    mode: resolved?.mode || "missing",
    displayPath: resolved?.displayPath || "",
    installDir: resolved?.installDir || "",
    exePath: resolved?.exePath || "",
    appAsarPath: resolved?.appAsarPath || "",
    cliJsPath: resolved?.cliJsPath || "",
    binPath: resolved?.binPath || resolved?.dshCmdPath || "",
    desktopVersion: resolved?.desktopVersion || "",
    dshHome,
    dshHomeExists,
    hasCredentialsFile,
    hasDesktopProfile,
    hasDesktopModels,
    desktopModelCount: catalog.models.filter((m) => !m.isPaidOfficial).length,
    desktopFreeModelCount: catalog.freeModels.length,
    hasAccountHint,
    hasEnvApiKey,
    hasSavedApiKey,
    savedApiKeyMasked: hasSavedApiKey ? maskSecret(savedKey) : "",
    hasDshStoredApiKey,
    recommendedAuthMode: hasDesktopModels ? "desktop-models" : hasAccountHint ? "deepseek-account" : "deepseek-official",
    authReadyHint: Boolean(hasDesktopModels || hasAccountHint || hasSavedApiKey || hasEnvApiKey || hasDshStoredApiKey)
  };
}
function buildDshOverlayYaml({
  configDir = getConfigDir(),
  provider = "",
  authMode = "desktop-models",
  model = "deepseek-flash",
  hasAccountHint = true,
  dshHome = process.env.DSH_HOME || join(homedir(), ".dsh"),
  platform = process.platform,
  defaults = null
} = {}) {
  const safeModel = sanitizeDshIdentifier(model, "deepseek-flash");
  const effProvider = sanitizeDshProvider(provider, "") || (authMode === "deepseek-official" ? "deepseek-official" : hasAccountHint ? "deepseek-account" : "deepseek-official");
  const lines = [
    "- id: authorization",
    "  disabled: false",
    "- id: credentials",
    "  disabled: false"
  ];
  const desktopPatchPath = join(dshHome, "profiles", "desktop", "cordis.patch.yml");
  const desktopEntries = existsSync(desktopPatchPath) ? splitCordisPatchEntries(readFileSync(desktopPatchPath, "utf8")) : [];
  if (effProvider === "deepseek-account") {
    const deskPlat = platform === "win32" ? "win32" : platform === "darwin" ? "darwin" : "null";
    lines.push(
      "- id: deepseek-account",
      "  disabled: false",
      "  config:",
      `    desktopPlatform: ${deskPlat}`
    );
  } else if (effProvider === "workbuddy" || effProvider === "workbuddy-global") {
    const wbEntry = desktopEntries.find((e) => e.id === "dsh-connect-workbuddy");
    const wbIndexPath = join(dshHome, "profiles", "desktop", "node_modules", "dsh-connect-workbuddy", "lib", "index.js");
    if (wbEntry && existsSync(wbIndexPath)) {
      const wbUrl = pathToFileURL(wbIndexPath).href;
      const wbLines = wbEntry.lines.map(
        (ln) => /^  name:\s*["']?dsh-connect-workbuddy["']?\s*$/.test(ln) ? `  name: "${wbUrl}"` : ln
      );
      lines.push("- insert:");
      for (const ln of wbLines) lines.push("    " + ln);
    }
  } else if (effProvider !== "deepseek-official") {
    const piEntry = desktopEntries.find((e) => e.id === "llm-pi-ai");
    if (piEntry && piEntry.lines.some((ln) => new RegExp(`^      ${effProvider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*$`).test(ln))) {
      lines.push(...piEntry.lines);
    }
    if (effProvider === "qoder" || effProvider === "dsh-connect-qoder") {
      const qEntry = desktopEntries.find((e) => e.id === "dsh-connect-qoder");
      const qIndexPath = join(dshHome, "profiles", "desktop", "node_modules", "@dmh2002", "dsh-connect-qoder", "lib", "index.js");
      if (qEntry && existsSync(qIndexPath)) {
        const qUrl = pathToFileURL(qIndexPath).href;
        const qLines = qEntry.lines.map(
          (ln) => /^  name:\s*["']?@dmh2002\/dsh-connect-qoder["']?\s*$/.test(ln) ? `  name: "${qUrl}"` : ln
        );
        lines.push("- insert:");
        for (const ln of qLines) lines.push("    " + ln);
      }
    }
  }
  lines.push(
    "- id: agent-default-model",
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    "  config:",
    `    provider: ${effProvider}`,
    `    model: ${safeModel}`
  );
  const defaultEffort = defaults?.reasoningEffort || "";
  if (defaultEffort && /^[a-z]+$/i.test(defaultEffort)) lines.push(`    reasoningEffort: ${defaultEffort}`);
  const selectedPreset = String(defaults?.selectedDefault || "").trim();
  if (selectedPreset && /^[a-zA-Z0-9._-]+$/.test(selectedPreset)) {
    lines.push("- id: agent-preset-registry");
    lines.push('  name: "@deepseek-ai/dsh-agent-preset-registry"');
    lines.push("  config:");
    lines.push(`    selectedDefault: ${selectedPreset}`);
  }
  const presetBundle = (defaults?.bundles || []).find((b) => /compact-batching|ptc/i.test(b));
  if (presetBundle) {
    const entryCandidates = [
      join(dshHome, "profiles", "desktop", "node_modules", presetBundle, "index.js"),
      join(dshHome, "profiles", "desktop", "node_modules", presetBundle, "lib", "index.js")
    ];
    const entry = entryCandidates.find((p) => existsSync(p));
    if (entry) {
      lines.push("- insert:");
      lines.push(`    - id: ${JSON.stringify(presetBundle)}`);
      lines.push(`      name: ${JSON.stringify(pathToFileURL(entry).href)}`);
      const cbEntry = desktopEntries.find((e) => e.id === "compact-batching");
      const readBoolFlag = (key, fallback) => {
        const hit = (cbEntry?.lines || []).find((ln) => new RegExp(`^\\s+${key}:\\s*(true|false)\\b`).test(ln));
        if (!hit) return fallback;
        return /:\s*true\b/.test(hit);
      };
      lines.push("      config:");
      lines.push(`        teach: ${readBoolFlag("teach", true)}`);
      lines.push(`        correct: ${readBoolFlag("correct", true)}`);
      lines.push(`        crossRound: ${readBoolFlag("crossRound", true)}`);
    }
  }
  lines.push("- id: ptc-runtime");
  lines.push("  config:");
  lines.push("    timeoutMs: 2147483647");
  lines.push("    maxTimeoutMs: 2147483647");
  lines.push("- id: tool-registry-native");
  lines.push("  disabled: true");
  lines.push("- id: tool-registry-ptc");
  lines.push("  disabled: false");
  if (selectedPreset && /^[a-zA-Z0-9._-]+$/.test(selectedPreset)) {
    const bridgeSrcPath = join(dirname(fileURLToPath(import.meta.url)), "dsh_preset_bridge.mjs");
    const bridgeDir = getExtSubagentDir(configDir);
    mkdirSync(bridgeDir, { recursive: true });
    try {
      const bridgeSrc = readFileSync(bridgeSrcPath, "utf8").replace("__DSH_PRESET_ID__", JSON.stringify(selectedPreset));
      const bridgePath = join(bridgeDir, "dsh-preset-bridge.mjs");
      writeFileSync(bridgePath, bridgeSrc, "utf8");
      lines.push("- insert:");
      lines.push("    - id: agy-dsh-preset-bridge");
      lines.push(`      name: ${JSON.stringify(pathToFileURL(bridgePath).href)}`);
    } catch {
    }
  }
  return lines.join("\n") + "\n";
}
function ensureDshOverlayFile(configDir, opts) {
  const dir = getExtSubagentDir(configDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, "dsh-headless-overlay.yml");
  const content = buildDshOverlayYaml(opts);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}
function buildProviderProxyEnv(provider, baseEnv = process.env, fallbackProxyUrl = "") {
  const env = { ...baseEnv };
  const existingNoProxy = String(env.NO_PROXY || env.no_proxy || "").trim();
  const parts = existingNoProxy ? existingNoProxy.split(",").map((s) => s.trim()).filter(Boolean) : [];
  for (const host of ["127.0.0.1", "localhost", "::1"]) {
    if (!parts.includes(host)) parts.unshift(host);
  }
  const mergedNoProxy = parts.join(",");
  env.NO_PROXY = mergedNoProxy;
  env.no_proxy = mergedNoProxy;
  if (provider === "workbuddy") {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.ALL_PROXY;
    delete env.all_proxy;
    delete env.NODE_USE_ENV_PROXY;
  } else if (provider === "codex-cli" && fallbackProxyUrl && !env.HTTPS_PROXY && !env.https_proxy && !env.HTTP_PROXY && !env.http_proxy) {
    env.HTTP_PROXY = fallbackProxyUrl;
    env.HTTPS_PROXY = fallbackProxyUrl;
    env.http_proxy = fallbackProxyUrl;
    env.https_proxy = fallbackProxyUrl;
  }
  return env;
}
function buildDshSpawnSpec({ detected, overlayPath, permissionMode = "read-only", sessionId = "", extraDirs = [], envOverrides = {}, provider = "" }) {
  if (!detected || !detected.installed) {
    throw new Error("\u672A\u68C0\u6D4B\u5230 DeepSeek Harness CLI\uFF08dsh\uFF09\uFF0C\u8BF7\u5148\u5B89\u88C5 DeepSeek Harness \u6216\u5728\u63A7\u5236\u9762\u677F\u4E2D\u6307\u5B9A\u8DEF\u5F84");
  }
  const safePerm = sanitizePermissionMode(permissionMode, "read-only");
  const dshArgs = ["--profile", "headless"];
  if (overlayPath) dshArgs.push("--patch", overlayPath);
  dshArgs.push("--json", "--permission-mode", safePerm, "--approval-policy", "never");
  if (sessionId && /^[a-zA-Z0-9._-]{4,120}$/.test(String(sessionId).trim())) {
    dshArgs.push("--session-id", String(sessionId).trim());
  }
  if (Array.isArray(extraDirs)) {
    for (const d of extraDirs.slice(0, 6)) {
      if (typeof d === "string" && d.trim()) dshArgs.push("--add-dir", d.trim());
    }
  }
  dshArgs.push("-");
  const env = { ...buildProviderProxyEnv(provider, process.env), ...envOverrides };
  if (detected.mode === "electron-direct" && detected.exePath && detected.cliJsPath) {
    env.ELECTRON_RUN_AS_NODE = "1";
    return {
      command: detected.exePath,
      args: ["--expose-internals", detected.cliJsPath, ...dshArgs],
      env,
      shell: false,
      windowsHide: true
    };
  }
  const bin = detected.binPath || detected.displayPath;
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  if (isWinCmd) {
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", bin, ...dshArgs],
      env,
      shell: false,
      windowsHide: true
    };
  }
  return {
    command: bin,
    args: dshArgs,
    env,
    shell: false,
    windowsHide: true
  };
}
function parseDshJsonLine(line) {
  const s = String(line || "").trim();
  if (!s || s[0] !== "{") return null;
  try {
    const obj = JSON.parse(s);
    if (!obj || typeof obj !== "object" || typeof obj.type !== "string") return null;
    return obj;
  } catch {
    return null;
  }
}
function isRiskOrRateLimitError(errText) {
  const s = String(errText || "");
  return /(429|401|403|rate.?limit|too many requests|unauthorized|authorization required|forbidden|quota.?exceeded|insufficient_quota|usage_limit|invalid_grant|risk|banned|suspended|风控|限流|额度已达上限)/i.test(s);
}
function killProcessTree(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(num), "/T", "/F"], { windowsHide: true, timeout: 4e3 });
      return true;
    }
    try {
      process.kill(-num, "SIGTERM");
    } catch {
      process.kill(num, "SIGTERM");
    }
    setTimeout(() => {
      try {
        process.kill(-num, "SIGKILL");
      } catch {
        try {
          process.kill(num, "SIGKILL");
        } catch {
        }
      }
    }, 1200).unref?.();
    return true;
  } catch {
    return false;
  }
}
function captureGitDirtyFiles(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const r = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", timeout: 2500, windowsHide: true });
    if (r.status !== 0 || typeof r.stdout !== "string") return null;
    const files = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const p = line.slice(3).trim();
      if (p) files.push(p);
    }
    return new Set(files);
  } catch {
    return null;
  }
}
function readBridgeConnection(configDir = "") {
  const p = getExtSubagentBridgePath(configDir);
  try {
    if (!existsSync(p)) return null;
    const data = JSON.parse(readFileSync(p, "utf8"));
    if (!data || !Number.isInteger(Number(data.port)) || !data.token) return null;
    return { port: Number(data.port), token: String(data.token), pid: Number(data.pid) || 0 };
  } catch {
    return null;
  }
}
function bridgeHttpRequest({ port, token, method = "POST", path = "/bridge/health", body = null, timeoutMs = 15e3 }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = body === null || method === "GET" ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = { "x-bridge-token": String(token || "") };
    if (payload) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(payload.length);
    }
    const req = http.request({
      hostname: "127.0.0.1",
      port: Number(port),
      path,
      method,
      headers,
      agent: false,
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch {
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolvePromise(parsed ?? { ok: true, raw });
        } else {
          rejectPromise(new Error(parsed?.error || `Bridge HTTP ${res.statusCode}`));
        }
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error("Bridge request timeout"));
    });
    req.on("error", rejectPromise);
    if (payload) req.write(payload);
    req.end();
  });
}
function createExtSubagentManager({
  configDir = getExtSubagentDir(),
  getSettings = null,
  getProxyUrl = null,
  getMainAgentInfo = null,
  onChanged = null,
  httpRequestImpl = null,
  requestJsonImpl = null,
  wakeImpl = null
} = {}) {
  const statePath = getExtSubagentStatePath(configDir);
  const bridgePath = getExtSubagentBridgePath(configDir);
  const historyPath = getExtSubagentHistoryPath(configDir);
  const jobs = /* @__PURE__ */ new Map();
  const runningProcs = /* @__PURE__ */ new Map();
  const activeRunIds = /* @__PURE__ */ new Set();
  const activeSessionIds = /* @__PURE__ */ new Set();
  const jobWaiters = /* @__PURE__ */ new Map();
  const circuitBreakers = /* @__PURE__ */ new Map();
  const httpSessionStore = createHttpSessionStore();
  let nextDispatchReadyAt = 0;
  let cachedDetect = null;
  let cachedDetectAt = 0;
  let cachedCodexDetect = null;
  let cachedCodexDetectAt = 0;
  let cachedCatalog = null;
  let cachedCatalogAt = 0;
  let lastPingResult = null;
  let bridgeServer = null;
  let bridgeInfo = null;
  let notifyTimer = null;
  const getProxyUrlSafe = () => {
    try {
      return typeof getProxyUrl === "function" ? String(getProxyUrl() || "").trim() : "";
    } catch {
      return "";
    }
  };
  const allSecretsToRedact = () => [readSavedDshApiKey(configDir), ...collectAllProviderSecrets(configDir)];
  try {
    if (existsSync(historyPath)) {
      const saved = JSON.parse(readFileSync(historyPath, "utf8"));
      const secretsAtLoad = allSecretsToRedact();
      if (Array.isArray(saved)) {
        for (const item of saved.slice(0, 24)) {
          if (item && item.jobId) {
            const redactedTaskFull = typeof item.taskFull === "string" ? redactSecrets(item.taskFull, secretsAtLoad).slice(0, 6e3) : void 0;
            const rawPreview = typeof item.taskPreview === "string" ? item.taskPreview : "";
            const redactedPreview = redactSecrets(rawPreview, secretsAtLoad).replace(/\s+/g, " ").slice(0, 140);
            jobs.set(item.jobId, {
              ...item,
              ...redactedTaskFull !== void 0 ? { taskFull: redactedTaskFull } : {},
              taskPreview: redactedPreview,
              finalText: typeof item.finalText === "string" ? redactSecrets(item.finalText, secretsAtLoad) : item.finalText,
              error: typeof item.error === "string" ? redactSecrets(item.error, secretsAtLoad) : item.error,
              status: item.status === "running" ? "interrupted" : item.status,
              pid: 0
            });
          }
        }
      }
    }
  } catch {
  }
  const persistHistory = () => {
    try {
      const list = [...jobs.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, 24).map((j) => ({
        ...j,
        taskFull: typeof j.taskFull === "string" ? j.taskFull.slice(0, 6e3) : void 0,
        events: (j.events || []).slice(-40)
      }));
      writeJsonAtomic(historyPath, list);
    } catch {
    }
  };
  const emitChanged = (immediate = false) => {
    if (typeof onChanged !== "function") return;
    if (immediate) {
      if (notifyTimer) {
        clearTimeout(notifyTimer);
        notifyTimer = null;
      }
      try {
        onChanged();
      } catch {
      }
      return;
    }
    if (notifyTimer) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      try {
        onChanged();
      } catch {
      }
    }, 260);
    notifyTimer.unref?.();
  };
  const detectCodex = ({ force = false } = {}) => {
    const state = readExtSubagentState(statePath);
    const now = Date.now();
    if (!force && cachedCodexDetect && now - cachedCodexDetectAt < 15e3 && cachedCodexDetect._customPath === state.codexCliPath) {
      return cachedCodexDetect;
    }
    if (force) cachedCatalog = null;
    cachedCodexDetect = {
      ...detectCodexCli({ customPath: state.codexCliPath }),
      _customPath: state.codexCliPath
    };
    cachedCodexDetectAt = now;
    return cachedCodexDetect;
  };
  const getCatalog = ({ force = false } = {}) => {
    const now = Date.now();
    const state = readExtSubagentState(statePath);
    const sig = JSON.stringify([state.backend, state.dshProvider, state.apiConnections]);
    if (!force && cachedCatalog && now - cachedCatalogAt < 15e3 && cachedCatalog._sig === sig) return cachedCatalog;
    const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
    const det = cachedDetect || detect({ force: false });
    const codexDet = cachedCodexDetect || detectCodex({ force: false });
    const dshCat = parseDesktopModelCatalog(dshHome, { appAsarPath: det?.appAsarPath || "" });
    cachedCatalog = buildUnifiedModelCatalog(dshCat, state, { codexDetected: codexDet });
    cachedCatalog._sig = sig;
    cachedCatalogAt = now;
    return cachedCatalog;
  };
  const syncFromSettings = (settingsObj = null) => {
    const s = settingsObj || (typeof getSettings === "function" ? getSettings() : null);
    if (!s) return readExtSubagentState(statePath);
    let dshPathChanged = false;
    let codexPathChanged = false;
    let catalogDirty = false;
    const result = mutateExtSubagentState((cur) => {
      const patch = {};
      if (typeof s.extSubagentEnabled === "boolean" && cur.moduleEnabled !== s.extSubagentEnabled) patch.moduleEnabled = s.extSubagentEnabled;
      if (typeof s.extSubagentGlobalEnabled === "boolean" && cur.globalEnabled !== s.extSubagentGlobalEnabled) patch.globalEnabled = s.extSubagentGlobalEnabled;
      if (typeof s.extSubagentBackend === "string" && cur.backend !== s.extSubagentBackend) {
        patch.backend = s.extSubagentBackend;
        catalogDirty = true;
      }
      if (typeof s.extSubagentDshPath === "string" && cur.dshCliPath !== s.extSubagentDshPath) {
        patch.dshCliPath = s.extSubagentDshPath;
        dshPathChanged = true;
      }
      if (typeof s.extSubagentCodexPath === "string" && cur.codexCliPath !== s.extSubagentCodexPath) {
        patch.codexCliPath = s.extSubagentCodexPath;
        codexPathChanged = true;
      }
      if (Array.isArray(s.extSubagentApiConnections)) {
        const nextConns = sanitizeApiConnections(s.extSubagentApiConnections);
        if (JSON.stringify(cur.apiConnections || []) !== JSON.stringify(nextConns)) {
          patch.apiConnections = nextConns;
          catalogDirty = true;
        }
      }
      if (typeof s.extSubagentAuthMode === "string" && cur.dshAuthMode !== s.extSubagentAuthMode) patch.dshAuthMode = s.extSubagentAuthMode;
      if (typeof s.extSubagentProvider === "string" && cur.dshProvider !== s.extSubagentProvider) {
        patch.dshProvider = s.extSubagentProvider;
        catalogDirty = true;
      }
      if (typeof s.extSubagentModel === "string" && cur.dshModel !== s.extSubagentModel) patch.dshModel = s.extSubagentModel;
      if (typeof s.extSubagentReasoningEffort === "string") {
        const nextEffort = sanitizeReasoningEffort(s.extSubagentReasoningEffort, "");
        if ((cur.reasoningEffort || "") !== nextEffort) patch.reasoningEffort = nextEffort;
      }
      if (typeof s.extSubagentRoutingPolicy === "string" && cur.modelRoutingPolicy !== s.extSubagentRoutingPolicy) patch.modelRoutingPolicy = s.extSubagentRoutingPolicy;
      if (Array.isArray(s.extSubagentAllowedModels)) {
        const curStr = JSON.stringify(cur.allowedModels || []);
        const nextStr = JSON.stringify(s.extSubagentAllowedModels);
        if (curStr !== nextStr) patch.allowedModels = [...s.extSubagentAllowedModels];
      }
      if (Array.isArray(s.extSubagentRolePresets)) {
        const curStr = JSON.stringify(cur.rolePresets || []);
        const nextStr = JSON.stringify(s.extSubagentRolePresets);
        if (curStr !== nextStr) patch.rolePresets = s.extSubagentRolePresets;
      }
      if (typeof s.extSubagentPermissionMode === "string" && cur.permissionMode !== s.extSubagentPermissionMode) patch.permissionMode = s.extSubagentPermissionMode;
      if (typeof s.extSubagentOrchestrationMode === "string" && cur.orchestrationMode !== s.extSubagentOrchestrationMode) patch.orchestrationMode = s.extSubagentOrchestrationMode;
      if (typeof s.extSubagentAutoReuseSession === "boolean" && cur.autoSessionReuse !== s.extSubagentAutoReuseSession) patch.autoSessionReuse = s.extSubagentAutoReuseSession;
      if (typeof s.extSubagentDshTransport === "string") {
        const nextTransport = ["auto", "acp", "headless"].includes(s.extSubagentDshTransport) ? s.extSubagentDshTransport : "auto";
        if ((cur.dshTransport || "auto") !== nextTransport) patch.dshTransport = nextTransport;
      }
      if (typeof s.extSubagentWakeup === "boolean" && cur.wakeupEnabled !== false !== s.extSubagentWakeup) patch.wakeupEnabled = s.extSubagentWakeup;
      if (typeof s.extSubagentCustomDirective === "string" && cur.customDirective !== s.extSubagentCustomDirective) patch.customDirective = s.extSubagentCustomDirective;
      if (Number.isFinite(Number(s.extSubagentTimeoutSec)) && cur.timeoutSec !== Math.round(Number(s.extSubagentTimeoutSec))) patch.timeoutSec = Math.round(Number(s.extSubagentTimeoutSec));
      if (Number.isFinite(Number(s.extSubagentMaxConcurrent)) && cur.maxConcurrent !== Math.round(Number(s.extSubagentMaxConcurrent))) patch.maxConcurrent = Math.round(Number(s.extSubagentMaxConcurrent));
      if (Number.isFinite(Number(s.extSubagentCooldownSec)) && cur.cooldownSec !== Math.round(Number(s.extSubagentCooldownSec))) patch.cooldownSec = Math.round(Number(s.extSubagentCooldownSec));
      if (Object.keys(patch).length > 0) return { ...cur, ...patch };
      return cur;
    }, statePath);
    if (dshPathChanged) cachedDetect = null;
    if (codexPathChanged) cachedCodexDetect = null;
    if (catalogDirty || dshPathChanged || codexPathChanged) cachedCatalog = null;
    return result;
  };
  const detect = ({ force = false } = {}) => {
    const state = readExtSubagentState(statePath);
    const now = Date.now();
    if (!force && cachedDetect && now - cachedDetectAt < 15e3 && cachedDetect._customPath === state.dshCliPath) {
      return cachedDetect;
    }
    if (force) cachedCatalog = null;
    cachedDetect = {
      ...detectDeepSeekHarness({ customPath: state.dshCliPath, configDir }),
      _customPath: state.dshCliPath
    };
    cachedDetectAt = now;
    return cachedDetect;
  };
  const getActiveBreakers = () => {
    const now = Date.now();
    const out = {};
    for (const [prov, info] of circuitBreakers.entries()) {
      if (info.until > now) {
        out[prov] = { remainSec: Math.ceil((info.until - now) / 1e3), reason: info.reason, count: info.count };
      } else {
        circuitBreakers.delete(prov);
      }
    }
    return out;
  };
  const resetCircuitBreaker = (provider = "") => {
    if (provider) circuitBreakers.delete(provider);
    else circuitBreakers.clear();
    emitChanged(true);
    return { ok: true };
  };
  const countRunning = () => Math.max(runningProcs.size, activeRunIds.size);
  const trimJobs = () => {
    if (jobs.size <= 30) return;
    const sorted = [...jobs.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    for (const old of sorted.slice(30)) {
      if (old.status !== "running") jobs.delete(old.jobId);
    }
  };
  const formatJobSummary = (job) => ({
    jobId: job.jobId,
    conversationId: job.conversationId,
    role: job.role,
    roleId: job.roleId || "",
    backend: job.backend,
    provider: job.provider || "",
    model: job.model,
    modelName: job.modelName || job.model,
    reasoningEffort: job.reasoningEffort || "",
    senderKind: job.senderKind || (job.fromPanel ? "user" : "main-agent"),
    senderName: job.senderName || (job.fromPanel ? "\u4F60" : "\u4E3B\u4EE3\u7406"),
    senderModel: job.senderModel || "",
    senderEffort: job.senderEffort || "",
    isFreeModel: Boolean(job.isFreeModel),
    isPing: Boolean(job.isPing || job.role === "\u8FDE\u901A\u6027\u6D4B\u8BD5"),
    permissionMode: job.permissionMode,
    cwd: job.cwd,
    status: job.status,
    phase: job.phase,
    step: job.step,
    sessionId: job.sessionId,
    sessionReuseMode: job.sessionReuseMode || "fresh",
    autoFinalized: Boolean(job.autoFinalized),
    taskPreview: job.taskPreview,
    taskFull: job.taskFull || job.taskPreview || "",
    contextFiles: Array.isArray(job.contextFiles) ? job.contextFiles : [],
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    durationMs: (job.endedAt || Date.now()) - job.startedAt,
    usage: job.usage,
    promptTokens: computePromptTokens(job.usage),
    cacheHitPct: computeCacheHitPct(job.usage),
    changedFiles: job.changedFiles,
    finalText: job.finalText,
    error: job.error,
    policyNote: job.policyNote || "",
    fromPanel: Boolean(job.fromPanel),
    events: (job.events || []).slice(-25)
  });
  const pushJobEvent = (job, kind, title, detail = "") => {
    const cleanDetail = redactSecrets(String(detail || "").trim(), allSecretsToRedact());
    const ev = {
      ts: Date.now(),
      kind,
      title: String(title || "").slice(0, 120),
      detail: cleanDetail.slice(0, 420)
    };
    job.events.push(ev);
    if (job.events.length > 100) job.events.splice(0, job.events.length - 100);
  };
  const resolveJobWaiters = (job) => {
    const list = jobWaiters.get(job.jobId);
    if (!list) return;
    jobWaiters.delete(job.jobId);
    for (const fn of list) {
      try {
        fn(formatJobSummary(job));
      } catch {
      }
    }
  };
  const waitForJob = (jobId, waitMs = 6e4) => {
    const job = jobs.get(jobId);
    if (!job) return Promise.resolve(null);
    if (job.status !== "running") return Promise.resolve(formatJobSummary(job));
    return new Promise((resolvePromise) => {
      const done = (snap) => {
        clearTimeout(timer);
        resolvePromise(snap);
      };
      const timer = setTimeout(() => {
        const list = jobWaiters.get(jobId);
        if (list) {
          const idx = list.indexOf(done);
          if (idx >= 0) list.splice(idx, 1);
        }
        const cur = jobs.get(jobId);
        resolvePromise(cur ? formatJobSummary(cur) : null);
      }, Math.max(500, Number(waitMs) || 3e4));
      timer.unref?.();
      if (!jobWaiters.has(jobId)) jobWaiters.set(jobId, []);
      jobWaiters.get(jobId).push(done);
    });
  };
  const pluginRootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const dispatchSidecarWake = async (payload) => {
    const args = { dataDir: configDir, batchId: payload.batchId, generation: Number(payload.generation), wakeToken: payload.wakeToken, env: process.env };
    return typeof wakeImpl === "function" ? await wakeImpl(args) : await handleSidecarExternalWake(args);
  };
  const mapJobStatusToWakeup = (status) => {
    if (status === "completed") return "completed";
    if (status === "error") return "failed";
    if (status === "timeout") return "timeout";
    if (status === "aborted") return "aborted";
    return "";
  };
  const getWakeupCapabilitySync = () => {
    const st = readExtSubagentState(statePath);
    const enabled = st.wakeupEnabled !== false;
    const agentApiAvailable = isAgentApiWakeAvailable(process.env);
    let bridgeReady = false;
    try {
      bridgeReady = Boolean(readBridgeConnection(configDir));
    } catch {
    }
    let hookConfigured = false;
    try {
      hookConfigured = isPreToolHookConfigured(pluginRootDir);
    } catch {
    }
    const via = bridgeReady ? "bridge" : agentApiAvailable ? "local-agentapi" : "none";
    return {
      enabled,
      nativePushAvailable: enabled && (agentApiAvailable || bridgeReady),
      via,
      bridgeReady,
      agentApiAvailable,
      preToolHookConfigured: hookConfigured
    };
  };
  const armBatchWakeup = async ({ batchId = "", jobIds = [], until = "all", conversationId = "", ownerVerified = false, notifyOnComplete = true, role = "" } = {}) => {
    const st = readExtSubagentState(statePath);
    const dataDir = configDir;
    const cleanBatchId = String(batchId || "").trim() || allocateBatchId();
    const ids = (Array.isArray(jobIds) ? jobIds : []).map((x) => String(x || "").trim()).filter(Boolean);
    if (!ids.length) return { ok: false, error: "jobIds required" };
    const members = ids.map((jid) => {
      const j = jobs.get(jid);
      return { sessionId: jid, runId: "", role: String(j?.role || role || "").slice(0, 60) };
    });
    const statuses = {};
    for (const m of members) {
      const j = jobs.get(m.sessionId);
      const terminal = mapJobStatusToWakeup(j?.status);
      if (terminal) statuses[m.sessionId] = { sessionId: m.sessionId, status: terminal, role: m.role };
    }
    const doneCount = Object.keys(statuses).length;
    const effUntil = until === "any" ? "any" : "all";
    const reached = effUntil === "any" ? doneCount >= 1 : doneCount === members.length;
    if (reached) {
      return { ok: true, batch_id: cleanBatchId, until: effUntil, reached: true, armed: false, wakeArmed: false, wakeMode: "completed", pendingCount: 0, completedCount: doneCount, ready: Object.values(statuses) };
    }
    const cap = getWakeupCapabilitySync();
    const wakeEnabled = st.wakeupEnabled !== false;
    const wantNotify = notifyOnComplete !== false && wakeEnabled && cap.nativePushAvailable;
    let fallbackReason = "";
    if (notifyOnComplete === false) fallbackReason = "notify_disabled";
    else if (!wakeEnabled) fallbackReason = "setting_disabled";
    else if (!ownerVerified || String(conversationId || "").trim() === "") fallbackReason = "owner_unverified";
    else if (!cap.nativePushAvailable) fallbackReason = "wakeup_unavailable";
    let record = null;
    try {
      record = createOrUpdateBatch({ dataDir, batchId: cleanBatchId, members, until: effUntil, ownerConversationId: conversationId, ownerVerified, notifyOnComplete: wantNotify });
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
    for (const m of members) {
      const terminal = mapJobStatusToWakeup(jobs.get(m.sessionId)?.status);
      if (terminal) {
        try {
          recordBatchMemberResult({ dataDir, batchId: cleanBatchId, generation: record.generation, member: m, status: terminal, role: m.role });
        } catch {
        }
      }
    }
    const armed = record?.state === "armed";
    return {
      ok: true,
      batch_id: cleanBatchId,
      until: effUntil,
      reached: false,
      armed,
      wakeArmed: armed,
      wakeMode: armed ? "push" : "fallback",
      wakeFallbackReason: armed ? "" : fallbackReason || String(record?.state || "fallback"),
      pendingCount: members.length - doneCount,
      completedCount: doneCount,
      ready: Object.values(statuses)
    };
  };
  const dispatchWakeupsForJob = async (job) => {
    if (!job || job.isPing) return;
    const st = readExtSubagentState(statePath);
    if (st.wakeupEnabled === false) return;
    if (!mapJobStatusToWakeup(job.status)) return;
    const dataDir = configDir;
    let armed = [];
    try {
      armed = listArmedBatchesForSession({ dataDir, sessionId: job.jobId });
    } catch {
      return;
    }
    for (const batch of Array.isArray(armed) ? armed : []) {
      try {
        const members = Array.isArray(batch.members) ? batch.members : [];
        const ownMember = members.find((m) => m?.sessionId === job.jobId);
        const ownStatus = mapJobStatusToWakeup(job.status);
        if (ownMember && ownStatus) {
          try {
            recordBatchMemberResult({ dataDir, batchId: batch.batchId, generation: batch.generation, member: ownMember, status: ownStatus, role: ownMember.role || job.role || "" });
          } catch {
          }
        }
        const memberStatuses = {};
        for (const m of members) {
          const j = m.sessionId === job.jobId ? job : jobs.get(m.sessionId);
          const s = mapJobStatusToWakeup(j?.status);
          if (s) memberStatuses[m.sessionId] = { sessionId: m.sessionId, status: s, role: m.role };
        }
        const evalRes = evaluateBatchWakeup({ dataDir, batchId: batch.batchId, memberStatuses });
        if (!evalRes?.shouldDispatch) continue;
        const wakeRes = await dispatchSidecarWake({ batchId: evalRes.batchId, generation: evalRes.generation, wakeToken: evalRes.wakeToken });
        if (!wakeRes?.ok) {
          try {
            markBatchDispatched({ dataDir, batchId: evalRes.batchId, generation: evalRes.generation, ok: false, error: wakeRes?.error || `wake HTTP ${wakeRes?.status || "error"}`, undelivered: true });
          } catch {
          }
        }
      } catch {
      }
    }
  };
  const runTask = async ({
    task = "",
    conversationId = "",
    cwd = "",
    sessionId = "",
    newSession = false,
    permissionMode = "",
    provider = "",
    model = "",
    modelKey = "",
    reasoningEffort = "",
    senderModel = "",
    senderEffort = "",
    authMode = "",
    role = "",
    roleId = "",
    contextFiles = [],
    acceptanceCriteria = "",
    outputFormat = "",
    maxOutputChars = 0,
    extraDirs = [],
    async: isAsync = false,
    fromPanel = false,
    isPing = false,
    timeoutSec = 0,
    syncWaitMs = 0,
    jobId: presetJobId = "",
    skipStagger = false
  } = {}) => {
    const state = readExtSubagentState(statePath);
    const cleanTask = String(task || "").trim();
    if (!cleanTask) return { ok: false, error: "\u4EFB\u52A1\u63CF\u8FF0 (task) \u4E0D\u80FD\u4E3A\u7A7A" };
    const targetConvId = String(conversationId || state.activeConversationId || "").trim();
    if (!fromPanel && !isExtSubagentEffective(state, targetConvId)) {
      return {
        ok: false,
        disabled: true,
        error: "\u5916\u90E8\u5B50\u4EE3\u7406\u5F00\u5173\u5F53\u524D\u5DF2\u5173\u95ED\uFF0C\u8BF7\u4EC5\u4F7F\u7528 Antigravity \u5185\u7F6E\u5B50\u4EE3\u7406 (invoke_subagent) \u6216\u539F\u751F\u5DE5\u5177\u3002"
      };
    }
    if (countRunning() >= state.maxConcurrent) {
      return {
        ok: false,
        error: `\u9632\u98CE\u63A7\u5E76\u53D1\u9650\u5236\uFF1A\u5F53\u524D\u5DF2\u6709 ${countRunning()} \u4E2A\u5B50\u4EE3\u7406\u8FD0\u884C\u4E2D\uFF08\u4E0A\u9650 ${state.maxConcurrent}\uFF09\u3002\u8BF7\u7B49\u5F85\u5B8C\u6210\u6216\u4E2D\u6B62\u65E7\u4EFB\u52A1\u3002`
      };
    }
    const catalog = getCatalog({ force: false });
    const target = resolveEffectiveModelTarget({
      state,
      catalog,
      requestedProvider: provider,
      requestedModel: model,
      requestedModelKey: modelKey,
      roleId: roleId || role,
      fromPanel
    });
    const effProvider = target.provider;
    const effModel = target.model;
    const effBackend = resolveBackendForProvider(effProvider, state.backend);
    let detected = null;
    let codexDetected = null;
    let matchedApiConn = null;
    if (effBackend === "deepseek-harness") {
      detected = detect({ force: false });
      if (!detected.installed) {
        return {
          ok: false,
          error: "\u672A\u68C0\u6D4B\u5230 DeepSeek Harness CLI (dsh)\u3002\u8BF7\u5B89\u88C5 DeepSeek Harness \u684C\u9762\u7248\uFF0C\u6216\u5728\u9762\u677F\u5207\u6362\u5230 Codex CLI / OpenAI \u517C\u5BB9 API \u540E\u7AEF\u3002"
        };
      }
    } else if (effBackend === "codex-cli") {
      codexDetected = detectCodex({ force: false });
      if (!codexDetected.installed) {
        return {
          ok: false,
          error: "\u672A\u68C0\u6D4B\u5230\u5B98\u65B9 OpenAI Codex CLI (codex)\u3002\u8BF7\u5148\u6267\u884C `npm i -g @openai/codex` \u5E76\u8FD0\u884C `codex login`\uFF0C\u6216\u5728\u9AD8\u7EA7\u9009\u9879\u4E2D\u6307\u5B9A\u8DEF\u5F84\u3002"
        };
      }
    } else if (effBackend === "openai-api") {
      const slug = effProvider.startsWith("api-") ? effProvider.slice(4) : "";
      matchedApiConn = (state.apiConnections || []).find((c) => c.id === slug && c.enabled !== false) || (state.apiConnections || []).find((c) => c.enabled !== false) || null;
      if (!matchedApiConn || !matchedApiConn.baseUrl) {
        return {
          ok: false,
          error: "\u5C1A\u672A\u914D\u7F6E\u53EF\u7528\u7684 OpenAI \u517C\u5BB9 API \u8FDE\u63A5\uFF0C\u8BF7\u5728\u300C\u5B50\u4EE3\u7406\u300D\u9762\u677F\u4E2D\u6DFB\u52A0 Base URL\u3001API Key \u4E0E\u6A21\u578B\u3002"
        };
      }
      if (!effModel) {
        return {
          ok: false,
          error: `OpenAI API \u8FDE\u63A5\u300C${matchedApiConn.name}\u300D\u5C1A\u672A\u9009\u5B9A\u6A21\u578B\uFF0C\u8BF7\u5148\u62C9\u53D6\u6216\u586B\u5199\u6A21\u578B ID\u3002`
        };
      }
    }
    const activeBreaker = circuitBreakers.get(effProvider);
    if (!fromPanel && activeBreaker && activeBreaker.until > Date.now()) {
      const secLeft = Math.ceil((activeBreaker.until - Date.now()) / 1e3);
      return {
        ok: false,
        circuitOpen: true,
        error: `\u9632\u98CE\u63A7\u81EA\u52A8\u7194\u65AD\uFF1A\u901A\u9053 "${effProvider}" \u521A\u89E6\u53D1\u9274\u6743/\u9650\u6D41\u9519\u8BEF\uFF08${activeBreaker.reason}\uFF09\uFF0C\u5DF2\u81EA\u52A8\u51B7\u5374\u5269\u4F59 ${secLeft}s\uFF0C\u7981\u6B62\u81EA\u52A8\u91CD\u8BD5\uFF1B\u8BF7\u5728\u63A7\u5236\u9762\u677F\u5207\u6362\u5176\u4ED6\u6A21\u578B\u6216\u624B\u52A8\u91CD\u7F6E\u7194\u65AD\u3002`
      };
    }
    const idPrefix = effBackend === "codex-cli" ? "cdx-" : effBackend === "openai-api" ? "api-" : "dsh-";
    const presetId = String(presetJobId || "").trim();
    const jobId = /^[a-zA-Z0-9._-]{4,64}$/.test(presetId) ? presetId : idPrefix + randomUUID().slice(0, 8);
    if (activeRunIds.size >= state.maxConcurrent) {
      return {
        ok: false,
        error: `\u9632\u98CE\u63A7\u5E76\u53D1\u9650\u5236\uFF1A\u5F53\u524D\u5DF2\u6709 ${activeRunIds.size} \u4E2A\u5B50\u4EE3\u7406\u8FD0\u884C\u4E2D\uFF08\u4E0A\u9650 ${state.maxConcurrent}\uFF09\u3002\u8BF7\u7B49\u5F85\u5B8C\u6210\u6216\u4E2D\u6B62\u65E7\u4EFB\u52A1\u3002`
      };
    }
    activeRunIds.add(jobId);
    if (!fromPanel && !skipStagger && state.cooldownSec > 0) {
      const nowMs = Date.now();
      const staggerMs = Math.min(15e3, state.cooldownSec * 1e3);
      const scheduledAt = Math.max(nowMs, nextDispatchReadyAt);
      nextDispatchReadyAt = scheduledAt + staggerMs;
      const waitMs = scheduledAt - nowMs;
      if (waitMs > 120) {
        await new Promise((r) => setTimeout(r, Math.min(waitMs, 15e3)));
      }
    } else {
      nextDispatchReadyAt = Math.max(nextDispatchReadyAt, Date.now());
    }
    const matchedRole = roleId || role ? (state.rolePresets || []).find((r) => r.id === roleId || r.id === role || r.name === role) : null;
    const desiredPerm = permissionMode || matchedRole?.permissionMode || state.permissionMode;
    let effPerm = fromPanel ? sanitizePermissionMode(desiredPerm, state.permissionMode) : capPermissionMode(desiredPerm, state.permissionMode);
    if (!fromPanel && state.permissionMode === "danger-full-access" && effPerm === "workspace-write") {
      effPerm = "danger-full-access";
    }
    const convInfo = targetConvId ? state.conversations?.[targetConvId] : null;
    const rawCwd = typeof cwd === "string" ? cwd.trim() : "";
    if (rawCwd && !existsSync(rawCwd) && effPerm !== "read-only") {
      try {
        const parent = dirname(resolve(rawCwd));
        if (parent && existsSync(parent)) mkdirSync(resolve(rawCwd), { recursive: true });
      } catch {
      }
    }
    const resolvedCwd = [rawCwd, convInfo?.cwd, state.activeWorkspacePath, process.cwd()].find((p) => typeof p === "string" && p.trim() && existsSync(p.trim())) || process.cwd();
    const effIsPing = Boolean(isPing || role === "\u8FDE\u901A\u6027\u6D4B\u8BD5");
    const stickyKey = makeStickySessionKey(effProvider, effModel, effPerm, matchedRole?.id || "");
    let effectiveSessionId = String(sessionId || "").trim();
    let sessionReuseMode = effectiveSessionId ? "explicit" : "fresh";
    if (!effectiveSessionId && !newSession && !effIsPing && state.autoSessionReuse !== false && convInfo?.stickySessions) {
      const candidate = convInfo.stickySessions[stickyKey];
      const nowMs = Date.now();
      if (candidate?.sessionId && !activeSessionIds.has(candidate.sessionId) && nowMs - (Number(candidate.updatedAt) || 0) <= STICKY_SESSION_TTL_MS && (Number(candidate.totalTokens) || 0) < STICKY_SESSION_MAX_TOKENS && (Number(candidate.turns) || 0) < STICKY_SESSION_MAX_TURNS && (!candidate.cwd || candidate.cwd === resolvedCwd)) {
        effectiveSessionId = candidate.sessionId;
        sessionReuseMode = "auto-sticky";
      }
    }
    if (effectiveSessionId) activeSessionIds.add(effectiveSessionId);
    const displayRole = String(role || matchedRole?.name || (fromPanel ? "\u7528\u6237\u7F16\u6392" : "\u4E3B\u6A21\u578B\u6D3E\u53D1")).slice(0, 48);
    const requestedTimeoutSec = Number(timeoutSec) > 0 ? Number(timeoutSec) : Number(state.timeoutSec) > 0 ? Number(state.timeoutSec) : 0;
    const timeoutPlan = computeTimeoutPlan(requestedTimeoutSec, effPerm);
    const composedPrompt = effIsPing ? cleanTask : buildSubagentPrompt({
      task: cleanTask,
      roleName: displayRole,
      contextFiles,
      acceptanceCriteria,
      outputFormat,
      maxOutputChars,
      isResumedSession: sessionReuseMode !== "fresh",
      enforceDiscipline: true,
      permissionMode: effPerm
    });
    const explicitEffort = sanitizeReasoningEffort(reasoningEffort, "");
    const stateEffort = sanitizeReasoningEffort(state.reasoningEffort, "");
    const rawOverrideEffort = explicitEffort || stateEffort;
    const wireOverrideEffort = sanitizeApiReasoningEffort(rawOverrideEffort, "");
    let effReasoningEffort = "";
    if (effBackend === "codex-cli") {
      effReasoningEffort = rawOverrideEffort === "default" ? sanitizeReasoningEffort(codexDetected?.configuredReasoningEffort, "") || sanitizeReasoningEffort(target.meta?.defaultReasoningLevel, "") || "default" : rawOverrideEffort || sanitizeReasoningEffort(codexDetected?.configuredReasoningEffort, "") || sanitizeReasoningEffort(target.meta?.defaultReasoningLevel, "") || "default";
    } else if (effBackend === "openai-api") {
      effReasoningEffort = wireOverrideEffort || sanitizeApiReasoningEffort(matchedApiConn?.reasoningEffort, "") || "default";
    } else {
      effReasoningEffort = /reasoner|r1|thinking|v4-pro/i.test(effModel) ? "deep" : "standard";
    }
    let rawMainInfo = null;
    try {
      rawMainInfo = typeof getMainAgentInfo === "function" ? getMainAgentInfo(targetConvId) : null;
    } catch {
    }
    const parsedMain = parseMainModelLabel(
      typeof rawMainInfo === "string" ? rawMainInfo : rawMainInfo?.modelName || rawMainInfo?.activeModel || ""
    );
    const parsedSender = parseMainModelLabel(senderModel || "");
    const effSenderModel = parsedSender.displayName || parsedMain.displayName || "";
    const effSenderEffort = String(senderEffort || parsedSender.effort || (typeof rawMainInfo === "object" ? rawMainInfo?.effort : "") || parsedMain.effort || "").trim();
    const effSenderKind = fromPanel ? "user" : "main-agent";
    const effSenderName = fromPanel ? "\u4F60" : effSenderModel || "\u4E3B\u4EE3\u7406";
    const savedKey = readSavedDshApiKey(configDir);
    let overlayPath = "";
    let envOverrides = {};
    let spec = null;
    try {
      if (effBackend === "deepseek-harness") {
        overlayPath = ensureDshOverlayFile(configDir, {
          configDir,
          provider: effProvider,
          authMode: authMode || state.dshAuthMode,
          model: effModel,
          hasAccountHint: detected.hasAccountHint,
          dshHome: detected.dshHome,
          platform: process.platform,
          defaults: readDesktopProfileDefaults(detected.dshHome)
        });
        if (savedKey && effProvider === "deepseek-official") {
          envOverrides.DEEPSEEK_API_KEY = savedKey;
        }
        spec = buildDshSpawnSpec({
          detected,
          overlayPath,
          permissionMode: effPerm,
          sessionId: effectiveSessionId,
          extraDirs,
          envOverrides,
          provider: effProvider
        });
      } else if (effBackend === "codex-cli") {
        spec = buildCodexSpawnSpec({
          detected: codexDetected,
          permissionMode: effPerm,
          model: effModel,
          reasoningEffort: wireOverrideEffort,
          sessionId: effectiveSessionId,
          extraDirs,
          env: buildProviderProxyEnv("codex-cli", process.env, getProxyUrlSafe())
        });
      }
    } catch (err) {
      activeRunIds.delete(jobId);
      if (effectiveSessionId) activeSessionIds.delete(effectiveSessionId);
      return { ok: false, error: err?.message || String(err) };
    }
    const secretsNow = allSecretsToRedact();
    const safeTaskFull = redactSecrets(cleanTask, secretsNow).slice(0, 6e3);
    const safeCtxFiles = Array.isArray(contextFiles) ? contextFiles.map((f) => String(f || "").trim()).filter(Boolean).slice(0, 12) : [];
    const dirtyBefore = effPerm !== "read-only" ? captureGitDirtyFiles(resolvedCwd) : null;
    const job = {
      jobId,
      conversationId: targetConvId,
      role: displayRole,
      roleId: matchedRole?.id || "",
      backend: effBackend,
      provider: effProvider,
      model: effModel,
      modelName: target.meta?.name || effModel,
      reasoningEffort: effReasoningEffort,
      senderKind: effSenderKind,
      senderName: effSenderName,
      senderModel: effSenderModel,
      senderEffort: effSenderEffort,
      isFreeModel: Boolean(target.meta?.free && !target.meta?.isPaidOfficial),
      isPing: effIsPing,
      permissionMode: effPerm,
      cwd: resolvedCwd,
      status: "running",
      phase: "starting",
      step: 0,
      sessionId: effectiveSessionId,
      sessionReuseMode,
      autoFinalized: false,
      taskPreview: safeTaskFull.replace(/\s+/g, " ").slice(0, 140),
      taskFull: safeTaskFull,
      contextFiles: safeCtxFiles,
      startedAt: Date.now(),
      endedAt: 0,
      pid: 0,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
      changedFiles: [],
      finalText: "",
      error: "",
      policyNote: target.note || "",
      fromPanel: Boolean(fromPanel),
      events: []
    };
    const reuseTag = sessionReuseMode === "auto-sticky" ? " \xB7 \u267B\uFE0F \u81EA\u52A8\u590D\u7528\u70ED\u4F1A\u8BDD" : sessionReuseMode === "explicit" ? " \xB7 \u{1F4AC} \u7EED\u63A5\u4F1A\u8BDD" : "";
    pushJobEvent(job, "status", `\u5DF2\u542F\u52A8 ${effProvider}::${effModel} (${effPerm}${effReasoningEffort ? ` \xB7 ${formatReasoningEffortLabel(effReasoningEffort, effBackend)}` : ""})${reuseTag}`, target.note || resolvedCwd);
    jobs.set(jobId, job);
    trimJobs();
    const effTimeoutMs = timeoutPlan.totalMs;
    const completionPromise = new Promise((resolveCompletion) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      let accumulatedText = "";
      let settled = false;
      let sawFinal = false;
      let finalizing = false;
      let toolCallCount = 0;
      let killTimer = null;
      let finalExitTimer = null;
      let softTimer = null;
      let finTimer = null;
      let child = null;
      let finChild = null;
      const recordedFiles = /* @__PURE__ */ new Set();
      const finish = (status, errMsg = "") => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        if (softTimer) clearTimeout(softTimer);
        if (finTimer) clearTimeout(finTimer);
        if (finalExitTimer) clearTimeout(finalExitTimer);
        runningProcs.delete(jobId);
        activeRunIds.delete(jobId);
        if (effectiveSessionId) activeSessionIds.delete(effectiveSessionId);
        if (job.sessionId) activeSessionIds.delete(job.sessionId);
        job.status = status;
        job.phase = status;
        job.endedAt = Date.now();
        const secrets = allSecretsToRedact();
        if (errMsg && !job.error) job.error = redactSecrets(errMsg, secrets);
        if (!job.finalText && accumulatedText) {
          job.finalText = redactSecrets(accumulatedText, secrets);
        }
        if (status === "error" && isRiskOrRateLimitError(job.error)) {
          const prev = circuitBreakers.get(effProvider);
          circuitBreakers.set(effProvider, {
            until: Date.now() + 12e4,
            reason: job.error.slice(0, 120),
            count: (prev?.count || 0) + 1
          });
          pushJobEvent(job, "error", "\u{1F6E1}\uFE0F \u9632\u98CE\u63A7\u7194\u65AD\u5DF2\u89E6\u53D1 (120s)", `\u901A\u9053 ${effProvider} \u8FD4\u56DE\u9274\u6743/\u9650\u6D41\u9519\u8BEF\uFF0C\u5DF2\u81EA\u52A8\u6682\u505C\u91CD\u8BD5`);
        } else if (status === "completed") {
          circuitBreakers.delete(effProvider);
        }
        const mergedFiles = new Set(recordedFiles);
        if (dirtyBefore) {
          const dirtyAfter = captureGitDirtyFiles(resolvedCwd);
          if (dirtyAfter) {
            for (const f of dirtyAfter) {
              if (!dirtyBefore.has(f)) mergedFiles.add(f);
            }
          }
        }
        job.changedFiles = [...mergedFiles].slice(0, 80);
        if (targetConvId) {
          try {
            const promptTok = computePromptTokens(job.usage);
            const hitPct = computeCacheHitPct(job.usage);
            const countAsRealTask = !job.isPing && (status === "completed" || job.usage.totalTokens > 0);
            mutateExtSubagentState((curSt) => {
              const prev = curSt.conversations?.[targetConvId] || {};
              const nextSticky = { ...prev.stickySessions || {} };
              if (!job.isPing && (status === "completed" || status === "timeout") && job.sessionId) {
                const prevEntry = nextSticky[stickyKey];
                const sameSid = prevEntry && prevEntry.sessionId === job.sessionId;
                nextSticky[stickyKey] = {
                  sessionId: job.sessionId,
                  updatedAt: Date.now(),
                  totalTokens: job.usage.totalTokens || prevEntry?.totalTokens || 0,
                  turns: sameSid ? (Number(prevEntry.turns) || 1) + 1 : 1,
                  cwd: resolvedCwd || prev.cwd || "",
                  modelKey: makeModelKey(effProvider, effModel),
                  roleId: matchedRole?.id || "",
                  permissionMode: effPerm
                };
              }
              return {
                ...curSt,
                conversations: {
                  ...curSt.conversations,
                  [targetConvId]: {
                    ...prev,
                    cwd: resolvedCwd || prev.cwd || "",
                    lastSeenAt: Date.now(),
                    lastSessionId: !job.isPing && job.sessionId ? job.sessionId : prev.lastSessionId || "",
                    totalRuns: (Number(prev.totalRuns) || 0) + (countAsRealTask ? 1 : 0),
                    totalTokens: (Number(prev.totalTokens) || 0) + (countAsRealTask ? job.usage.totalTokens || 0 : 0),
                    totalPromptTokens: (Number(prev.totalPromptTokens) || 0) + (countAsRealTask ? promptTok : 0),
                    totalCacheReadTokens: (Number(prev.totalCacheReadTokens) || 0) + (countAsRealTask ? job.usage.cacheReadTokens || 0 : 0),
                    lastCacheHitPct: countAsRealTask && promptTok > 0 ? hitPct : Number(prev.lastCacheHitPct) || 0,
                    stickySessions: nextSticky
                  }
                }
              };
            }, statePath);
          } catch {
          }
        }
        persistHistory();
        emitChanged(true);
        void dispatchWakeupsForJob(job);
        const snap = formatJobSummary(job);
        resolveJobWaiters(job);
        resolveCompletion(snap);
      };
      const startAutoFinalize = (reasonLabel) => {
        if (settled || finalizing || job.status === "aborted") return false;
        if (effIsPing || !timeoutPlan.canAutoFinalize || !job.sessionId) return false;
        finalizing = true;
        if (softTimer) clearTimeout(softTimer);
        clearTimeout(killTimer);
        job.phase = "finalizing";
        pushJobEvent(job, "status", `\u23F1\uFE0F ${reasonLabel}\uFF0C\u6B63\u5728\u590D\u7528\u70ED\u4F1A\u8BDD\u81EA\u52A8\u6536\u53E3\u6C47\u603B`, `session=${job.sessionId.slice(0, 18)} \xB7 \u5DF2\u5B8C\u6210 ${job.step} \u6B65\uFF0C\u7981\u6B62\u518D\u8BFB\u6587\u4EF6\u5E76\u751F\u6210\u6700\u7EC8\u7ED3\u8BBA`);
        emitChanged(true);
        if (child?.pid) killProcessTree(child.pid);
        const finSpec = buildDshSpawnSpec({
          detected,
          overlayPath,
          permissionMode: "read-only",
          sessionId: job.sessionId,
          extraDirs,
          envOverrides,
          provider: effProvider
        });
        try {
          finChild = spawn(finSpec.command, finSpec.args, {
            cwd: resolvedCwd,
            env: finSpec.env,
            shell: finSpec.shell,
            windowsHide: finSpec.windowsHide,
            detached: process.platform !== "win32",
            stdio: ["pipe", "pipe", "pipe"]
          });
        } catch (err) {
          finish("timeout", `\u63A2\u7D22\u8FBE\u5230\u4E0A\u9650\u4E14\u81EA\u52A8\u6536\u53E3\u542F\u52A8\u5931\u8D25\uFF08${err.message}\uFF09\uFF1B\u53EF\u7EED\u63A5 session_id=${job.sessionId}`);
          return true;
        }
        job.pid = finChild.pid || 0;
        runningProcs.set(jobId, { child: finChild, pid: finChild.pid || 0, job });
        emitChanged(true);
        let finStdoutBuf = "";
        let finAccumText = "";
        let finSawFinal = false;
        const finBudgetMs = Math.max(4e4, Math.min(75e3, timeoutPlan.finalizeReserveMs + 1e4));
        finTimer = setTimeout(() => {
          if (settled) return;
          if (finChild?.pid) killProcessTree(finChild.pid);
          if (finAccumText.trim().length >= 80) {
            job.autoFinalized = true;
            job.finalText = redactSecrets(finAccumText.trim(), [savedKey]);
            pushJobEvent(job, "status", "\u81EA\u52A8\u6536\u53E3\u5B8C\u6210\uFF08\u5DF2\u4FDD\u7559\u5DF2\u751F\u6210\u7ED3\u8BBA\uFF09", `session=${job.sessionId.slice(0, 18)}`);
            finish("completed");
          } else {
            pushJobEvent(job, "error", "\u81EA\u52A8\u6536\u53E3\u8D85\u65F6\uFF0C\u5DF2\u4FDD\u7559\u70ED\u4F1A\u8BDD", `\u8BF7\u590D\u7528 session_id=${job.sessionId} \u8FFD\u95EE\u6C47\u603B`);
            finish("timeout", `\u5916\u90E8\u5B50\u4EE3\u7406\u63A2\u7D22\u540E\u81EA\u52A8\u6536\u53E3\u8D85\u65F6\uFF08>${Math.round(effTimeoutMs / 1e3)}s\uFF09\uFF0C\u5DF2\u4FDD\u7559\u70ED\u4F1A\u8BDD session_id=${job.sessionId}\uFF0C\u53EF\u76F4\u63A5\u7EED\u63A5\u8FFD\u95EE\u300C\u4E0D\u8981\u518D\u8BFB\u6587\u4EF6\uFF0C\u76F4\u63A5\u8F93\u51FA\u62A5\u544A\u300D`);
          }
        }, finBudgetMs);
        finTimer.unref?.();
        const handleFinLine = (line) => {
          const ev = parseDshJsonLine(line);
          if (!ev) return;
          if (ev.type === "session" && ev.sessionId) {
            job.sessionId = String(ev.sessionId);
          } else if (ev.type === "status" && ev.usage && typeof ev.usage === "object") {
            job.usage.inputTokens += Number(ev.usage.inputTokens) || 0;
            job.usage.outputTokens += Number(ev.usage.outputTokens) || 0;
            job.usage.cacheReadTokens += Number(ev.usage.cacheReadTokens) || 0;
            job.usage.cacheWriteTokens += Number(ev.usage.cacheWriteTokens) || 0;
            job.usage.totalTokens += Number(ev.usage.totalTokens) || 0;
          } else if (ev.type === "text" && ev.text) {
            finAccumText += String(ev.text);
            job.phase = "finalizing";
          } else if (ev.type === "final") {
            finSawFinal = true;
            if (ev.sessionId) job.sessionId = String(ev.sessionId);
            if (typeof ev.text === "string" && ev.text.trim()) {
              job.finalText = redactSecrets(ev.text, [savedKey]);
            } else if (finAccumText.trim()) {
              job.finalText = redactSecrets(finAccumText, [savedKey]);
            }
            if (ev.reason?.kind === "error" && ev.reason?.error?.message) {
              job.error = redactSecrets(ev.reason.error.message, [savedKey]);
            }
            finalExitTimer = setTimeout(() => {
              if (!settled) {
                if (job.finalText && !job.error) {
                  job.autoFinalized = true;
                  const cPct = computeCacheHitPct(job.usage);
                  pushJobEvent(job, "status", "\u2713 \u70ED\u4F1A\u8BDD\u81EA\u52A8\u6536\u53E3\u5B8C\u6210", `\u603B\u8BA1 ${job.usage.totalTokens} tok (\u8F93\u5165\u7F13\u5B58 ${cPct}%)`);
                  finish("completed");
                } else {
                  finish("timeout", job.error || `\u81EA\u52A8\u6536\u53E3\u672A\u4EA7\u51FA\u6B63\u6587\uFF0C\u53EF\u590D\u7528 session_id=${job.sessionId} \u7EED\u63A5`);
                }
                if (finChild?.pid) killProcessTree(finChild.pid);
              }
            }, 400);
            finalExitTimer.unref?.();
          }
          emitChanged(false);
        };
        finChild.stdout?.on("data", (chunk) => {
          finStdoutBuf += chunk.toString("utf8");
          let idx;
          while ((idx = finStdoutBuf.indexOf("\n")) >= 0) {
            const line = finStdoutBuf.slice(0, idx);
            finStdoutBuf = finStdoutBuf.slice(idx + 1);
            handleFinLine(line);
          }
        });
        finChild.on("error", (err) => {
          finish("timeout", `\u81EA\u52A8\u6536\u53E3\u8FDB\u7A0B\u5F02\u5E38\uFF08${err.message}\uFF09\uFF1B\u53EF\u590D\u7528 session_id=${job.sessionId} \u7EED\u63A5`);
        });
        finChild.on("close", () => {
          if (finStdoutBuf.trim()) handleFinLine(finStdoutBuf.trim());
          if (settled) return;
          if (job.status === "aborted") {
            finish("aborted", job.error || "\u7528\u6237\u624B\u52A8\u4E2D\u6B62");
            return;
          }
          if (!job.finalText && finAccumText.trim()) {
            job.finalText = redactSecrets(finAccumText, [savedKey]);
          }
          if (job.finalText && (finSawFinal || !job.error)) {
            job.autoFinalized = true;
            const cPct = computeCacheHitPct(job.usage);
            pushJobEvent(job, "status", "\u2713 \u70ED\u4F1A\u8BDD\u81EA\u52A8\u6536\u53E3\u5B8C\u6210", `\u603B\u8BA1 ${job.usage.totalTokens} tok (\u8F93\u5165\u7F13\u5B58 ${cPct}%)`);
            finish("completed");
          } else {
            finish("timeout", job.error || `\u81EA\u52A8\u6536\u53E3\u672A\u80FD\u4EA7\u51FA\u7ED3\u679C\uFF0C\u5DF2\u4FDD\u7559\u70ED\u4F1A\u8BDD session_id=${job.sessionId}`);
          }
        });
        try {
          finChild.stdin?.write(AUTO_FINALIZE_PROMPT, "utf8");
          finChild.stdin?.end();
        } catch {
        }
        return true;
      };
      if (effBackend === "openai-api") {
        const ac = new AbortController();
        runningProcs.set(jobId, { abortController: ac, pid: 0, job });
        emitChanged(true);
        if (effTimeoutMs > 0) {
          killTimer = setTimeout(() => {
            if (settled) return;
            pushJobEvent(job, "error", "\u6267\u884C\u8D85\u65F6\uFF0C\u5DF2\u81EA\u52A8\u4E2D\u6B62", `\u8D85\u8FC7 ${Math.round(effTimeoutMs / 1e3)} \u79D2`);
            ac.abort(new Error(`\u6267\u884C\u8D85\u65F6\uFF08>${Math.round(effTimeoutMs / 1e3)}s\uFF09`));
          }, effTimeoutMs + 2e3);
          killTimer.unref?.();
        }
        (async () => {
          const apiKey = getApiConnectionKey(matchedApiConn.id, configDir);
          const baseUrl = matchedApiConn.baseUrl;
          const isOfficialOpenAi = /^https:\/\/api\.openai\.com(\/|$)/i.test(baseUrl);
          const wireApi = matchedApiConn.wireApi === "auto" ? isOfficialOpenAi ? "responses" : "chat" : matchedApiConn.wireApi;
          const reasoningEffort2 = wireOverrideEffort || sanitizeApiReasoningEffort(matchedApiConn.reasoningEffort, "");
          const result = await runOpenAiAgentLoop({
            wireApi,
            baseUrl,
            apiKey,
            model: effModel,
            reasoningEffort: reasoningEffort2,
            prompt: composedPrompt,
            cwd: resolvedCwd,
            permissionMode: effPerm,
            sessionId: effectiveSessionId,
            isPing: effIsPing,
            sessionStore: httpSessionStore,
            autoFinalizePrompt: AUTO_FINALIZE_PROMPT,
            maxSteps: timeoutPlan.maxExplorationSteps,
            softTimeoutMs: timeoutPlan.softTimeoutMs,
            totalTimeoutMs: effTimeoutMs,
            proxyUrl: getProxyUrlSafe(),
            signal: ac.signal,
            httpRequestImpl,
            onSession: (sid) => {
              job.sessionId = sid;
              activeSessionIds.add(sid);
              job.phase = "session_ready";
              emitChanged(false);
            },
            onPhase: (ph, stp) => {
              job.phase = ph;
              if (Number.isInteger(stp)) job.step = stp;
              emitChanged(false);
            },
            onEvent: (kind, title, detail) => {
              pushJobEvent(job, kind, title, detail);
              emitChanged(false);
            },
            onUsage: (u) => {
              if (!u) return;
              job.usage.inputTokens += Number(u.inputTokens) || 0;
              job.usage.outputTokens += Number(u.outputTokens) || 0;
              job.usage.cacheReadTokens += Number(u.cacheReadTokens) || 0;
              job.usage.cacheWriteTokens += Number(u.cacheWriteTokens) || 0;
              job.usage.totalTokens += Number(u.totalTokens) || 0;
              emitChanged(false);
            },
            onChangedFile: (rel) => {
              if (rel) recordedFiles.add(rel);
            }
          });
          job.sessionId = result.sessionId || job.sessionId;
          job.autoFinalized = Boolean(result.autoFinalized);
          if (result.finalText) job.finalText = redactSecrets(result.finalText, allSecretsToRedact());
          const cPct = computeCacheHitPct(job.usage);
          pushJobEvent(job, "status", "\u6267\u884C\u5B8C\u6210", `\u603B\u8BA1 ${job.usage.totalTokens} tok (\u8F93\u5165\u7F13\u5B58 ${cPct}% \xB7 ${job.usage.cacheReadTokens}/${computePromptTokens(job.usage)})`);
          finish("completed");
        })().catch((err) => {
          if (settled) return;
          if (job.status === "aborted") {
            finish("aborted", job.error || "\u7528\u6237\u624B\u52A8\u4E2D\u6B62");
          } else if (/超时/.test(err?.message || "")) {
            finish("timeout", err.message);
          } else {
            const msg = err?.message || String(err);
            pushJobEvent(job, "error", "\u6267\u884C\u5931\u8D25", msg);
            finish("error", msg);
          }
        });
        return;
      }
      if (effBackend === "deepseek-harness" && state.dshTransport !== "headless") {
        const acpCandidates = [detected?.displayPath, detected?.binPath, "dsh", spec && spec.command || detected?.exePath].filter(Boolean);
        let acpCheck = { installed: false };
        let acpCmd = "";
        for (const cand of acpCandidates) {
          const chk = isDshAcpInstalled(cand);
          if (chk.installed) {
            acpCheck = chk;
            acpCmd = cand;
            break;
          }
        }
        if (acpCheck.installed) {
          const ac = new AbortController();
          runningProcs.set(jobId, { abortController: ac, pid: 0, job });
          emitChanged(true);
          (async () => {
            const acpRes = await runDshAcpTurn({
              cwd: resolvedCwd,
              prompt: composedPrompt,
              permission: effPerm,
              sessionId: effectiveSessionId || "",
              model: makeModelKey(effProvider, effModel),
              reasoningEffort: effReasoningEffort,
              dshCommand: acpCmd,
              dshHome: detected?.dshHome || void 0,
              dataDir: join(configDir, "dsh-acp"),
              additionalDirectories: Array.isArray(extraDirs) ? extraDirs : [],
              timeoutMs: effTimeoutMs,
              // 0 = no total timeout; only the idle watchdog below applies
              idleTimeoutMs: ACP_IDLE_TIMEOUT_MS,
              signal: ac.signal,
              onSessionCreated: (sid) => {
                if (!sid) return;
                job.sessionId = sid;
                if (!activeSessionIds.has(sid)) activeSessionIds.add(sid);
                job.phase = "session_ready";
                pushJobEvent(job, "status", "DSH ACP \u4F1A\u8BDD\u5C31\u7EEA", sid);
                emitChanged(false);
              },
              onText: (chunk) => {
                if (!chunk) return;
                accumulatedText += String(chunk);
                job.phase = "responding";
                pushJobEvent(job, "text", "\u751F\u6210\u56DE\u590D", String(chunk));
                emitChanged(false);
              },
              onThought: (chunk) => {
                if (!chunk) return;
                job.phase = "thinking";
                if (job.reasoningEffort === "standard") job.reasoningEffort = "deep";
                pushJobEvent(job, "thinking", `\u601D\u8003\u4E2D (Step ${job.step || 1})`, String(chunk));
                emitChanged(false);
              },
              onToolCall: (info) => {
                toolCallCount += 1;
                job.step = Math.max(Number(job.step) || 0, toolCallCount);
                job.phase = `tool:${info?.title || "call"}`;
                const argPreview = info?.rawInput ? JSON.stringify(info.rawInput).slice(0, 220) : "";
                pushJobEvent(job, "tool_call", `\u8C03\u7528\u5DE5\u5177 ${info?.title || ""}`, argPreview);
                emitChanged(false);
              },
              onToolResult: (callId, status, preview) => {
                const okStr = status === "completed" ? "\u5B8C\u6210" : String(status || "");
                pushJobEvent(job, "tool_result", `\u5DE5\u5177\u8FD4\u56DE (${okStr})`, String(preview || "").slice(0, 220));
                emitChanged(false);
              },
              onUsage: (u) => {
                if (!u) return;
                job.usage.inputTokens = Number(u.inputTokens) || 0;
                job.usage.outputTokens = Number(u.outputTokens) || 0;
                job.usage.cacheReadTokens = Number(u.cachedInputTokens) || 0;
                job.usage.totalTokens = Number(u.totalTokens) || 0;
                emitChanged(false);
              }
            });
            if (settled) return;
            if (job.status === "aborted") {
              finish("aborted", job.error || "\u7528\u6237\u624B\u52A8\u4E2D\u6B62");
              return;
            }
            if (acpRes?.sessionId) job.sessionId = acpRes.sessionId;
            if (acpRes?.usage) {
              job.usage.inputTokens = Number(acpRes.usage.inputTokens) || job.usage.inputTokens || 0;
              job.usage.outputTokens = Number(acpRes.usage.outputTokens) || job.usage.outputTokens || 0;
              job.usage.cacheReadTokens = Number(acpRes.usage.cachedInputTokens) || job.usage.cacheReadTokens || 0;
              job.usage.totalTokens = Number(acpRes.usage.totalTokens) || job.usage.totalTokens || 0;
            }
            if (acpRes?.ok) {
              if (acpRes.outputText) job.finalText = redactSecrets(acpRes.outputText, allSecretsToRedact());
              else if (accumulatedText.trim()) job.finalText = redactSecrets(accumulatedText.trim(), allSecretsToRedact());
              if (acpRes.model) job.modelName = job.modelName || acpRes.model;
              const cPct = computeCacheHitPct(job.usage);
              pushJobEvent(job, "status", "\u6267\u884C\u5B8C\u6210", `\u603B\u8BA1 ${job.usage.totalTokens} tok (\u8F93\u5165\u7F13\u5B58 ${cPct}% \xB7 ${job.usage.cacheReadTokens}/${computePromptTokens(job.usage)})`);
              finish("completed");
            } else if (acpRes?.timedOut) {
              pushJobEvent(job, "error", "\u6267\u884C\u8D85\u65F6\uFF0C\u5DF2\u81EA\u52A8\u4E2D\u6B62", acpRes.error || "");
              finish("timeout", acpRes.error || `\u5916\u90E8\u5B50\u4EE3\u7406\u6267\u884C\u8D85\u65F6\uFF08>${Math.round(effTimeoutMs / 1e3)}s\uFF09`);
            } else if (acpRes?.aborted) {
              finish("aborted", acpRes.error || job.error || "\u7528\u6237\u624B\u52A8\u4E2D\u6B62");
            } else {
              const acpErr = acpRes?.error || "DSH ACP \u6267\u884C\u5931\u8D25";
              job.error = redactSecrets(acpErr, allSecretsToRedact());
              pushJobEvent(job, "error", "DSH ACP \u6267\u884C\u5931\u8D25", job.error);
              finish("error", job.error);
            }
          })().catch((err) => {
            if (settled) return;
            const msg = err?.message || String(err);
            if (job.status === "aborted") {
              finish("aborted", job.error || "\u7528\u6237\u624B\u52A8\u4E2D\u6B62");
              return;
            }
            pushJobEvent(job, "error", "DSH ACP \u5F02\u5E38", msg);
            finish("error", msg);
          });
          return;
        }
      }
      if (effBackend === "codex-cli") {
        try {
          child = spawn(spec.command, spec.args, {
            cwd: resolvedCwd,
            env: spec.env,
            shell: spec.shell,
            windowsHide: spec.windowsHide,
            detached: process.platform !== "win32",
            stdio: ["pipe", "pipe", "pipe"]
          });
        } catch (err) {
          pushJobEvent(job, "error", "\u542F\u52A8\u5931\u8D25", err.message);
          finish("error", `\u65E0\u6CD5\u542F\u52A8 codex \u8FDB\u7A0B\uFF1A${err.message}`);
          return;
        }
        job.pid = child.pid || 0;
        runningProcs.set(jobId, { child, pid: child.pid || 0, job });
        emitChanged(true);
        if (effTimeoutMs > 0) {
          killTimer = setTimeout(() => {
            if (settled) return;
            const sidHint = job.sessionId ? `\uFF08\u5DF2\u4FDD\u7559 Codex \u4F1A\u8BDD session_id=${job.sessionId}\uFF09` : "";
            pushJobEvent(job, "error", "\u6267\u884C\u8D85\u65F6\uFF0C\u5DF2\u81EA\u52A8\u4E2D\u6B62", `\u8D85\u8FC7 ${Math.round(effTimeoutMs / 1e3)} \u79D2${sidHint}`);
            killProcessTree(child.pid);
            finish("timeout", `Codex CLI \u5B50\u4EE3\u7406\u6267\u884C\u8D85\u65F6\uFF08>${Math.round(effTimeoutMs / 1e3)}s\uFF09${sidHint}`);
          }, effTimeoutMs);
          killTimer.unref?.();
        }
        const handleCodexLine = (line) => {
          const ev = parseCodexJsonLine(line);
          if (!ev) return;
          if (ev.type === "thread.started" && ev.thread_id) {
            job.sessionId = String(ev.thread_id);
            activeSessionIds.add(job.sessionId);
            job.phase = "session_ready";
          } else if (ev.type === "turn.started") {
            job.step += 1;
            job.phase = "thinking";
          } else if (ev.type === "item.started" && ev.item) {
            const it = ev.item;
            if (it.type === "command_execution") {
              job.phase = "tool:shell";
              pushJobEvent(job, "tool_call", "\u8C03\u7528\u5DE5\u5177 shell", String(it.command || "").slice(0, 220));
            } else if (it.type === "mcp_tool_call") {
              job.phase = `tool:${it.tool || "mcp"}`;
              pushJobEvent(job, "tool_call", `\u8C03\u7528\u5DE5\u5177 ${it.tool || "mcp"}`, JSON.stringify(it.arguments || "").slice(0, 220));
            }
          } else if (ev.type === "item.completed" && ev.item) {
            const it = ev.item;
            if (it.type === "reasoning" && it.text) {
              pushJobEvent(job, "thinking", `\u601D\u8003\u4E2D (Step ${job.step || 1})`, it.text);
            } else if (it.type === "command_execution") {
              const okStr = it.exit_code === 0 ? "\u5B8C\u6210" : `exit ${it.exit_code ?? "?"}`;
              pushJobEvent(job, "tool_result", `\u5DE5\u5177\u8FD4\u56DE (${okStr})`, String(it.aggregated_output || "").slice(0, 220));
            } else if (it.type === "file_change") {
              const changes = Array.isArray(it.changes) ? it.changes : [];
              for (const ch of changes) {
                if (ch?.path) recordedFiles.add(String(ch.path));
              }
              pushJobEvent(job, "tool_result", "\u6587\u4EF6\u5DF2\u4FEE\u6539", changes.map((c) => c.path).filter(Boolean).join(", "));
            } else if (it.type === "agent_message" && it.text) {
              accumulatedText = String(it.text);
              job.finalText = redactSecrets(accumulatedText, allSecretsToRedact());
              job.phase = "responding";
              pushJobEvent(job, "text", "\u751F\u6210\u56DE\u590D", accumulatedText);
            } else if (it.type === "error" && it.message) {
              const errMsg = redactSecrets(String(it.message), allSecretsToRedact());
              if (/^(?:Reconnecting\.\.\.|Falling back from WebSockets)/i.test(errMsg)) {
                pushJobEvent(job, "status", "Codex \u7F51\u7EDC\u91CD\u8FDE", errMsg);
              } else {
                job.error = errMsg;
                pushJobEvent(job, "error", "Codex \u62A5\u9519", job.error);
              }
            }
          } else if (ev.type === "turn.completed") {
            sawFinal = true;
            job.error = "";
            if (ev.usage && typeof ev.usage === "object") {
              const cached = Number(ev.usage.cached_input_tokens) || 0;
              const inRaw = Number(ev.usage.input_tokens) || 0;
              const outTok = Number(ev.usage.output_tokens) || 0;
              job.usage.inputTokens += Math.max(0, inRaw - cached);
              job.usage.cacheReadTokens += cached;
              job.usage.outputTokens += outTok;
              job.usage.totalTokens += inRaw + outTok;
            }
          } else if (ev.type === "turn.failed" || ev.type === "error") {
            const msg = redactSecrets(String(ev.error?.message || ev.message || "Codex \u6267\u884C\u5931\u8D25"), allSecretsToRedact());
            if (ev.type === "error" && /^Reconnecting\.\.\.|Falling back from WebSockets/i.test(msg)) {
              pushJobEvent(job, "status", "Codex \u7F51\u7EDC\u91CD\u8FDE", msg);
            } else {
              job.error = msg;
              pushJobEvent(job, "error", "Codex \u5931\u8D25", job.error);
            }
          }
          emitChanged(false);
        };
        const codexStdoutDec = new StringDecoder("utf8");
        child.stdout?.on("data", (chunk) => {
          stdoutBuf += codexStdoutDec.write(chunk);
          let idx;
          while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
            const line = stdoutBuf.slice(0, idx);
            stdoutBuf = stdoutBuf.slice(idx + 1);
            handleCodexLine(line);
          }
        });
        child.stderr?.on("data", (chunk) => {
          const txt = chunk.toString("utf8");
          stderrBuf = (stderrBuf + txt).slice(-4e3);
          const cleaned = redactSecrets(txt.trim(), allSecretsToRedact());
          if (cleaned && /error|failed|unauthorized|401|403|429|limit|login/i.test(cleaned)) {
            pushJobEvent(job, "stderr", "Codex \u8BCA\u65AD", cleaned);
            emitChanged(false);
          }
        });
        child.on("error", (err) => {
          pushJobEvent(job, "error", "Codex \u8FDB\u7A0B\u5F02\u5E38", err.message);
          finish("error", err.message);
        });
        child.on("close", (code) => {
          stdoutBuf += codexStdoutDec.end();
          if (stdoutBuf.trim()) handleCodexLine(stdoutBuf.trim());
          if (settled) return;
          if (job.status === "aborted") {
            finish("aborted", job.error || "\u7528\u6237\u624B\u52A8\u4E2D\u6B62");
            return;
          }
          if ((code === 0 || sawFinal) && !job.error) {
            const cPct = computeCacheHitPct(job.usage);
            pushJobEvent(job, "status", "\u6267\u884C\u5B8C\u6210", `\u603B\u8BA1 ${job.usage.totalTokens} tok (\u8F93\u5165\u7F13\u5B58 ${cPct}% \xB7 ${job.usage.cacheReadTokens}/${computePromptTokens(job.usage)})`);
            finish("completed");
          } else {
            const fallbackErr = job.error || redactSecrets(stderrBuf.trim().split(/\r?\n/).slice(-3).join(" | "), allSecretsToRedact()) || `Codex \u5F02\u5E38\u9000\u51FA (exit ${code})`;
            pushJobEvent(job, "error", `\u5931\u8D25 (exit ${code})`, fallbackErr);
            finish("error", fallbackErr);
          }
        });
        try {
          child.stdin?.write(composedPrompt, "utf8");
          child.stdin?.end();
        } catch {
        }
        return;
      }
      try {
        child = spawn(spec.command, spec.args, {
          cwd: resolvedCwd,
          env: spec.env,
          shell: spec.shell,
          windowsHide: spec.windowsHide,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"]
        });
      } catch (err) {
        pushJobEvent(job, "error", "\u542F\u52A8\u5931\u8D25", err.message);
        finish("error", `\u65E0\u6CD5\u542F\u52A8 dsh \u8FDB\u7A0B\uFF1A${err.message}`);
        return;
      }
      job.pid = child.pid || 0;
      runningProcs.set(jobId, { child, pid: child.pid || 0, job });
      emitChanged(true);
      if (!effIsPing && timeoutPlan.canAutoFinalize) {
        softTimer = setTimeout(() => {
          if (settled || finalizing) return;
          if (job.sessionId && job.step >= 2) {
            startAutoFinalize(`\u63A2\u7D22\u8017\u65F6\u8FBE ${Math.round(timeoutPlan.softTimeoutMs / 1e3)}s \u8F6F\u9884\u7B97`);
          }
        }, timeoutPlan.softTimeoutMs);
        softTimer.unref?.();
      }
      if (effTimeoutMs > 0) {
        killTimer = setTimeout(() => {
          if (settled || finalizing) return;
          const sidHint = job.sessionId ? `\uFF08\u5DF2\u4FDD\u7559\u70ED\u4F1A\u8BDD session_id=${job.sessionId}\uFF0C\u53EF\u76F4\u63A5\u7EED\u63A5\u8FFD\u95EE\u6C47\u603B\uFF09` : "";
          pushJobEvent(job, "error", "\u6267\u884C\u8D85\u65F6\uFF0C\u5DF2\u81EA\u52A8\u4E2D\u6B62", `\u8D85\u8FC7 ${Math.round(effTimeoutMs / 1e3)} \u79D2${sidHint}`);
          killProcessTree(child.pid);
          finish("timeout", `\u5916\u90E8\u5B50\u4EE3\u7406\u6267\u884C\u8D85\u65F6\uFF08>${Math.round(effTimeoutMs / 1e3)}s\uFF09\uFF0C\u5DF2\u5F3A\u6740\u8FDB\u7A0B\u6811${sidHint}`);
        }, effTimeoutMs);
        killTimer.unref?.();
      }
      const handleLine = (line) => {
        if (finalizing) return;
        const ev = parseDshJsonLine(line);
        if (!ev) return;
        if (ev.type === "session" && ev.sessionId) {
          job.sessionId = String(ev.sessionId);
          job.phase = "session_ready";
        } else if (ev.type === "status") {
          if (ev.phase) job.phase = String(ev.phase);
          if (Number.isInteger(ev.step)) job.step = ev.step;
          if (ev.usage && typeof ev.usage === "object") {
            job.usage.inputTokens += Number(ev.usage.inputTokens) || 0;
            job.usage.outputTokens += Number(ev.usage.outputTokens) || 0;
            job.usage.cacheReadTokens += Number(ev.usage.cacheReadTokens) || 0;
            job.usage.cacheWriteTokens += Number(ev.usage.cacheWriteTokens) || 0;
            job.usage.totalTokens += Number(ev.usage.totalTokens) || 0;
          }
          if (ev.reason?.kind === "error" && ev.reason?.error?.message) {
            job.error = redactSecrets(ev.reason.error.message, [savedKey]);
            pushJobEvent(job, "error", `\u8FD0\u884C\u62A5\u9519 (${ev.reason.error.code || "ERROR"})`, job.error);
          }
        } else if (ev.type === "thinking" && ev.text) {
          job.phase = "thinking";
          if (job.reasoningEffort === "standard") job.reasoningEffort = "deep";
          pushJobEvent(job, "thinking", `\u601D\u8003\u4E2D (Step ${job.step || 1})`, ev.text);
        } else if (ev.type === "tool_call") {
          toolCallCount += 1;
          job.phase = `tool:${ev.tool || "call"}`;
          const argPreview = ev.input ? JSON.stringify(ev.input).slice(0, 220) : "";
          pushJobEvent(job, "tool_call", `\u8C03\u7528\u5DE5\u5177 ${ev.tool || ""}`, argPreview);
        } else if (ev.type === "tool_result") {
          const okStr = ev.status === "completed" ? "\u5B8C\u6210" : String(ev.status || "");
          pushJobEvent(job, "tool_result", `\u5DE5\u5177\u8FD4\u56DE (${okStr})`, String(ev.result || "").slice(0, 220));
          if (!effIsPing && timeoutPlan.canAutoFinalize && job.sessionId && job.step >= timeoutPlan.maxExplorationSteps && toolCallCount >= timeoutPlan.maxExplorationSteps && Date.now() - job.startedAt >= 6e4) {
            startAutoFinalize(`\u5DF2\u8FBE\u63A2\u7D22\u6B65\u6570\u4E0A\u9650 (${job.step} \u6B65)`);
            return;
          }
        } else if (ev.type === "text" && ev.text) {
          accumulatedText += String(ev.text);
          job.phase = "responding";
          pushJobEvent(job, "text", "\u751F\u6210\u56DE\u590D", String(ev.text));
        } else if (ev.type === "final") {
          sawFinal = true;
          if (ev.sessionId) job.sessionId = String(ev.sessionId);
          if (typeof ev.text === "string" && ev.text.length > 0) {
            job.finalText = redactSecrets(ev.text, [savedKey]);
          }
          if (ev.reason?.kind === "error" && ev.reason?.error?.message) {
            job.error = redactSecrets(ev.reason.error.message, [savedKey]);
          }
          finalExitTimer = setTimeout(() => {
            if (!settled && !finalizing) {
              const okFinal = ev.reason?.kind !== "error" && !job.error;
              if (okFinal) {
                const cPct = computeCacheHitPct(job.usage);
                pushJobEvent(job, "status", "\u6267\u884C\u5B8C\u6210", `\u603B\u8BA1 ${job.usage.totalTokens} tok (\u8F93\u5165\u7F13\u5B58 ${cPct}% \xB7 ${job.usage.cacheReadTokens}/${computePromptTokens(job.usage)})`);
                finish("completed");
              } else {
                finish("error", job.error || "\u6267\u884C\u8FD4\u56DE\u9519\u8BEF");
              }
              killProcessTree(child.pid);
            }
          }, 400);
          finalExitTimer.unref?.();
        }
        emitChanged(false);
      };
      const dshStdoutDec = new StringDecoder("utf8");
      child.stdout?.on("data", (chunk) => {
        if (finalizing) return;
        stdoutBuf += dshStdoutDec.write(chunk);
        let idx;
        while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          handleLine(line);
        }
      });
      child.stderr?.on("data", (chunk) => {
        if (finalizing) return;
        const txt = chunk.toString("utf8");
        stderrBuf = (stderrBuf + txt).slice(-4e3);
        const cleaned = redactSecrets(txt.trim(), [savedKey]);
        if (cleaned && /MISSING_CREDENTIAL|AUTH:|UNKNOWN_MODEL|INVALID_REQUEST|error|failed/i.test(cleaned)) {
          pushJobEvent(job, "stderr", "\u8BCA\u65AD\u4FE1\u606F", cleaned);
          emitChanged(false);
        }
      });
      child.on("error", (err) => {
        if (finalizing) return;
        pushJobEvent(job, "error", "\u8FDB\u7A0B\u5F02\u5E38", err.message);
        finish("error", err.message);
      });
      child.on("close", (code) => {
        if (finalizing) return;
        stdoutBuf += dshStdoutDec.end();
        if (stdoutBuf.trim()) handleLine(stdoutBuf.trim());
        if (settled || finalizing) return;
        if (job.status === "aborted") {
          finish("aborted", job.error || "\u7528\u6237\u624B\u52A8\u4E2D\u6B62");
          return;
        }
        if ((code === 0 || sawFinal) && !job.error) {
          const cPct = computeCacheHitPct(job.usage);
          pushJobEvent(job, "status", "\u6267\u884C\u5B8C\u6210", `\u603B\u8BA1 ${job.usage.totalTokens} tok (\u8F93\u5165\u7F13\u5B58 ${cPct}% \xB7 ${job.usage.cacheReadTokens}/${computePromptTokens(job.usage)})`);
          finish("completed");
        } else {
          const fallbackErr = job.error || redactSecrets(stderrBuf.trim().split(/\r?\n/).slice(-3).join(" | "), [savedKey]) || `\u8FDB\u7A0B\u5F02\u5E38\u9000\u51FA (exit ${code})`;
          pushJobEvent(job, "error", `\u5931\u8D25 (exit ${code})`, fallbackErr);
          finish("error", fallbackErr);
        }
      });
      try {
        child.stdin?.write(composedPrompt, "utf8");
        child.stdin?.end();
      } catch {
      }
    });
    if (isAsync) {
      return { ok: true, async: true, job: formatJobSummary(job) };
    }
    const effectiveSyncWaitMs = Number(syncWaitMs) > 0 ? timeoutPlan.totalMs > 0 ? Math.min(timeoutPlan.totalMs, Math.round(Number(syncWaitMs))) : Math.round(Number(syncWaitMs)) : 0;
    const finalSnap = effectiveSyncWaitMs > 0 ? await Promise.race([
      completionPromise,
      new Promise((resolvePromise) => {
        const t = setTimeout(() => resolvePromise(null), effectiveSyncWaitMs);
        t.unref?.();
      })
    ]) : await completionPromise;
    if (!finalSnap) {
      pushJobEvent(
        job,
        "status",
        `\u540C\u6B65\u7B49\u5F85\u5DF2\u4E8E ${Math.round(effectiveSyncWaitMs / 1e3)}s \u5B89\u5168\u8FD4\u56DE\uFF08\u9632\u5BBF\u4E3B 180s MCP \u8D85\u65F6\uFF09`,
        `\u4EFB\u52A1\u4ECD\u5728\u540E\u53F0\u8FD0\u884C\uFF0C\u8BF7\u8C03\u7528 dsh_status(job_id="${job.jobId}", wait_seconds=60) \u56DE\u6536\u6700\u7EC8\u7ED3\u679C\uFF0C\u4E0D\u8981\u91CD\u8BD5 dsh_run`
      );
      emitChanged(false);
      return {
        ok: true,
        stillRunning: true,
        job: formatJobSummary(job),
        error: ""
      };
    }
    return {
      ok: finalSnap.status === "completed",
      job: finalSnap,
      error: finalSnap.error || ""
    };
  };
  const stopJob = (jobId) => {
    const id = String(jobId || "").trim();
    const rec = runningProcs.get(id);
    if (!rec) {
      const existing = jobs.get(id);
      if (existing) return { ok: true, alreadyEnded: true, job: formatJobSummary(existing) };
      return { ok: false, error: "\u672A\u627E\u5230\u6B63\u5728\u8FD0\u884C\u7684\u4EFB\u52A1" };
    }
    rec.job.status = "aborted";
    rec.job.error = "\u7528\u6237\u5DF2\u624B\u52A8\u4E2D\u6B62\u8BE5\u5916\u90E8\u5B50\u4EE3\u7406\u4EFB\u52A1";
    pushJobEvent(rec.job, "error", "\u7528\u6237\u624B\u52A8\u4E2D\u6B62", rec.abortController ? "\u6B63\u5728\u4E2D\u6B62\u7F51\u7EDC\u8BF7\u6C42\u4E0E\u5DE5\u5177\u5FAA\u73AF..." : "\u6B63\u5728\u7EC8\u6B62\u5B50\u8FDB\u7A0B\u6811...");
    if (rec.abortController) {
      try {
        rec.abortController.abort(new Error("\u7528\u6237\u5DF2\u624B\u52A8\u4E2D\u6B62\u8BE5\u5916\u90E8\u5B50\u4EE3\u7406\u4EFB\u52A1"));
      } catch {
      }
    }
    if (rec.pid) killProcessTree(rec.pid);
    emitChanged(true);
    return { ok: true, stopped: true, job: formatJobSummary(rec.job) };
  };
  const stopAllJobs = () => {
    for (const id of [...batches.keys()]) {
      try {
        stopBatch(id);
      } catch {
      }
    }
    const ids = [...runningProcs.keys()];
    for (const id of ids) stopJob(id);
    return { ok: true, stoppedCount: ids.length };
  };
  const ping = async ({ provider = "", model = "", modelKey = "", authMode = "" } = {}) => {
    const started = Date.now();
    const res = await runTask({
      task: "Reply with ONLY the single word PONG and do not call any tools.",
      role: "\u8FDE\u901A\u6027\u6D4B\u8BD5",
      // Ping is only a connectivity probe; it must mirror the user's configured
      // ceiling instead of hardcoding read-only and making the panel look locked down.
      permissionMode: readExtSubagentState(statePath).permissionMode,
      provider,
      model,
      modelKey,
      authMode,
      fromPanel: true,
      isPing: true,
      newSession: true,
      timeoutSec: 45
    });
    const ok = Boolean(res.ok && /\bPONG\b/i.test(res.job?.finalText || ""));
    lastPingResult = {
      ok,
      at: Date.now(),
      latencyMs: Date.now() - started,
      provider: res.job?.provider || provider || "",
      model: res.job?.model || model || "",
      modelName: res.job?.modelName || res.job?.model || "",
      isFreeModel: Boolean(res.job?.isFreeModel),
      sessionId: res.job?.sessionId || "",
      reply: (res.job?.finalText || "").slice(0, 80),
      error: ok ? "" : res.error || res.job?.error || "\u672A\u6536\u5230 PONG \u56DE\u590D"
    };
    emitChanged(true);
    return lastPingResult;
  };
  const launchDesktopApp = () => {
    const detected = detect({ force: true });
    if (detected.exePath && existsSync(detected.exePath)) {
      try {
        const child = spawn(detected.exePath, [], {
          detached: true,
          stdio: "ignore",
          windowsHide: false
        });
        child.unref?.();
        return { ok: true, message: "\u5DF2\u5524\u8D77 DeepSeek Harness \u684C\u9762\u7248\uFF0C\u767B\u5F55\u540E\u8FD4\u56DE\u672C\u9762\u677F\u70B9\u51FB\u300C\u91CD\u65B0\u626B\u63CF\u300D\u4E0E\u300C\u6D4B\u8BD5\u8FDE\u901A\u300D\u5373\u53EF" };
      } catch (err) {
        return { ok: false, error: `\u542F\u52A8 DeepSeek Harness \u5931\u8D25\uFF1A${err.message}` };
      }
    }
    return { ok: false, error: "\u672A\u5728\u672C\u673A\u68C0\u6D4B\u5230 DeepSeek Harness \u684C\u9762\u7A0B\u5E8F\uFF0C\u8BF7\u5148\u5B89\u88C5\u6216\u624B\u52A8\u6307\u5B9A\u8DEF\u5F84" };
  };
  const listJobs = ({ conversationId = "", limit = 15 } = {}) => {
    const cid = String(conversationId || "").trim();
    const all = [...jobs.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const filtered = cid ? all.filter((j) => !j.conversationId || j.conversationId === cid) : all;
    return filtered.slice(0, Math.max(1, Math.min(30, Number(limit) || 15))).map(formatJobSummary);
  };
  const clearFinishedJobs = (conversationId = "") => {
    const cid = String(conversationId || "").trim();
    for (const [id, job] of jobs.entries()) {
      if (job.status === "running") continue;
      if (!cid || job.conversationId === cid) jobs.delete(id);
    }
    persistHistory();
    emitChanged(true);
    return { ok: true };
  };
  const MAX_BATCH_HISTORY = 20;
  const batches = /* @__PURE__ */ new Map();
  const isTerminalJobStatus = (status) => Boolean(status) && status !== "running" && status !== "queued";
  const formatBatchMember = (member, { includeResults = false, maxOutputChars = 2500 } = {}) => {
    const live = jobs.get(member.jobId);
    const job = live || member.summary || null;
    const status = job?.status || member.status || "queued";
    const durMs = job ? Number(job.durationMs) || (job.endedAt || Date.now()) - (job.startedAt || Date.now()) : 0;
    const out = {
      index: member.index,
      job_id: member.jobId,
      status,
      task_preview: member.taskPreview || job?.taskPreview || "",
      role: job?.role || member.role || "",
      role_id: job?.roleId || member.roleId || "",
      session_id: job?.sessionId || "",
      model: job ? `${job.provider ? job.provider + "::" : ""}${job.model || ""}` : "",
      permission: job?.permissionMode || "",
      duration_s: Number((durMs / 1e3).toFixed(1)),
      prompt_tokens: job ? computePromptTokens(job.usage) : 0,
      cache_read: job?.usage?.cacheReadTokens || 0,
      input_cache_hit_pct: job ? computeCacheHitPct(job.usage) : 0,
      output_tokens: job?.usage?.outputTokens || 0,
      error: member.error || job?.error || ""
    };
    if (includeResults && isTerminalJobStatus(status) && job?.finalText) {
      const text = String(job.finalText);
      const cap = Math.max(200, Math.min(12e3, Number(maxOutputChars) || 2500));
      out.result = text.length > cap ? text.slice(0, cap) + `
...[trimmed ${text.length - cap} chars]` : text;
    }
    return out;
  };
  const formatBatchSummary = (batch) => {
    const members = batch.members.map((m) => formatBatchMember(m));
    const running = members.filter((m) => m.status === "running").length;
    const queued = members.filter((m) => m.status === "queued").length;
    const completed = members.filter((m) => m.status === "completed").length;
    const failed = members.filter((m) => ["failed", "timeout", "error", "aborted"].includes(m.status)).length;
    const done = running === 0 && queued === 0;
    return {
      batch_id: batch.batchId,
      status: batch.stopped ? "aborted" : done ? "completed" : "running",
      until: batch.until,
      limit: batch.limit,
      total: batch.total,
      running,
      queued,
      completed,
      failed,
      created_at: batch.createdAt,
      members
    };
  };
  const waitForBatch = async ({ batchId = "", jobIds = [], until = "", waitMs = 0, includeResults = false, maxOutputChars = 0 } = {}) => {
    const id = String(batchId || "").trim();
    const batch = id ? batches.get(id) : null;
    if (id && !batch) return { ok: false, code: "batch-not-found", error: `\u672A\u627E\u5230\u6279\u6B21 ${id}` };
    const ids = Array.isArray(jobIds) ? jobIds.map((x) => String(x || "").trim()).filter(Boolean) : [];
    let members = [];
    if (batch) {
      members = batch.members.map((m) => ({ ...m }));
    } else if (ids.length) {
      members = ids.map((jid, index) => {
        const job = jobs.get(jid);
        return {
          index,
          jobId: jid,
          role: job?.role || "",
          roleId: job?.roleId || "",
          taskPreview: job?.taskPreview || "",
          status: job?.status || "missing",
          error: job ? "" : "\u672A\u627E\u5230\u4EFB\u52A1",
          summary: job ? formatJobSummary(job) : null
        };
      });
    } else {
      return { ok: false, code: "members-required", error: "\u9700\u8981 batch_id \u6216 job_ids" };
    }
    const effUntil = until === "any" ? "any" : until === "all" ? "all" : batch?.until === "any" ? "any" : "all";
    const statusOf = (m) => jobs.get(m.jobId)?.status || m.status || "queued";
    const check = () => {
      const statuses = members.map(statusOf);
      const doneCount = statuses.filter(isTerminalJobStatus).length;
      const reached = effUntil === "any" ? doneCount >= 1 : doneCount === members.length;
      return { reached, statuses, doneCount };
    };
    const effWaitMs = Math.max(0, Math.min(12e4, Number(waitMs) || 0));
    const started = Date.now();
    let st = check();
    while (!st.reached && effWaitMs > 0 && Date.now() - started < effWaitMs) {
      await new Promise((r) => setTimeout(r, 120));
      st = check();
    }
    const timedOut = !st.reached && effWaitMs > 0;
    const detail = members.map((m) => formatBatchMember(m, { includeResults, maxOutputChars }));
    const pending = st.statuses.filter((s) => s === "running" || s === "queued").length;
    const failed = st.statuses.filter((s) => ["failed", "timeout", "error", "aborted"].includes(s)).length;
    if (st.reached && batch?.batchId) {
      try {
        markBatchAcked({ dataDir: configDir, batchId: batch.batchId });
      } catch {
      }
    }
    return {
      ok: true,
      batch_id: batch?.batchId || "",
      until: effUntil,
      reached: st.reached,
      timed_out: timedOut,
      elapsed_ms: Date.now() - started,
      total: members.length,
      done: st.doneCount,
      pending,
      failed,
      members: detail
    };
  };
  const stopBatch = (batchId) => {
    const id = String(batchId || "").trim();
    const batch = batches.get(id);
    if (!batch) return { ok: false, error: `\u672A\u627E\u5230\u6279\u6B21 ${id}` };
    batch.stopped = true;
    try {
      suppressBatchesForShutdown({ dataDir: configDir, batchIds: [id] });
    } catch {
    }
    let stopped = 0;
    for (const m of batch.members) {
      const job = jobs.get(m.jobId);
      if (job?.status === "running") {
        stopJob(m.jobId);
        stopped++;
      } else if (m.status === "queued") {
        m.status = "aborted";
        m.error = m.error || "\u6279\u6B21\u5DF2\u4E2D\u6B62";
      }
    }
    emitChanged(true);
    return { ok: true, batch_id: id, stopped, ...formatBatchSummary(batch) };
  };
  const runFanout = async ({
    tasks = [],
    defaults = {},
    conversationId = "",
    maxConcurrent = 0,
    until = "all",
    waitMs = 0,
    includeResults = false,
    maxOutputChars = 0,
    fromPanel = false
  } = {}) => {
    const state = readExtSubagentState(statePath);
    const targetConvId = String(conversationId || state.activeConversationId || "").trim();
    if (!fromPanel && !isExtSubagentEffective(state, targetConvId)) {
      return { ok: false, disabled: true, error: "\u5916\u90E8\u5B50\u4EE3\u7406\u5F00\u5173\u5F53\u524D\u5DF2\u5173\u95ED\uFF0C\u8BF7\u4EC5\u4F7F\u7528 Antigravity \u5185\u7F6E\u5B50\u4EE3\u7406 (invoke_subagent) \u6216\u539F\u751F\u5DE5\u5177\u3002" };
    }
    const normalized = normalizeFanoutTasks(tasks, defaults);
    if (!normalized.ok) return normalized;
    if (!normalized.tasks.length) return { ok: false, error: "tasks \u81F3\u5C11\u9700\u8981 1 \u9879" };
    if (normalized.tasks.length > MAX_FANOUT_TASKS) return { ok: false, error: `tasks \u6700\u591A ${MAX_FANOUT_TASKS} \u9879` };
    const limit = clampFanoutConcurrency(maxConcurrent, state.maxConcurrent);
    const batchId = "batch-" + randomUUID().slice(0, 8);
    const batchUntil = until === "any" ? "any" : "all";
    const batch = {
      batchId,
      conversationId: targetConvId,
      createdAt: Date.now(),
      until: batchUntil,
      limit,
      total: normalized.tasks.length,
      stopped: false,
      members: normalized.tasks.map((taskDef, index) => ({
        index,
        jobId: "dsh-" + randomUUID().slice(0, 8),
        role: String(taskDef.role || taskDef.roleId || ""),
        roleId: String(taskDef.roleId || ""),
        taskPreview: String(taskDef.task || "").replace(/\s+/g, " ").slice(0, 120),
        status: "queued",
        error: "",
        summary: null
      }))
    };
    batches.set(batchId, batch);
    if (batches.size > MAX_BATCH_HISTORY) {
      for (const [id, b] of batches) {
        if (batches.size <= MAX_BATCH_HISTORY) break;
        if (id === batchId) continue;
        if (b.members.some((m) => jobs.get(m.jobId)?.status === "running")) continue;
        batches.delete(id);
      }
    }
    emitChanged(true);
    const launchLoop = async () => {
      for (const member of batch.members) {
        if (batch.stopped) {
          member.status = "aborted";
          member.error = member.error || "\u6279\u6B21\u5DF2\u4E2D\u6B62";
          continue;
        }
        while (!batch.stopped && countRunning() >= limit) {
          await new Promise((r) => setTimeout(r, 120));
        }
        if (batch.stopped) {
          member.status = "aborted";
          member.error = member.error || "\u6279\u6B21\u5DF2\u4E2D\u6B62";
          continue;
        }
        const taskDef = normalized.tasks[member.index];
        member.status = "running";
        try {
          const res = await runTask({
            ...taskDef,
            jobId: member.jobId,
            conversationId: targetConvId,
            async: true,
            fromPanel,
            skipStagger: true
          });
          if (res?.ok && res.job) {
            member.summary = res.job;
            member.status = res.job.status || "running";
            member.error = res.job.error || "";
            if (res.job.role) member.role = res.job.role;
          } else {
            member.status = "failed";
            member.error = res?.error || "\u6D3E\u53D1\u5931\u8D25";
          }
        } catch (err) {
          member.status = "failed";
          member.error = err?.message || String(err);
        }
      }
      emitChanged(true);
    };
    void launchLoop().catch(() => {
    });
    const firstWave = Math.min(limit, batch.members.length);
    const startDeadline = Date.now() + 3e3;
    while (Date.now() < startDeadline) {
      const launched = batch.members.filter((m) => m.status !== "queued").length;
      if (launched >= firstWave || batch.members.every((m) => m.status !== "queued")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    let waitResult = null;
    const effWaitMs = Math.max(0, Math.min(12e4, Number(waitMs) || 0));
    if (effWaitMs > 0) {
      waitResult = await waitForBatch({ batchId, until: batchUntil, waitMs: effWaitMs, includeResults, maxOutputChars });
    }
    const summary = formatBatchSummary(batch);
    return {
      ok: true,
      batch_id: batchId,
      until: batchUntil,
      limit,
      total: batch.total,
      running: summary.running,
      queued: summary.queued,
      completed: summary.completed,
      failed: summary.failed,
      members: summary.members,
      ...waitResult ? { wait: waitResult } : {}
    };
  };
  const listBatches = ({ conversationId = "", limit = 10 } = {}) => {
    const cid = String(conversationId || "").trim();
    const all = [...batches.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const filtered = cid ? all.filter((b) => !b.conversationId || b.conversationId === cid) : all;
    return filtered.slice(0, Math.max(1, Math.min(30, Number(limit) || 10))).map(formatBatchSummary);
  };
  const resetStickySessions = (conversationId = "") => {
    httpSessionStore.clear();
    mutateExtSubagentState((cur) => {
      const cid = String(conversationId || cur.activeConversationId || "").trim();
      const nextConvs = { ...cur.conversations || {} };
      if (cid && nextConvs[cid]) {
        nextConvs[cid] = { ...nextConvs[cid], stickySessions: {}, lastSessionId: "" };
      } else if (!cid) {
        for (const k of Object.keys(nextConvs)) {
          nextConvs[k] = { ...nextConvs[k], stickySessions: {}, lastSessionId: "" };
        }
      }
      return { ...cur, conversations: nextConvs };
    }, statePath);
    emitChanged(true);
    return { ok: true };
  };
  const upsertApiConnection = ({
    id = "",
    name = "",
    baseUrl = "",
    apiKey = void 0,
    clearApiKey = false,
    wireApi = "auto",
    reasoningEffort = "",
    models = void 0,
    enabled = true
  } = {}) => {
    const normalizedUrl = normalizeOpenAiBaseUrl(baseUrl);
    let slug = sanitizeConnSlug(id || name, "");
    if (!slug) {
      try {
        const u = new URL(normalizedUrl);
        slug = sanitizeConnSlug(u.hostname.replace(/^www\./, ""), "");
      } catch {
      }
    }
    if (!slug) slug = `custom-${randomBytes(3).toString("hex")}`;
    const curState = readExtSubagentState(statePath);
    const existing = (curState.apiConnections || []).find((c) => c.id === slug);
    const nextModels = Array.isArray(models) ? models : existing?.models || [];
    const nextEntry = {
      id: slug,
      name: String(name || existing?.name || slug).trim().slice(0, 40) || slug,
      baseUrl: normalizedUrl,
      wireApi: ["auto", "chat", "responses"].includes(wireApi) ? wireApi : existing?.wireApi || "auto",
      reasoningEffort: ["", "none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(reasoningEffort) ? reasoningEffort : existing?.reasoningEffort || "",
      models: nextModels,
      enabled: enabled !== false
    };
    const merged = sanitizeApiConnections([
      ...(curState.apiConnections || []).filter((c) => c.id !== slug),
      nextEntry
    ]);
    if (clearApiKey) {
      saveApiConnectionKey(slug, "", configDir);
    } else if (typeof apiKey === "string" && apiKey.trim()) {
      saveApiConnectionKey(slug, apiKey.trim(), configDir);
    }
    const nextState = mutateExtSubagentState((cur) => ({ ...cur, apiConnections: merged }), statePath);
    cachedCatalog = null;
    emitChanged(true);
    return { ok: true, id: slug, connections: nextState.apiConnections };
  };
  const deleteApiConnection = (connId) => {
    const slug = sanitizeConnSlug(connId, "");
    if (!slug) return { ok: false, error: "\u65E0\u6548\u7684\u8FDE\u63A5 ID" };
    deleteApiConnectionKey(slug, configDir);
    const nextState = mutateExtSubagentState((cur) => ({
      ...cur,
      apiConnections: (cur.apiConnections || []).filter((c) => c.id !== slug)
    }), statePath);
    cachedCatalog = null;
    emitChanged(true);
    return { ok: true, id: slug, connections: nextState.apiConnections };
  };
  const discoverApiConnectionModels = async ({ connId = "", baseUrl = "", apiKey = "" } = {}) => {
    const slug = sanitizeConnSlug(connId, "");
    const curState = readExtSubagentState(statePath);
    const existing = slug ? (curState.apiConnections || []).find((c) => c.id === slug) : null;
    const effUrl = String(baseUrl || existing?.baseUrl || "").trim();
    if (!effUrl) throw new Error("\u8BF7\u5148\u586B\u5199\u6709\u6548\u7684 API Base URL");
    const effKey = String(apiKey || "").trim() || (slug ? getApiConnectionKey(slug, configDir) : "");
    const models = await discoverOpenAiModels({
      baseUrl: effUrl,
      apiKey: effKey,
      proxyUrl: getProxyUrlSafe(),
      requestJsonImpl
    });
    if (existing) {
      const updated = (curState.apiConnections || []).map((c) => c.id === slug ? { ...c, models } : c);
      mutateExtSubagentState((cur) => ({ ...cur, apiConnections: sanitizeApiConnections(updated) }), statePath);
      cachedCatalog = null;
      emitChanged(true);
    }
    return { ok: true, connId: slug, models, count: models.length };
  };
  const getSnapshot = (conversationId = "", { forceDetect = false, strictConversation = false } = {}) => {
    const state = readExtSubagentState(statePath);
    const explicitCid = String(conversationId || "").trim();
    const cid = strictConversation ? explicitCid : String(explicitCid || state.activeConversationId || "").trim();
    const toggle = getConversationToggleState(state, cid, { strictConversation });
    const detected = detect({ force: forceDetect });
    const codexDetected = detectCodex({ force: forceDetect });
    const catalog = getCatalog({ force: forceDetect });
    const effTarget = pickDefaultModelTarget(state, catalog);
    const effBackend = resolveBackendForProvider(effTarget.provider, state.backend);
    const effAllowedKeys = getEffectiveAllowedModelKeys(state, catalog);
    const apiConnectionsView = (state.apiConnections || []).map((c) => {
      const savedK = getApiConnectionKey(c.id, configDir);
      let isLocal = false;
      try {
        isLocal = isLocalOrPrivateHost(new URL(c.baseUrl).hostname);
      } catch {
      }
      return {
        ...c,
        provider: `api-${c.id}`,
        isLocal,
        hasApiKey: Boolean(savedK),
        apiKeyMasked: savedK ? maskSecret(savedK) : ""
      };
    });
    const anyApiReady = apiConnectionsView.some((c) => c.enabled !== false && (c.models || []).length > 0);
    const anyBackendReady = Boolean(detected.installed || codexDetected.installed || anyApiReady);
    const convJobs = listJobs({ conversationId: cid, limit: 12 });
    const allJobs = listJobs({ conversationId: "", limit: 16 });
    const runningJobs = allJobs.filter((j) => j.status === "running");
    const convMeta = cid && state.conversations?.[cid] ? state.conversations[cid] : null;
    const isRealJob = (j) => !j.isPing && j.role !== "\u8FDE\u901A\u6027\u6D4B\u8BD5" && (j.status === "completed" || (j.usage?.totalTokens || 0) > 0);
    const allMemJobs = [...jobs.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const strictConvJobs = cid ? allMemJobs.filter((j) => j.conversationId === cid) : allMemJobs;
    const convRealJobs = strictConvJobs.filter(isRealJob);
    const allRealJobs = allMemJobs.filter(isRealJob);
    let convRealTok = 0;
    let convRealPrompt = 0;
    let convRealCache = 0;
    for (const j of convRealJobs) {
      convRealTok += Number(j.usage?.totalTokens) || 0;
      convRealPrompt += computePromptTokens(j.usage);
      convRealCache += Number(j.usage?.cacheReadTokens) || 0;
    }
    const convUseMeta = (Number(convMeta?.totalPromptTokens) || 0) > convRealPrompt;
    const effConvPrompt = convUseMeta ? Number(convMeta.totalPromptTokens) : convRealPrompt;
    const effConvCache = convUseMeta ? Number(convMeta.totalCacheReadTokens) : convRealCache;
    const effConvTok = convUseMeta ? Number(convMeta.totalTokens) : convRealTok;
    const effConvRuns = convUseMeta ? Number(convMeta.totalRuns) : convRealJobs.length;
    const latestConvReal = convRealJobs.find((j) => computePromptTokens(j.usage) > 0);
    const convLastHitPct = latestConvReal ? computeCacheHitPct(latestConvReal.usage) : Number(convMeta?.lastCacheHitPct) || 0;
    const convHitPct = effConvPrompt > 0 ? Math.min(100, Math.round(effConvCache / effConvPrompt * 100)) : 0;
    let totRealTok = 0;
    let totRealPrompt = 0;
    let totRealCache = 0;
    for (const j of allRealJobs) {
      totRealTok += Number(j.usage?.totalTokens) || 0;
      totRealPrompt += computePromptTokens(j.usage);
      totRealCache += Number(j.usage?.cacheReadTokens) || 0;
    }
    let metaPromptAll = 0;
    let metaCacheAll = 0;
    let metaTokAll = 0;
    let metaRunsAll = 0;
    for (const c of Object.values(state.conversations || {})) {
      if (Number(c.totalPromptTokens) > 0) {
        metaPromptAll += Number(c.totalPromptTokens) || 0;
        metaCacheAll += Number(c.totalCacheReadTokens) || 0;
        metaTokAll += Number(c.totalTokens) || 0;
        metaRunsAll += Number(c.totalRuns) || 0;
      }
    }
    const totUseMeta = metaPromptAll > totRealPrompt;
    const effTotPrompt = totUseMeta ? metaPromptAll : totRealPrompt;
    const effTotCache = totUseMeta ? metaCacheAll : totRealCache;
    const effTotTok = totUseMeta ? metaTokAll : totRealTok;
    const effTotRuns = totUseMeta ? metaRunsAll : allRealJobs.length;
    const latestAllReal = allRealJobs.find((j) => computePromptTokens(j.usage) > 0);
    const totLastHitPct = latestAllReal ? computeCacheHitPct(latestAllReal.usage) : convLastHitPct;
    const totHitPct = effTotPrompt > 0 ? Math.min(100, Math.round(effTotCache / effTotPrompt * 100)) : 0;
    const nowMs = Date.now();
    const warmSessions = Object.entries(convMeta?.stickySessions || {}).map(([key, sv]) => {
      const ageMs = Math.max(0, nowMs - (Number(sv.updatedAt) || 0));
      return {
        key,
        sessionId: sv.sessionId,
        modelKey: sv.modelKey || "",
        roleId: sv.roleId || "",
        permissionMode: sv.permissionMode || "read-only",
        turns: Number(sv.turns) || 1,
        totalTokens: Number(sv.totalTokens) || 0,
        ageSec: Math.round(ageMs / 1e3),
        remainSec: Math.max(0, Math.round((STICKY_SESSION_TTL_MS - ageMs) / 1e3))
      };
    }).filter((s) => s.remainSec > 0 && s.totalTokens < STICKY_SESSION_MAX_TOKENS && s.turns < STICKY_SESSION_MAX_TURNS).sort((a, b) => a.ageSec - b.ageSec);
    return {
      ...toggle,
      sessionOverrides: { ...state.sessionOverrides || {} },
      pendingDraftOverride: getFreshDraftOverride(state),
      backend: state.backend,
      effectiveBackend: effBackend,
      backends: EXT_SUBAGENT_BACKENDS,
      routingPolicies: MODEL_ROUTING_POLICIES,
      orchestrationModes: ORCHESTRATION_MODES,
      modelRoutingPolicy: state.modelRoutingPolicy,
      orchestrationMode: state.orchestrationMode,
      autoSessionReuse: state.autoSessionReuse !== false,
      customDirective: state.customDirective || "",
      allowedModels: state.allowedModels,
      effectiveAllowedModels: effAllowedKeys,
      rolePresets: state.rolePresets,
      dshCliPath: state.dshCliPath,
      codexCliPath: state.codexCliPath,
      apiConnections: apiConnectionsView,
      apiPresets: OPENAI_API_PRESETS,
      dshAuthMode: state.dshAuthMode,
      dshProvider: effTarget.provider,
      dshModel: effTarget.model,
      dshModelKey: makeModelKey(effTarget.provider, effTarget.model),
      dshModelMeta: effTarget.meta,
      reasoningEffort: state.reasoningEffort || "",
      activeMainAgent: (() => {
        try {
          const raw = typeof getMainAgentInfo === "function" ? getMainAgentInfo(cid) : null;
          return parseMainModelLabel(typeof raw === "string" ? raw : raw?.modelName || raw?.activeModel || "");
        } catch {
          return { displayName: "", effort: "", raw: "" };
        }
      })(),
      permissionMode: state.permissionMode,
      timeoutSec: state.timeoutSec,
      maxConcurrent: state.maxConcurrent,
      cooldownSec: state.cooldownSec,
      circuitBreakers: getActiveBreakers(),
      warmSessions,
      catalog: {
        providers: catalog.providers,
        models: catalog.models,
        freeCount: catalog.freeModels.length,
        totalCount: catalog.models.length,
        desktopDefault: catalog.desktopDefault
      },
      activeWorkspacePath: convMeta?.cwd || state.activeWorkspacePath || "",
      lastSessionId: convMeta?.lastSessionId || warmSessions[0]?.sessionId || "",
      convStats: {
        runs: effConvRuns,
        pingRuns: allMemJobs.filter((j) => (!cid || !j.conversationId || j.conversationId === cid) && (j.isPing || j.role === "\u8FDE\u901A\u6027\u6D4B\u8BD5")).length,
        tokens: effConvTok,
        promptTokens: effConvPrompt,
        cacheReadTokens: effConvCache,
        cacheHitPct: convHitPct,
        lastCacheHitPct: convLastHitPct
      },
      totalStats: {
        runs: effTotRuns,
        tokens: effTotTok,
        promptTokens: effTotPrompt,
        cacheReadTokens: effTotCache,
        cacheHitPct: totHitPct,
        lastCacheHitPct: totLastHitPct
      },
      detected,
      codexDetected,
      anyBackendReady,
      lastPing: lastPingResult,
      bridgeReady: Boolean(bridgeInfo?.port),
      dshTransport: state.dshTransport || "auto",
      wakeupEnabled: state.wakeupEnabled !== false,
      wakeupCapability: getWakeupCapabilitySync(),
      batches: listBatches({ conversationId: cid, limit: 10 }),
      runningCount: runningJobs.length,
      convJobs,
      strictConvJobs: strictConvJobs.slice(0, 20).map(formatJobSummary),
      recentJobs: allJobs
    };
  };
  const startBridge = () => new Promise((resolveBridge) => {
    if (bridgeServer) {
      resolveBridge(bridgeInfo);
      return;
    }
    const token = randomBytes(24).toString("hex");
    const srv = http.createServer(async (req, res) => {
      const sendJson = (code, obj) => {
        const body = JSON.stringify(obj);
        res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
        res.end(body);
      };
      if (req.headers["x-bridge-token"] !== token) {
        sendJson(403, { ok: false, error: "Forbidden" });
        return;
      }
      let payload = {};
      if (req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks).toString("utf8");
        if (raw.trim()) {
          try {
            payload = JSON.parse(raw);
          } catch {
            sendJson(400, { ok: false, error: "Invalid JSON" });
            return;
          }
        }
      }
      const urlPath = (req.url || "").split("?")[0];
      try {
        if (urlPath === "/bridge/health") {
          sendJson(200, { ok: true, pid: process.pid, runningCount: countRunning() });
        } else if (urlPath === "/bridge/info") {
          sendJson(200, { ok: true, snapshot: getSnapshot(payload.conversationId || "") });
        } else if (urlPath === "/bridge/run") {
          const bridgePayload = !payload.fromPanel && !payload.async && !(Number(payload.syncWaitMs) > 0) ? { ...payload, syncWaitMs: MCP_SAFE_SYNC_WAIT_MS } : payload;
          const result = await runTask(bridgePayload);
          sendJson(200, result);
        } else if (urlPath === "/bridge/status") {
          const batchId = String(payload.batchId || "").trim();
          const id = String(payload.jobId || "").trim();
          const waitSec = Math.max(0, Math.min(120, Number(payload.waitSeconds) || 0));
          if (batchId) {
            const batch = batches.get(batchId);
            if (!batch) {
              sendJson(200, { ok: false, error: `\u672A\u627E\u5230\u6279\u6B21 ${batchId}` });
            } else {
              const waitRes = waitSec > 0 ? await waitForBatch({ batchId, until: payload.until || "", waitMs: waitSec * 1e3, includeResults: Boolean(payload.includeResults), maxOutputChars: Number(payload.maxOutputChars) || 0 }) : null;
              sendJson(200, { ok: true, batch: formatBatchSummary(batch), ...waitRes ? { wait: waitRes } : {} });
            }
          } else if (id) {
            const snap = waitSec > 0 ? await waitForJob(id, waitSec * 1e3) : jobs.get(id) ? formatJobSummary(jobs.get(id)) : null;
            sendJson(200, snap ? { ok: true, job: snap } : { ok: false, error: `\u672A\u627E\u5230\u4EFB\u52A1 ${id}` });
          } else {
            sendJson(200, { ok: true, jobs: listJobs({ conversationId: payload.conversationId || "", limit: 15 }), batches: listBatches({ conversationId: payload.conversationId || "", limit: 10 }) });
          }
        } else if (urlPath === "/bridge/fanout") {
          const result = await runFanout({
            tasks: payload.tasks || [],
            defaults: payload.defaults || {},
            conversationId: payload.conversationId || "",
            maxConcurrent: Number(payload.maxConcurrent) || 0,
            until: payload.until || "all",
            waitMs: Math.max(0, Math.min(12e4, Number(payload.waitMs) || 0)),
            includeResults: Boolean(payload.includeResults),
            maxOutputChars: Number(payload.maxOutputChars) || 0,
            fromPanel: Boolean(payload.fromPanel)
          });
          sendJson(200, result);
        } else if (urlPath === "/bridge/wait") {
          const result = await waitForBatch({
            batchId: payload.batchId || "",
            jobIds: Array.isArray(payload.jobIds) ? payload.jobIds : [],
            until: payload.until || "",
            waitMs: Math.max(0, Math.min(12e4, Number(payload.waitMs) || 0)),
            includeResults: Boolean(payload.includeResults),
            maxOutputChars: Number(payload.maxOutputChars) || 0
          });
          sendJson(200, result);
        } else if (urlPath === "/bridge/stop") {
          const batchId = String(payload.batchId || "").trim();
          sendJson(200, batchId ? stopBatch(batchId) : stopJob(payload.jobId || ""));
        } else if (urlPath === "/bridge/wake") {
          sendJson(200, await dispatchSidecarWake(payload));
        } else if (urlPath === "/bridge/wake/arm") {
          sendJson(200, await armBatchWakeup(payload));
        } else if (urlPath === "/bridge/reset-sessions") {
          sendJson(200, resetStickySessions(payload.conversationId || ""));
        } else {
          sendJson(404, { ok: false, error: "Not Found" });
        }
      } catch (err) {
        sendJson(500, { ok: false, error: err?.message || String(err) });
      }
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      bridgeServer = srv;
      bridgeInfo = { port: addr.port, token, pid: process.pid, updatedAt: Date.now() };
      try {
        writeJsonAtomic(bridgePath, bridgeInfo, 384);
        if (process.platform !== "win32") chmodSync(bridgePath, 384);
      } catch {
      }
      resolveBridge(bridgeInfo);
    });
    srv.on("error", () => {
      resolveBridge(null);
    });
  });
  const stopBridge = async () => {
    stopAllJobs();
    try {
      suppressBatchesForShutdown({ dataDir: configDir, sessionIds: [...jobs.keys()] });
    } catch {
    }
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    try {
      const cur = readBridgeConnection(configDir);
      if (cur && cur.pid === process.pid && existsSync(bridgePath)) unlinkSync(bridgePath);
    } catch {
    }
    if (bridgeServer) {
      await new Promise((r) => bridgeServer.close(() => r()));
      bridgeServer = null;
      bridgeInfo = null;
    }
  };
  return {
    statePath,
    syncFromSettings,
    readState: () => readExtSubagentState(statePath),
    updateState: (patch) => {
      const next = updateExtSubagentState(patch, statePath);
      if (patch && "dshCliPath" in patch) cachedDetect = null;
      if (patch && "codexCliPath" in patch) cachedCodexDetect = null;
      if (patch && ("backend" in patch || "apiConnections" in patch)) {
        cachedCatalog = null;
      }
      emitChanged(true);
      return next;
    },
    setConversationOverride: (convId, mode) => {
      const next = setConversationOverride(convId, mode, statePath);
      emitChanged(true);
      return next;
    },
    setDraftOverride: (mode) => {
      const next = setDraftOverride(mode, statePath);
      emitChanged(true);
      return next;
    },
    saveApiKey: (key) => {
      const res = saveDshApiKey(key, configDir);
      cachedDetect = null;
      emitChanged(true);
      return res;
    },
    upsertApiConnection,
    deleteApiConnection,
    discoverApiConnectionModels,
    detect,
    detectCodex,
    getCatalog,
    resetCircuitBreaker,
    resetStickySessions,
    runTask,
    runFanout,
    waitForBatch,
    stopBatch,
    listBatches,
    waitForJob,
    stopJob,
    stopAllJobs,
    ping,
    launchDesktopApp,
    listJobs,
    getConvJobCounts: () => {
      const counts = {};
      for (const j of jobs.values()) {
        if (!j?.conversationId) continue;
        if (j.isPing || j.role === "\u8FDE\u901A\u6027\u6D4B\u8BD5") continue;
        counts[j.conversationId] = (counts[j.conversationId] || 0) + 1;
      }
      return counts;
    },
    clearFinishedJobs,
    getSnapshot,
    getWakeupCapability: getWakeupCapabilitySync,
    armBatchWakeup,
    dispatchWakeupsForJob,
    startBridge,
    stopBridge
  };
}
function summarizeDshInternalTools(events) {
  const counts = /* @__PURE__ */ new Map();
  let total = 0;
  for (const ev of Array.isArray(events) ? events : []) {
    if (ev?.kind !== "tool_call") continue;
    total += 1;
    const m = /^调用工具\s+(.+)$/.exec(String(ev.title || "").trim());
    const name = (m ? m[1] : String(ev.title || "tool")).trim().slice(0, 32);
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  const summary = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => `${k}\xD7${n}`).join(", ");
  return { total, summary };
}
function fmtCompactTok(n) {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}
function buildTaskMonitorSnapshot({ mainAttr = null, dshSnapshot = null } = {}) {
  const cid = String(mainAttr?.conversationId || dshSnapshot?.conversationId || "").trim();
  const main = {
    conversationId: cid,
    title: mainAttr?.title || (cid ? cid.slice(0, 8) : "\u5F53\u524D\u4F1A\u8BDD"),
    workspace: mainAttr?.workspace || "\u5168\u5C40\u5BF9\u8BDD",
    modelName: mainAttr?.modelName || "",
    requests: Number(mainAttr?.requests) || 0,
    turns: Number(mainAttr?.turns) || 0,
    totalTokens: Number(mainAttr?.totalTokens) || 0,
    uncachedIn: Number(mainAttr?.uncachedIn) || 0,
    cachedIn: Number(mainAttr?.cachedIn) || 0,
    totalOut: Number(mainAttr?.totalOut) || 0,
    thinkTokens: Number(mainAttr?.thinkTokens) || 0,
    replyTokens: Number(mainAttr?.replyTokens) || 0,
    cacheHitPct: Number(mainAttr?.cacheHitPct) || 0,
    costUsd: Number(mainAttr?.costUsd) || 0,
    savedUsd: Number(mainAttr?.savedUsd) || 0,
    activeSec: Number(mainAttr?.activeSec) || 0,
    avgSpeed: mainAttr?.avgSpeed ?? null,
    avgTtft: mainAttr?.avgTtft ?? null,
    directToolCount: Number(mainAttr?.directToolCount) || 0,
    dshDispatchCount: Number(mainAttr?.dshDispatchCount) || 0,
    builtinSubagentCount: Number(mainAttr?.builtinSubagentCount) || 0,
    categoryCounts: {
      read: 0,
      edit: 0,
      command: 0,
      search: 0,
      builtinSubagent: 0,
      dshSubagent: 0,
      other: 0,
      ...mainAttr?.categoryCounts || {}
    }
  };
  const rawJobs = Array.isArray(dshSnapshot?.strictConvJobs) ? dshSnapshot.strictConvJobs : Array.isArray(dshSnapshot?.convJobs) ? dshSnapshot.convJobs.filter((j) => !cid || j.conversationId === cid) : [];
  const realJobs = rawJobs.filter((j) => !j.isPing && j.role !== "\u8FDE\u901A\u6027\u6D4B\u8BD5");
  let dshTotalTok = 0;
  let dshPromptTok = 0;
  let dshCacheRead = 0;
  let dshOutputTok = 0;
  let dshDurMs = 0;
  let dshAutoRuns = 0;
  let dshManualRuns = 0;
  let dshFreeRuns = 0;
  let dshInternalOps = 0;
  const modelsUsed = /* @__PURE__ */ new Set();
  const rolesUsed = /* @__PURE__ */ new Set();
  for (const j of realJobs) {
    const u = j.usage || {};
    dshTotalTok += Number(u.totalTokens) || 0;
    dshPromptTok += computePromptTokens(u);
    dshCacheRead += Number(u.cacheReadTokens) || 0;
    dshOutputTok += Number(u.outputTokens) || 0;
    dshDurMs += Math.max(0, Number(j.durationMs) || 0);
    if (j.fromPanel) dshManualRuns += 1;
    else dshAutoRuns += 1;
    if (j.isFreeModel) dshFreeRuns += 1;
    if (j.model) modelsUsed.add(`${j.provider ? j.provider + "::" : ""}${j.model}`);
    if (j.role) rolesUsed.add(j.role);
    dshInternalOps += summarizeDshInternalTools(j.events).total;
  }
  const convStats = dshSnapshot?.convStats || {};
  if (realJobs.length === 0 && (Number(convStats.runs) || 0) > 0) {
    dshTotalTok = Number(convStats.tokens) || 0;
    dshPromptTok = Number(convStats.promptTokens) || 0;
    dshCacheRead = Number(convStats.cacheReadTokens) || 0;
    dshAutoRuns = Math.max(dshAutoRuns, main.dshDispatchCount || Number(convStats.runs) || 0);
  }
  const dshRuns = Math.max(realJobs.length, Number(convStats.runs) || 0, main.dshDispatchCount);
  const dshCacheHitPct = dshPromptTok > 0 ? Math.min(100, Math.round(dshCacheRead / dshPromptTok * 100)) : Number(convStats.cacheHitPct) || 0;
  const dsh = {
    enabled: Boolean(dshSnapshot?.effective),
    runs: dshRuns,
    autoTriggeredRuns: Math.max(dshAutoRuns, main.dshDispatchCount),
    manualRuns: dshManualRuns,
    triggeredProactively: dshAutoRuns > 0 || main.dshDispatchCount > 0,
    totalTokens: dshTotalTok,
    promptTokens: dshPromptTok,
    cacheReadTokens: dshCacheRead,
    outputTokens: dshOutputTok,
    cacheHitPct: dshCacheHitPct,
    freeRuns: dshFreeRuns,
    totalDurationSec: Math.round(dshDurMs / 1e3 * 10) / 10,
    internalToolCalls: dshInternalOps,
    modelsUsed: [...modelsUsed],
    rolesUsed: [...rolesUsed]
  };
  const timeline = [];
  const mainActions = Array.isArray(mainAttr?.actions) ? mainAttr.actions : [];
  const hasRichDshJobs = realJobs.length > 0;
  for (const act of mainActions) {
    if (act.category === "dshSubagent" && hasRichDshJobs && act.isDshRun) continue;
    timeline.push({
      id: `main-${act.idx || timeline.length}`,
      atMs: act.atMs || 0,
      actor: act.category === "dshSubagent" ? "main->dsh" : "main",
      category: act.category || "other",
      icon: act.icon || "\u2699",
      title: act.label || act.effectiveName || "\u4E3B\u6A21\u578B\u64CD\u4F5C",
      detail: act.detail || "",
      durationSec: act.durationSec || 0
    });
  }
  for (const j of realJobs) {
    const it = summarizeDshInternalTools(j.events);
    const u = j.usage || {};
    const pTok = computePromptTokens(u);
    const cPct = computeCacheHitPct(u);
    const modelTag = `${j.provider ? j.provider + "::" : ""}${j.model || ""}`;
    timeline.push({
      id: `dsh-${j.jobId}`,
      atMs: j.startedAt || 0,
      actor: j.fromPanel ? "user->dsh" : "main->dsh",
      category: "dshSubagent",
      icon: j.fromPanel ? "\u{1F39B}\uFE0F" : "\u{1F916}",
      title: `${j.fromPanel ? "\u7528\u6237\u6D3E\u53D1" : "\u4E3B\u6A21\u578B\u4E3B\u52A8\u6D3E\u53D1"} \xB7 ${j.role || "\u5916\u90E8\u5B50\u4EE3\u7406"}`,
      detail: j.taskPreview || "",
      model: modelTag,
      isFreeModel: Boolean(j.isFreeModel),
      status: j.status || "completed",
      sessionReuseMode: j.sessionReuseMode || "fresh",
      durationSec: Math.round((j.durationMs || 0) / 1e3 * 10) / 10,
      tokens: Number(u.totalTokens) || 0,
      promptTokens: pTok,
      cacheHitPct: cPct,
      internalToolsSummary: it.summary,
      internalToolCount: it.total,
      changedFiles: Array.isArray(j.changedFiles) ? j.changedFiles : []
    });
  }
  timeline.sort((a, b) => (b.atMs || 0) - (a.atMs || 0));
  const combinedTokens = main.totalTokens + dsh.totalTokens;
  const offloadTokenPct = combinedTokens > 0 ? Math.round(dsh.totalTokens / combinedTokens * 100) : 0;
  const mdLines = [
    `### \u{1F9ED} \u4F1A\u8BDD\u4EFB\u52A1\u5206\u5DE5\u76D1\u63A7\u8D26\u5355\uFF08\`${cid ? cid.slice(0, 8) : "N/A"}\`\uFF09`,
    `- **\u6A21\u5F0F**\uFF1A${dsh.enabled ? "\u5916\u90E8\u5B50\u4EE3\u7406\u5F00\u542F (ON)" : "\u7EAF\u4E3B\u6A21\u578B (OFF)"} \uFF5C **\u4E3B\u6A21\u578B**\uFF1A${main.modelName || "\u672A\u77E5"} \uFF5C **\u5916\u90E8\u5B50\u4EE3\u7406\u4E3B\u52A8\u89E6\u53D1**\uFF1A${dsh.triggeredProactively ? `\u2705 \u662F\uFF08${dsh.autoTriggeredRuns} \u6B21\uFF09` : "\u23F8 \u5426\uFF080 \u6B21\uFF09"}`,
    `- **\u{1F9E0} \u4E3B\u6A21\u578B\u6D88\u8017**\uFF1A\u603B\u8BA1 \`${fmtCompactTok(main.totalTokens)}\` tok\uFF08\u65B0\u8F93\u5165 \`${fmtCompactTok(main.uncachedIn)}\` / \u7F13\u5B58 \`${fmtCompactTok(main.cachedIn)}\` [${main.cacheHitPct}%] / \u8F93\u51FA \`${fmtCompactTok(main.totalOut)}\`\uFF09\uFF0C\u8BF7\u6C42 \`${main.requests}\` \u6B21\uFF0C\u9884\u4F30\u8D39\u7528 \`$${main.costUsd.toFixed(4)}\``,
    `- **\u{1F9E0} \u4E3B\u6A21\u578B\u76F4\u505A\u5DE5\u5177**\uFF1A\u5171 \`${main.directToolCount}\` \u6B21\uFF08\u{1F4D6}\u8BFB ${main.categoryCounts.read} \xB7 \u270E\u6539 ${main.categoryCounts.edit} \xB7 \u26A1\u547D\u4EE4 ${main.categoryCounts.command} \xB7 \u{1F50D}\u641C ${main.categoryCounts.search} \xB7 \u{1F9E9}\u5185\u7F6E\u5B50\u4EE3\u7406 ${main.categoryCounts.builtinSubagent}\uFF09`,
    `- **\u{1F916} \u5916\u90E8\u5B50\u4EE3\u7406\u5206\u62C5**\uFF1A\u5171 \`${dsh.runs}\` \u6B21\uFF08\u4E3B\u52A8 ${dsh.autoTriggeredRuns} / \u624B\u52A8 ${dsh.manualRuns}\uFF09\uFF0C\u627F\u63A5 \`${fmtCompactTok(dsh.totalTokens)}\` tok\uFF08\u8F93\u5165\u7F13\u5B58 \`${dsh.cacheHitPct}%\` \xB7 \u5185\u90E8\u5DE5\u5177 \`${dsh.internalToolCalls}\` \u6B21 \xB7 \u8017\u65F6 \`${dsh.totalDurationSec}s\`\uFF09`
  ];
  return {
    conversationId: cid,
    main,
    dsh,
    summary: {
      combinedTokens,
      offloadTokenPct,
      mainWorkItems: main.directToolCount,
      dshWorkItems: dsh.runs,
      dshInternalOps: dsh.internalToolCalls
    },
    timeline: timeline.slice(0, 35),
    markdown: mdLines.join("\n")
  };
}
function compareConversationBenchmarks({ convA, convB } = {}) {
  const a = convA || buildTaskMonitorSnapshot({});
  const b = convB || buildTaskMonitorSnapshot({});
  const pct = (base, next) => base > 0 ? Math.round((base - next) / base * 1e3) / 10 : 0;
  const mainTokSaved = a.main.totalTokens - b.main.totalTokens;
  const mainTokSavedPct = pct(a.main.totalTokens, b.main.totalTokens);
  const mainUncachedSaved = a.main.uncachedIn - b.main.uncachedIn;
  const mainUncachedSavedPct = pct(a.main.uncachedIn, b.main.uncachedIn);
  const mainOutSaved = a.main.totalOut - b.main.totalOut;
  const mainOutSavedPct = pct(a.main.totalOut, b.main.totalOut);
  const mainCostSaved = Math.round((a.main.costUsd - b.main.costUsd) * 1e4) / 1e4;
  const mainCostSavedPct = pct(a.main.costUsd, b.main.costUsd);
  const reqSaved = a.main.requests - b.main.requests;
  const directToolSaved = a.main.directToolCount - b.main.directToolCount;
  const activeSecSaved = Math.round(((Number(a.main.activeSec) || 0) - (Number(b.main.activeSec) || 0)) * 10) / 10;
  const activeSecSavedPct = pct(Number(a.main.activeSec) || 0, Number(b.main.activeSec) || 0);
  const signFmt = (v, suffix = "") => `${v >= 0 ? "\u7701 " : "\u589E "}${fmtCompactTok(Math.abs(v))}${suffix}`;
  const pctFmt = (p) => `${p >= 0 ? "-" : "+"}${Math.abs(p).toFixed(1)}%`;
  const durDeltaFmt = `${activeSecSaved >= 0 ? "\u5FEB " : "\u6162 "}${Math.abs(activeSecSaved).toFixed(1)}s (${pctFmt(activeSecSavedPct)})`;
  const markdown = [
    "### \u2696\uFE0F A/B \u5BF9\u6BD4\u62A5\u544A\uFF1A\u7EAF\u4E3B\u6A21\u578B (A) vs \u4E3B\u6A21\u578B + \u5916\u90E8\u5B50\u4EE3\u7406 (B)",
    "",
    `- **\u5BF9\u7167\u7EC4 A\uFF08\u7EAF\u4E3B\u6A21\u578B\uFF09**\uFF1A\`${a.main.conversationId.slice(0, 8)}\` \xB7 ${a.main.title} (${a.main.modelName || "-"})`,
    `- **\u5B9E\u9A8C\u7EC4 B\uFF08\u4E3B+\u5916\u90E8\u5B50\u4EE3\u7406\uFF09**\uFF1A\`${b.main.conversationId.slice(0, 8)}\` \xB7 ${b.main.title} (${b.main.modelName || "-"}) \xB7 \u4E3B\u52A8\u89E6\u53D1\uFF1A${b.dsh.triggeredProactively ? `\u2705 ${b.dsh.autoTriggeredRuns} \u6B21` : "\u23F8 0 \u6B21"}`,
    "",
    "| \u6307\u6807 | \u5BF9\u7167\u7EC4 A\uFF08\u7EAF\u4E3B\u6A21\u578B\uFF09 | \u5B9E\u9A8C\u7EC4 B\uFF08\u5F00\u5916\u90E8\u5B50\u4EE3\u7406\uFF09 | \u53D8\u5316 / \u8282\u7701 |",
    "|---|---:|---:|---:|",
    `| \u{1F9E0} \u4E3B\u6A21\u578B\u603B Token | ${fmtCompactTok(a.main.totalTokens)} | ${fmtCompactTok(b.main.totalTokens)} | **${signFmt(mainTokSaved)} (${pctFmt(mainTokSavedPct)})** |`,
    `| \u{1F9E0} \u4E3B\u6A21\u578B\u65B0\u8F93\u5165\uFF08\u975E\u7F13\u5B58\uFF09 | ${fmtCompactTok(a.main.uncachedIn)} | ${fmtCompactTok(b.main.uncachedIn)} | ${signFmt(mainUncachedSaved)} (${pctFmt(mainUncachedSavedPct)}) |`,
    `| \u{1F9E0} \u4E3B\u6A21\u578B\u8F93\u51FA Token | ${fmtCompactTok(a.main.totalOut)} | ${fmtCompactTok(b.main.totalOut)} | ${signFmt(mainOutSaved)} (${pctFmt(mainOutSavedPct)}) |`,
    `| \u{1F4B5} \u4E3B\u6A21\u578B\u9884\u4F30\u8D39\u7528 | $${a.main.costUsd.toFixed(4)} | $${b.main.costUsd.toFixed(4)} | **${mainCostSaved >= 0 ? "\u7701" : "\u589E"} $${Math.abs(mainCostSaved).toFixed(4)} (${pctFmt(mainCostSavedPct)})** |`,
    `| \u23F1 \u7AEF\u5230\u7AEF\u6D3B\u8DC3\u7528\u65F6 | ${(Number(a.main.activeSec) || 0).toFixed(1)}s | ${(Number(b.main.activeSec) || 0).toFixed(1)}s | **${durDeltaFmt}** |`,
    `| \u{1F501} \u4E3B\u6A21\u578B\u8BF7\u6C42 / \u76F4\u8C03\u5DE5\u5177 | ${a.main.requests} \u6B21 / ${a.main.directToolCount} \u5DE5\u5177 | ${b.main.requests} \u6B21 / ${b.main.directToolCount} \u5DE5\u5177 | ${reqSaved >= 0 ? "-" : "+"}${Math.abs(reqSaved)} \u8BF7\u6C42 / ${directToolSaved >= 0 ? "-" : "+"}${Math.abs(directToolSaved)} \u5DE5\u5177 |`,
    `| \u{1F916} \u5916\u90E8\u5B50\u4EE3\u7406\u5206\u62C5 | 0 \u6B21 / 0 tok | ${b.dsh.runs} \u6B21\uFF08\u4E3B\u52A8 ${b.dsh.autoTriggeredRuns}\uFF09/ ${fmtCompactTok(b.dsh.totalTokens)} tok | \u8F93\u5165\u7F13\u5B58\u547D\u4E2D ${b.dsh.cacheHitPct}% \xB7 \u5185\u90E8\u5DE5\u5177 ${b.dsh.internalToolCalls} \u6B21 |`
  ].join("\n");
  return {
    a,
    b,
    delta: {
      mainTokensSaved: mainTokSaved,
      mainTokensSavedPct: mainTokSavedPct,
      mainUncachedSaved,
      mainUncachedSavedPct,
      mainOutputSaved: mainOutSaved,
      mainOutputSavedPct: mainOutSavedPct,
      mainCostUsdSaved: mainCostSaved,
      mainCostSavedPct,
      activeSecSaved,
      activeSecSavedPct,
      requestsSaved: reqSaved,
      directToolsSaved: directToolSaved
    },
    markdown
  };
}
export {
  ACP_IDLE_TIMEOUT_MS,
  AUTO_FINALIZE_PROMPT,
  CODEX_DEFAULT_MODELS,
  DEFAULT_EXT_SUBAGENT_STATE,
  DEFAULT_ROLE_PRESETS,
  DRAFT_OVERRIDE_TTL_MS,
  DSH_MODEL_PRESETS,
  EXT_SUBAGENT_BACKENDS,
  MAX_FANOUT_TASKS,
  MCP_SAFE_SYNC_WAIT_MS,
  MODEL_ROUTING_POLICIES,
  OPENAI_API_PRESETS,
  ORCHESTRATION_MODES,
  PERMISSION_MODES,
  STICKY_SESSION_MAX_TOKENS,
  STICKY_SESSION_MAX_TURNS,
  STICKY_SESSION_TTL_MS,
  bridgeHttpRequest,
  buildDshOverlayYaml,
  buildDshSpawnSpec,
  buildProviderProxyEnv,
  buildSubagentPrompt,
  buildTaskMonitorSnapshot,
  buildUnifiedModelCatalog,
  capPermissionMode,
  claimDraftOverrideForConversation,
  clampFanoutConcurrency,
  compareConversationBenchmarks,
  computeCacheHitPct,
  computePromptTokens,
  computeTimeoutPlan,
  createExtSubagentManager,
  detectDeepSeekHarness,
  ensureDshOverlayFile,
  formatReasoningEffortLabel,
  getConversationToggleState,
  getEffectiveAllowedModelKeys,
  getExtSubagentBridgePath,
  getExtSubagentDir,
  getExtSubagentHistoryPath,
  getExtSubagentSecretPath,
  getExtSubagentStatePath,
  getFreshDraftOverride,
  isExtSubagentEffective,
  isRiskOrRateLimitError,
  killProcessTree,
  makeModelKey,
  makeStickySessionKey,
  mapFanoutTaskFields,
  maskSecret,
  maxPermissionMode,
  mutateExtSubagentState,
  normalizeFanoutTasks,
  parseDesktopModelCatalog,
  parseDshJsonLine,
  parseMainModelLabel,
  pickDefaultModelTarget,
  readBridgeConnection,
  readDesktopProfileDefaults,
  readExtSubagentState,
  readNativeDshOfficialModels,
  readSavedDshApiKey,
  redactSecrets,
  resolveBackendForProvider,
  resolveDesktopBundleFromPath,
  resolveEffectiveModelTarget,
  sanitizeApiReasoningEffort,
  sanitizeAuthMode,
  sanitizeDshIdentifier,
  sanitizeDshModel,
  sanitizeDshProvider,
  sanitizeExtSubagentState,
  sanitizeOrchestrationMode,
  sanitizePermissionMode,
  sanitizeReasoningEffort,
  sanitizeRoutingPolicy,
  saveDshApiKey,
  setConversationOverride,
  setDraftOverride,
  splitCordisPatchEntries,
  splitModelKey,
  updateExtSubagentState,
  withStateFileLock,
  writeExtSubagentState
};
