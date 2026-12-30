// @ts-nocheck
// 1:1 migration from hooks/ext_subagent_hook.mjs; remove incrementally
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { recordOwnerClaim } from '../sidecars/beautify_hub/ext_wakeup.mjs';
import {
  buildUnifiedModelCatalog,
  claimDraftOverrideForConversation,
  getEffectiveAllowedModelKeys,
  getExtSubagentStatePath,
  isExtSubagentEffective,
  makeModelKey,
  mutateExtSubagentState,
  parseDesktopModelCatalog,
  pickDefaultModelTarget,
  readExtSubagentState,
  resolveBackendForProvider,
} from '../sidecars/beautify_hub/ext_subagent.mjs';
import { disableElectronAsar } from '../sidecars/beautify_hub/raw_fs.mjs';
import { routeSmartMatrixTurn } from './ext_subagent_router.mjs';

disableElectronAsar();

const BACKEND_DISPLAY_NAMES = {
  'deepseek-harness': 'DeepSeek Harness CLI (dsh)',
  'codex-cli': 'OpenAI Codex CLI (codex)',
  'openai-api': 'OpenAI-Compatible API',
};

export function buildEnabledSystemInstruction({
  conversationId = '',
  cwd = '',
  backend = 'deepseek-harness',
  defaultModelKey = 'deepseek-account::deepseek-flash',
  routingPolicy = 'orchestrator-free',
  orchestrationMode = 'balanced',
  autoSessionReuse = true,
  customDirective = '',
  allowedModels = [],
  rolePresets = [],
  permissionMode = 'read-only',
  maxConcurrent = 2,
  reasoningEffort = '',
} = {}) {
  const isReadOnly = permissionMode === 'read-only';
  const permNote = isReadOnly
    ? 'READ-ONLY sandbox (cannot create/edit files or run shell tests). NEVER ask `dsh_run` to draft/return full source files as text for greenfield/multi-file coding — that causes double-writing (the subagent outputs huge text, then main model re-types every file, wasting tokens & latency!). In read-only mode, delegate ONLY read-only codebase research, root-cause debugging, architecture/security review, and code audit; perform new file creation/edits directly yourself.'
    : permissionMode === 'workspace-write'
      ? 'WORKSPACE-WRITE sandbox (can create/edit files directly on disk!). For `coder`/`tester` tasks, instruct `dsh_run` to CREATE/EDIT all target files directly on disk — NEVER paste full source files back in text! Ask for only a compact (<2,500 chars) summary of written files & APIs, then run verification tests & quick check yourself.'
      : 'FULL-AUTO sandbox (direct disk write + shell test execution!). For `coder`/`tester` tasks, instruct `dsh_run` to CREATE/EDIT all target files directly on disk AND run verification tests (e.g. `node --test`) itself — NEVER paste full source code back in text! Ask for only a compact (<2,500 chars) summary of created/edited files, key logic, and test pass output, then run a fast final check without rewriting files.';

  const policyNote = routingPolicy === 'user-locked'
    ? `USER-LOCKED: Always use ${defaultModelKey}; never override it.`
    : routingPolicy === 'orchestrator-any'
      ? `ORCHESTRATOR-ANY: Default ${defaultModelKey}; you may pick any model from dsh_info.`
      : `ORCHESTRATOR-FREE: Default ${defaultModelKey}; pick only from free/whitelisted pool: ${allowedModels.slice(0, 10).join(', ') || defaultModelKey}.`;

  const modeNote = orchestrationMode === 'aggressive'
    ? (isReadOnly
      ? 'AGGRESSIVE TOKEN-SAVER (read-only): Act strictly as Architect/Verifier. Proactively delegate all multi-file reading, code search, debugging, security/architecture review, and read-only audit to `dsh_run` FIRST even if the user never mentions subagents; write new files directly yourself so code is never written twice.'
      : 'AGGRESSIVE TOKEN-SAVER (write-enabled): Act strictly as Architect/Verifier. Proactively delegate almost all multi-file reading, code search, debugging, implementation (direct disk write!), and unit-test authoring/execution to `dsh_run` FIRST — even if the user never mentions subagents; keep only decomposition, live web search, and final verification direct.')
    : orchestrationMode === 'manual'
      ? 'ON-DEMAND ASSIST: Use `dsh_run` mainly when the user asks or for clearly heavy multi-file / long-synthesis workloads.'
      : orchestrationMode === 'smart-matrix'
        ? (isReadOnly
          ? 'SMART MATRIX (read-only): Evaluate Difficulty × Demand (Quality vs Speed) per turn before delegating. Core difficulty and high-continuity work ALWAYS stay on the main model; delegate only clear read-only peripheral surveys/audits to `dsh_run`.'
          : 'SMART MATRIX (write-enabled): Evaluate Difficulty × Demand (Quality vs Speed) per turn before delegating. Core difficulty and high-continuity work ALWAYS stay on the main model; delegate only well-specified peripheral execution/research with clear paths & verification criteria to `dsh_run`.')
        : (isReadOnly
        ? 'BALANCED ORCHESTRATOR (read-only): Act as Architect + Live-Web Grounder + Verifier. Even when the user prompt does NOT mention subagents, proactively dispatch `dsh_run` FIRST for substantive read-only tasks: (1) `research` multi-file codebase/module survey (>=3 files) or long comparative synthesis; (2) `debugger` cross-file root-cause diagnosis, concurrency/edge-case hunt, or architecture/security review; (3) `tester` read-only code audit & test design on existing code. Because permission is `read-only`, do NOT ask `dsh_run` to dump whole new code files as text (author new files directly yourself). Keep trivial 1-3 line edits and quick single-file lookups direct.'
        : 'BALANCED ORCHESTRATOR (write-enabled): Act as Architect + Live-Web Grounder + Verifier. Even when the user prompt does NOT mention subagents, proactively dispatch `dsh_run` FIRST for substantive tasks across all 4 workflows: (1) `research` multi-file codebase/module survey (>=3 files) or long comparative synthesis; (2) `coder` new module/CLI/feature implementation or multi-function refactor (>=40 lines — instruct dsh to write files directly on disk!); (3) `debugger` cross-file root-cause diagnosis, concurrency/edge-case hunt, or architecture/security review; (4) `tester` unit-test suite authoring on disk + deep code audit. Keep trivial 1-3 line edits and quick single-file lookups direct.');

  const roleSummary = Array.isArray(rolePresets) && rolePresets.length
    ? rolePresets.map(r => `${r.id}(${r.name}${r.modelKey ? ':' + r.modelKey : ''})`).join(', ')
    : '';

  const cacheNote = autoSessionReuse
    ? 'AUTO-STICKY WARM SESSIONS ON: Same (role + model + permission) auto-reuses warm session_id within 15 min (<48K tok) for 80-95% KV cache hit! Keep one model per sub-workflow and pass file paths in `task` instead of pasting large files.'
    : 'Manual session reuse: pass prior `session_id` on follow-ups to keep KV prefix cache warm.';

  const cleanDirective = String(customDirective || '').trim().slice(0, 400);
  const convArg = conversationId ? `, "conversation_id":${JSON.stringify(conversationId)}` : '';
  // Pass "workspace-write" for write modes so both pre-restart and post-restart MCP schemas accept it;
  // Sidecar automatically elevates write-mode calls to danger-full-access when the user unlocked it in the panel.
  const permArg = isReadOnly ? 'read-only' : 'workspace-write';

  const parallelNote = `BATCH FAN-OUT + ZERO-POLLING NATIVE WAKEUP (panel cap=${maxConcurrent}, configurable 1-16): For N independent subtasks (multi-file audit, multi-module fix, parallel research, or coder + tester against one API contract), call ONE \`dsh_fanout\` with a \`tasks\` array and \`"wait_seconds": 0\` (or omit it) — Antigravity serializes synchronous MCP calls to the same server, while \`dsh_fanout\` launches all workers concurrently inside Sidecar, returns a \`batch_id\` + member \`job_id\`s immediately, and arms ONE coalesced native wakeup for the whole batch. When the result says \`wakeArmed: true\`, STOP polling and END YOUR TURN NOW; Antigravity will automatically wake this conversation via <SYSTEM_MESSAGE> when ready (until "all" or "any"), then call ONE \`dsh_wait({ batch_id: "<id>", include_results: true })\`. If it says \`wakeArmed: false\`, do NOT tight-poll: use a single bounded \`dsh_wait({ batch_id, wait_seconds: 60 })\` or a schedule timer. For a single task keep \`dsh_run\` (set \`"async": true\` or a small \`wait_ms\` for background work; it also arms wakeup and returns wakeArmed). Use \`dsh_status({ batch_id })\` / \`dsh_stop({ batch_id })\` to inspect or abort, \`dsh_list_workers\` for an overview, and \`dsh_ask({ prompt })\` for quick read-only single-turn questions.`;
  const backendName = BACKEND_DISPLAY_NAMES[backend] || BACKEND_DISPLAY_NAMES['deepseek-harness'];
  return [
    '[AGY Beautify · External Subagent ON]',
    `External Subagent (${backendName}, dispatched via dsh_run) is ENABLED${conversationId ? ` (conversation_id="${conversationId}")` : ''}.`,
    `- Orchestration mode: ${modeNote}`,
    `- Model policy: ${policyNote}${reasoningEffort ? ` · Reasoning effort: ${reasoningEffort}` : ''} (optional \`reasoning_effort\` arg for Codex/API).`,
    roleSummary ? `- Roles (pass in \`role\`): ${roleSummary}` : '',
    `- Permission ceiling: ${permissionMode} — ${permNote}`,
    cwd ? `- Workspace: ${cwd}` : '',
    `- Direct Lazy MCP Calls (NO need to read schema JSON or call dsh_info first!):`,
    `  • Dispatch: call_mcp_tool(ServerName="agy-beautify_agy-dsh-subagent", ToolName="dsh_run", Arguments={"task":"<self-contained brief with exact target paths & compact output contract>", "role":"research|coder|debugger|tester", "cwd":"<workdir>", "permission_mode":"${permArg}"${convArg}}) (add "async":true when launching 2 parallel jobs!)`,
    `  • Batch fan-out (preferred for 2+ independent tasks): call_mcp_tool(ServerName="agy-beautify_agy-dsh-subagent", ToolName="dsh_fanout", Arguments={"tasks":[{"task":"<brief 1>","role":"research"},{"task":"<brief 2>","role":"coder"}], "cwd":"<workdir>", "permission_mode":"${permArg}"${convArg}}) — returns batch_id + job_ids immediately; do NOT call dsh_run in a loop.`,
    `  • Collect batch: call_mcp_tool(ServerName="agy-beautify_agy-dsh-subagent", ToolName="dsh_wait", Arguments={"batch_id":"<batch_id>", "until":"all", "wait_seconds":60})`,
    `  • Collect async/running job: call_mcp_tool(ServerName="agy-beautify_agy-dsh-subagent", ToolName="dsh_status", Arguments={"job_id":"<job_id>", "wait_seconds":60})`,
    `  • Zero-polling native wakeup: background dsh_run / dsh_fanout / dsh_wait results include wakeArmed. When it is true (native push armed), STOP polling and END YOUR TURN NOW; Antigravity will wake this conversation via <SYSTEM_MESSAGE> (metadata: batchId, ready ids, statuses). After waking, call dsh_wait({ batch_id, include_results: true }) or dsh_status({ job_id, wait_seconds: 60 }) to collect. When wakeArmed is false, fall back to one bounded dsh_wait/dsh_status or a single schedule timer; never tight-poll.`,
    `  • Quick ask & worker overview: dsh_ask({ prompt:"<question>" }) for fast read-only single-turn Q&A; dsh_list_workers({}) for active/recent workers, batches and wakeup capability.`,
    `- NO DOUBLE-READING + VERIFY EVERY CLAIM RULE (TOKEN SAVINGS + PRECISION): Ask \`dsh_run\` for a compact self-verifying summary (<=3,500 chars for research/audit with exact \`file:Lstart-Lend\` + 1-2 line verbatim quotes + preceding guard check; <=2,500 chars for disk-written coding — NEVER paste full source code back!). Once \`dsh_run\` returns, NEVER full-read those same files again in the main model! Instead, BEFORE writing your final answer: (a) for research/audit/debugging, run ONE parallel turn of small \`read_file\` spot-checks covering EVERY high-severity risk/bug/claim you report (45-60 lines each, starting >=20 lines BEFORE the cited line so you verify no earlier \`if/continue/return\` or platform guard invalidates it); (b) for disk-written coding/testing, verify with a quick test run if DSH has not already shown passing test output.`,
    `- Scope, Parallelism & Timeout Discipline: ${parallelNote} ALWAYS scope \`task\` strictly to exact target files — NEVER tell dsh to "explore sibling/UI/test files as needed". If a call ever returns \`timeout\` with a \`session_id\`, immediately recover via one short \`dsh_run(session_id="...", task="STOP calling tools; synthesize final answer directly from already-read files.")\` instead of redoing work in the main model.`,
    `- Cache & Hybrid Playbook: ${cacheNote} For up-to-date external facts, run concise \`search_web\` yourself then dispatch synthesis to \`dsh_run\`. NEVER retry tight loops on 401/429.`,
    cleanDirective ? `- User custom orchestration rule: ${cleanDirective}` : '',
  ].filter(Boolean).join('\n');
}

