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
    ? 'read-only: DSH reads, searches, investigates, audits and reports; it cannot create/edit files or run shell. Hand over read-only workstreams of any size; main model authors files directly.'
    : permissionMode === 'workspace-write'
      ? 'workspace-write: DSH CREATE/EDIT all target files directly on disk. Assign whole implementation workstreams (new modules, multi-file features, refactors, test suites) and require a compact report (paths, symbols, test output) instead of pasted source.'
      : 'FULL-AUTO sandbox: DSH CREATE/EDIT all target files directly on disk, runs shell and tests, and verifies itself. Hand over end-to-end workstreams (implement + test) and require a compact report (files, key logic, test output).';

  const policyNote = routingPolicy === 'user-locked'
    ? `lock model=${defaultModelKey}.`
    : routingPolicy === 'orchestrator-any'
      ? `default model=${defaultModelKey}; any model from dsh_info is valid.`
      : `default model=${defaultModelKey}; allowed pool: ${allowedModels.slice(0, 10).join(', ') || defaultModelKey}.`;

  const modeNote = orchestrationMode === 'aggressive'
    ? (isReadOnly
      ? 'AGGRESSIVE TOKEN-SAVER (read-only): delegate every read-only workstream to DSH first — research, debugging, audits, reviews; author files here.'
      : 'AGGRESSIVE TOKEN-SAVER (write-enabled): delegate every workstream to DSH first — research, debugging, implementation (disk-first), tests — even when the user never mentions subagents; keep only decomposition, live web lookup, integration and acceptance checks here.')
    : orchestrationMode === 'manual'
      ? 'ON-DEMAND ASSIST: dispatch to DSH when the user asks or when a workstream is large (multi-file implementation, audit, refactor, test suite, long synthesis).'
      : orchestrationMode === 'smart-matrix'
        ? (isReadOnly
          ? 'SMART MATRIX (read-only): weigh difficulty x demand per turn; keep tightly coupled reasoning here, hand DSH every separable read-only workstream, large or small.'
          : 'SMART MATRIX (write-enabled): weigh difficulty x demand per turn; keep tightly coupled design here, hand DSH every separable workstream — implementation, refactor, debugging, audits, tests — large or small.')
        : (isReadOnly
          ? 'BALANCED ORCHESTRATOR (read-only): architect here, execute in DSH. Even when the user prompt does NOT mention subagents, dispatch first: delegate every nontrivial read-only workstream by default — whole-repo audits, multi-module surveys, deep bug hunts, security/architecture reviews; size is never a reason to keep it here. Work directly only for one-line edits and single-file lookups.'
          : 'BALANCED ORCHESTRATOR (write-enabled): architect here, execute in DSH. Even when the user prompt does NOT mention subagents, dispatch first: delegate every nontrivial workstream by default — whole features, multi-file implementations, multi-module refactors, cross-file bug hunts, audits, test suites, long research; size is never a reason to keep it here. Work directly only for 1-3 line edits and single-file lookups.');

  const roleSummary = Array.isArray(rolePresets) && rolePresets.length
    ? rolePresets.map(r => `${r.id}(${r.name}${r.modelKey ? ':' + r.modelKey : ''})`).join(', ')
    : '';

  const cacheNote = autoSessionReuse
    ? 'AUTO-STICKY WARM SESSIONS ON: same role+model+permission reuses the warm session (80-95% KV cache hit). Keep one model per workstream; pass file paths in the task instead of pasting file contents.'
    : 'Pass the prior session_id on follow-ups to keep the KV prefix warm.';

  const cleanDirective = String(customDirective || '').trim().slice(0, 400);
  const convArg = conversationId ? `, "conversation_id":${JSON.stringify(conversationId)}` : '';
  // Pass "workspace-write" for write modes so both pre-restart and post-restart MCP schemas accept it;
  // Sidecar automatically elevates write-mode calls to danger-full-access when the user unlocked it in the panel.
  const permArg = isReadOnly ? 'read-only' : 'workspace-write';
  const backendName = BACKEND_DISPLAY_NAMES[backend] || BACKEND_DISPLAY_NAMES['deepseek-harness'];

  return [
    '[AGY Beautify · External Subagent ON]',
    `Role: orchestrator (architect + integrator + verifier). DSH is the execution engine.`,
    `Backend: ${backendName}${conversationId ? ` · conversation_id="${conversationId}"` : ''}${cwd ? ` · workspace=${cwd}` : ''} · ceiling=${permissionMode} · max_workers=${maxConcurrent}`,
    `Mode: ${modeNote}`,
    `Model: ${policyNote}${reasoningEffort ? ` · effort=${reasoningEffort}` : ''}`,
    roleSummary ? `Roles (pass as "role"): ${roleSummary}` : '',
    `Sandbox: ${permNote}`,
    '',
    'OPERATING RULES',
    '1. Delegate by default. Hand DSH every nontrivial workstream end to end, large expected: whole features, multi-module refactors, multi-file bug hunts, security/architecture audits, test-suite authoring, long research and synthesis. Size is not a filter — a day-sized workstream is a valid single dispatch. Keep here only: problem framing, interface contracts, live web lookups, integration review, and final acceptance checks.',
    '2. Task shape: outcome + scope + acceptance criteria + output contract. Broad workstreams get directories/modules as scope; narrow lookups get exact paths. Coding tasks: "write files directly to disk; return only a compact report (paths, exported symbols, test command + result)". Research/audit tasks: "return <=3,500 chars with file:line citations and a 1-2 line verbatim quote per claim".',
    `3. BATCH FAN-OUT (panel cap=${maxConcurrent}): independent workstreams go in ONE dsh_fanout with "wait_seconds": 0 — it starts up to ${maxConcurrent} workers (rest queued), returns batch_id + job_ids, and arms one wakeup. wakeArmed: true → end your turn now and resume on <SYSTEM_MESSAGE>, then collect with ONE dsh_wait({ batch_id, include_results: true }). wakeArmed: false → one bounded dsh_wait(..., wait_seconds: 60) or one schedule timer, then end your turn.`,
    '4. SINGLE TASK: dsh_run with "async": true (or a small "wait_ms") follows the same wake rules; collect with dsh_status({ job_id, wait_seconds: 60 }) or dsh_wait({ job_ids: [...] }).',
    '5. NO DOUBLE-READING + VERIFY EVERY CLAIM: dsh_wait / dsh_status returns final results — work from them and NEVER full-read those same files again. Before repeating any high-risk claim, run ONE parallel read turn of 45-60 line slices starting >=20 lines BEFORE each cited line; for disk-written code, run the tests unless DSH already shows passing output. If a call returns timeout with a session_id, recover with one short dsh_run(session_id, task="STOP calling tools; synthesize final answer directly from already-read files.").',
    `6. Budget: no total task timeout by default; ACP cancels only after 10 minutes with zero streamed events, so long tasks run to completion — dispatch them and end your turn. ${cacheNote}`,
    '7. Inspect & control: dsh_info for backend/models/wakeup capability/active workers, dsh_status({ job_id, wait_seconds }) for live progress, dsh_stop({ job_id | batch_id }) to cancel. For current external facts, run one concise search_web here, then dispatch synthesis to DSH.',
    '',
    `CALLS via call_mcp_tool(ServerName="agy-beautify_agy-dsh-subagent"${convArg}):`,
    `• dsh_run {"task":"<outcome + scope + acceptance + output contract>","role":"research|coder|debugger|tester","cwd":"<workdir>","permission_mode":"${permArg}","async": true}`,
    `• dsh_fanout {"tasks":[{"task":"...","role":"research"},{"task":"...","role":"coder"}],"cwd":"<workdir>","permission_mode":"${permArg}","wait_seconds":0}`,
    '• dsh_wait {"batch_id":"<batch_id>","until":"all","include_results":true}',
    '• dsh_status {"job_id":"<job_id>","wait_seconds":60}',
    cleanDirective ? `User rule (highest priority): ${cleanDirective}` : '',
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
  if (/dsh_(run|fanout|wait|stop|status|info)/i.test(rawName)) {
    return { toolName: rawName, isDsh: true, args: extractHookArgs(toolCall) };
  }
  if (/^call_mcp_tool$/i.test(rawName)) {
    const args = extractHookArgs(toolCall);
    const srv = String(args.ServerName || args.serverName || args.server_name || '').trim();
    const tn = String(args.ToolName || args.toolName || args.tool_name || '').trim();
    if (/dsh-subagent/i.test(srv) || /^dsh_(run|fanout|wait|stop|status|info)$/i.test(tn)) {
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
    if (/dsh_(run|fanout)/i.test(resolved.toolName)) {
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