export function buildDisabledSystemInstruction() {
  return [
    '[AGY Beautify · External Subagent OFF]',
    'The user turned OFF External Subagent mode (Codex CLI / DeepSeek Harness / OpenAI API) for this conversation.',
    'Do NOT call `dsh_run`, `dsh_fanout`, `dsh_wait` or any external subagent tools; use only Antigravity built-in subagents (`invoke_subagent`) and native tools.',
  ].join('\n');
}

function extractHookArgs(toolCall) {
  let args = toolCall?.arguments ?? toolCall?.args ?? toolCall?.input ?? null;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = null; }
  }
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

function resolveHookTargetTool(toolCall) {
  const rawName = String(toolCall?.name || '').trim();
  if (/dsh_(run|fanout|wait|stop|status|info|ask|list_workers)/i.test(rawName)) {
    return { toolName: rawName, isDsh: true, args: extractHookArgs(toolCall) };
  }
  if (/^call_mcp_tool$/i.test(rawName)) {
    const args = extractHookArgs(toolCall);
    const srv = String(args.ServerName || args.serverName || args.server_name || '').trim();
    const tn = String(args.ToolName || args.toolName || args.tool_name || '').trim();
    if (/dsh-subagent/i.test(srv) || /^dsh_(run|fanout|wait|stop|status|info|ask|list_workers)$/i.test(tn)) {
      const nestedRaw = args.Arguments ?? args.arguments ?? args.args ?? args.input ?? null;
      let nested = nestedRaw;
      if (typeof nested === 'string') {
        try { nested = JSON.parse(nested); } catch { nested = null; }
      }
      return { toolName: tn || rawName, isDsh: true, args: nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : {} };
    }
  }
  return { toolName: rawName, isDsh: false, args: {} };
}

export function processExtSubagentHook(payload, { statePath = getExtSubagentStatePath(), dshHome = undefined, dedupPath = `${statePath}.smart-matrix.json` } = {}) {
  const input = payload && typeof payload === 'object' ? payload : {};
  const event = String(input.hookEventName || '');
  const convId = String(input.conversationId || '').trim();
  const cwd = String(input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : '') || '').trim();
  // On first turn of a newly created conversation, atomically claim any fresh draft toggle override
  let state = (convId && (event === 'PreInvocation' || event === 'SessionStart'))
    ? claimDraftOverrideForConversation(convId, statePath)
    : readExtSubagentState(statePath);
  const effective = isExtSubagentEffective(state, convId);

  if (event === 'PreToolUse') {
    const resolved = resolveHookTargetTool(input.toolCall);
    if (!resolved.isDsh) {
      return { decision: 'allow' };
    }
    try {
      const claimConvId = String(convId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
      if (claimConvId) {
        const ca = resolved.args || {};
        const members = Array.isArray(ca.members)
          ? ca.members.map(m => (m && typeof m === 'object' ? (m.job_id || m.jobId || m.sessionId || '') : m)).filter(Boolean)
          : [];
        recordOwnerClaim({
          dataDir: dirname(statePath),
          conversationId: claimConvId,
          toolCallId: input.toolCall?.id || input.tool_call?.id || input.toolCallId || input.tool_call_id || '',
          toolName: resolved.toolName,
          prompt: String(ca.task || ca.prompt || ca.question || ''),
          cwd: String(ca.cwd || cwd || ''),
          role: String(ca.role || ''),
          sessionId: String(ca.session_id || ca.sessionId || ''),
          memberSessionIds: Array.isArray(ca.job_ids) ? ca.job_ids : members,
          batchId: String(ca.batch_id || ca.batchId || ''),
        });
      }
    } catch {}
    if (/dsh_stop/i.test(resolved.toolName)) {
      return { decision: 'allow' };
    }
    if (/dsh_(run|fanout|ask)/i.test(resolved.toolName)) {
      if (!effective) {
        return {
          decision: 'deny',
          reason: '外部子代理开关当前已关闭，请仅使用 Antigravity 内置子代理 (invoke_subagent) 或原生工具。',
        };
      }
      return { decision: 'allow' };
    }
    return { decision: 'allow' };
  }

  if (event === 'PreInvocation' || event === 'SessionStart') {
    const prevConv = convId ? (state.conversations?.[convId] || {}) : {};
    const prevSig = String(prevConv.lastInjectedSignature || '');
    let defaultKey = makeModelKey(state.dshProvider, state.dshModel);
    let allowedKeys = state.allowedModels || [];
    let effectiveBackend = state.backend || 'deepseek-harness';
    if (effective) {
      const dshCatalog = parseDesktopModelCatalog(dshHome);
      const catalog = buildUnifiedModelCatalog(dshCatalog, state, {
        codexDetected: { installed: state.backend === 'codex-cli' || state.dshProvider === 'codex-cli' },
      });
      const def = pickDefaultModelTarget(state, catalog);
      defaultKey = makeModelKey(def.provider, def.model);
      effectiveBackend = resolveBackendForProvider(def.provider, state.backend);
      allowedKeys = getEffectiveAllowedModelKeys(state, catalog);
    }
    const dirHash = state.customDirective
      ? createHash('sha1').update(state.customDirective).digest('hex').slice(0, 8)
      : '';
    const nextSig = effective
      ? `on44:${effectiveBackend}:${defaultKey}:${state.reasoningEffort || ''}:${state.modelRoutingPolicy}:${state.orchestrationMode || 'balanced'}:${state.autoSessionReuse !== false ? 1 : 0}:${state.permissionMode}:${state.maxConcurrent}:${dirHash}`
      : 'off';

    const needsContextUpdate = Boolean(
      convId && (
        (!state.activeConversationId)
        || (cwd && prevConv.cwd !== cwd)
        || Date.now() - (Number(prevConv.lastSeenAt) || 0) > 15_000
      ),
    );

    let injectText = '';
    let nextRecordedSig = prevSig;

    if (effective && prevSig !== nextSig) {
      injectText = buildEnabledSystemInstruction({
        conversationId: convId,
        cwd,
        backend: effectiveBackend,
        defaultModelKey: defaultKey,
        routingPolicy: state.modelRoutingPolicy,
        orchestrationMode: state.orchestrationMode || 'balanced',
        autoSessionReuse: state.autoSessionReuse !== false,
        customDirective: state.customDirective || '',
        allowedModels: allowedKeys,
        rolePresets: state.rolePresets,
        permissionMode: state.permissionMode,
        maxConcurrent: state.maxConcurrent,
        reasoningEffort: state.reasoningEffort || '',
      });
      nextRecordedSig = nextSig;
    } else if (!effective && /^on\d*:/.test(prevSig)) {
      injectText = buildDisabledSystemInstruction();
      nextRecordedSig = 'off';
    }

    if (needsContextUpdate || nextRecordedSig !== prevSig) {
      try {
        mutateExtSubagentState(cur => {
          if (!convId) return cur;
          const latestConv = cur.conversations?.[convId] || {};
          return {
            ...cur,
            // Never clobber an existing foreground activeConversationId from background/subagent hooks
            ...(cur.activeConversationId ? {} : { activeConversationId: convId }),
            ...(cwd && (!cur.activeConversationId || cur.activeConversationId === convId) ? { activeWorkspacePath: cwd } : {}),
            conversations: {
              ...(cur.conversations || {}),
              [convId]: {
                ...latestConv,
                cwd: cwd || latestConv.cwd || '',
                lastSeenAt: Date.now(),
                lastInjectedSignature: nextRecordedSig,
              },
            },
          };
        }, statePath);
      } catch {}
    }

    if (effective && state.orchestrationMode === 'smart-matrix' && event === 'PreInvocation') {
      const matrixRes = routeSmartMatrixTurn(input, state, { dedupPath });
      if (matrixRes?.systemMessage) {
        injectText = injectText ? `${injectText}\n\n${matrixRes.systemMessage}` : matrixRes.systemMessage;
      }
    }

    if (injectText) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: injectText,
            },
          },
        ],
      };
    }
    return {};
  }

  return {};
}

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  let payload = {};
  if (raw) {
    try { payload = JSON.parse(raw); } catch {}
  }
  const out = processExtSubagentHook(payload);
  process.stdout.write(JSON.stringify(out) + '\n');
}

const isEntry = (() => {
  try {
    return Boolean(process.argv[1]) && process.argv[1].replace(/\\/g, '/').endsWith('/ext_subagent_hook.mjs');
  } catch {
    return false;
  }
})();

if (isEntry) {
  main().catch(() => {
    try { process.stdout.write('{}\n'); } catch {}
    process.exit(0);
  });
}