// @ts-nocheck
// 1:1 migration from mcp/dsh_mcp_server.mjs; remove incrementally
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import {
  bridgeHttpRequest,
  computeCacheHitPct,
  computePromptTokens,
  createExtSubagentManager,
  getExtSubagentDir,
  getExtSubagentStatePath,
  isExtSubagentEffective,
  readBridgeConnection,
  readExtSubagentState,
} from '../sidecars/beautify_hub/ext_subagent.mjs';
import {
  handleSidecarExternalWake,
  isAgentApiWakeAvailable,
  isPreToolHookConfigured,
  resolveVerifiedWakeOwner,
} from '../sidecars/beautify_hub/ext_wakeup.mjs';
import { ensureLoopbackNoProxy } from '../sidecars/beautify_hub/loopback_fetch.mjs';
import { disableElectronAsar } from '../sidecars/beautify_hub/raw_fs.mjs';

disableElectronAsar();

const SERVER_INFO = {
  name: 'agy-dsh-subagent',
  version: '2.2.0',
};

export const DSH_MCP_TOOLS = [
  {
    name: 'dsh_run',
    description:
      'Dispatch a coding, codebase-exploration, analysis, or debugging subtask to the user\'s active External Subagent backend (DeepSeek Harness CLI via ACP persistent session or headless fallback, Official OpenAI Codex CLI, or OpenAI-compatible API). Only works when the user turned ON the External Subagent switch in AGY Beautify. Supports optional model/provider/role selection (bounded by routing policy & whitelist) and session_id resume for high KV cache hit. For N independent subtasks in ONE call, use dsh_fanout instead of multiple synchronous dsh_run calls. For background work (async: true, or wait_ms exhausted), the call arms zero-polling native wakeup: when the result reports wakeArmed: true, STOP polling and end your turn; Antigravity wakes you via <SYSTEM_MESSAGE>, then collect with dsh_wait({ batch_id }) or dsh_status({ job_id, wait_seconds: 60 }).',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Clear, self-contained task brief for the subagent (include target file paths and acceptance criteria rather than pasting huge files).',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for the subagent. Defaults to the current Antigravity workspace.',
        },
        role: {
          type: 'string',
          description: 'Short role label shown in the live control panel, e.g. "代码调研员", "编码实现员", "排错架构师", "单测审查员".',
        },
        role_id: {
          type: 'string',
          enum: ['research', 'coder', 'debugger', 'tester'],
          description: 'Optional built-in role preset ID (inherits user-configured role model & permission if no explicit model is passed).',
        },
        model_key: {
          type: 'string',
          description: 'Optional "provider::model" key from dsh_info allowedModels (e.g. "workbuddy-global::deepseek-v4.1-flash"). Subject to user routing policy.',
        },
        provider: {
          type: 'string',
          description: 'Optional DeepSeek Harness Desktop provider ID (e.g. "workbuddy-global", "workbuddy", "magpie").',
        },
        model: {
          type: 'string',
          description: 'Optional model ID under that provider (e.g. "deepseek-v4.1-flash", "hy3").',
        },
        permission_mode: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Requested sandbox mode. Cannot exceed the permission ceiling configured by the user in the control panel.',
        },
        reasoning_effort: {
          type: 'string',
          enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
          description: 'Optional thinking/reasoning effort override (for Codex CLI or compatible OpenAI API models). Omit to follow user panel / Codex config.',
        },
        session_id: {
          type: 'string',
          description: 'Optional subagent sessionId from a prior dsh_run call to continue that exact session. When omitted and auto-sticky reuse is enabled, the warm session for this role+model is reused automatically for 80-95% KV cache hit.',
        },
        new_session: {
          type: 'boolean',
          description: 'Set true to start a clean fresh subagent session instead of auto-reusing the warm sticky session (use when switching to an unrelated topic).',
        },
        context_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of file paths (up to 12) for the subagent to read directly so the main model does not waste tokens pasting file contents.',
        },
        acceptance_criteria: {
          type: 'string',
          description: 'Optional concise checklist of acceptance/verification criteria the subagent must satisfy.',
        },
        output_format: {
          type: 'string',
          enum: ['concise', 'bullets', 'table', 'json', 'patch_plan'],
          description: 'Optional structured response contract to keep the subagent return tight and token-efficient.',
        },
        max_output_chars: {
          type: 'number',
          description: 'Optional soft character budget (200-12000) for the subagent reply.',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional Antigravity conversationId to bind this subagent run to the active chat drawer.',
        },
        wait_ms: {
          type: 'number',
          description: 'Optional bounded synchronous wait budget in milliseconds (0-140000). 0 returns immediately; the host serializes sync MCP calls, so prefer async/wakeup for parallel work.',
        },
        batch_id: {
          type: 'string',
          description: 'Optional batch ID to group this worker with others for a single coalesced wakeup.',
        },
        notify_on_complete: {
          type: 'boolean',
          description: 'Arm native reactive wakeup when the worker finishes in the background (default true). When wakeArmed: true is returned, stop polling and end your turn; Antigravity wakes you via <SYSTEM_MESSAGE>.',
        },
        wait_only: {
          type: 'boolean',
          description: 'When true, do not start a new task; just await a running job (pass job_id or session_id) and return its result.',
        },
        async: {
          type: 'boolean',
          description: 'If true, start in background and return job_id immediately (poll with dsh_status). Default false waits for completion and returns the compact summary.',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'dsh_fanout',
    description:
      'Fan out N independent subtasks to the External Subagent backend (DeepSeek Harness CLI, Codex CLI, or OpenAI-compatible API) in ONE call. Use this instead of multiple synchronous dsh_run calls when work splits across files, modules, bugs, or review angles: Antigravity serializes synchronous MCP calls to the same server, while dsh_fanout launches workers concurrently inside the sidecar. Returns batch_id and member job_ids immediately; up to maxConcurrent workers run at once (panel setting, 1-16; extra tasks queue automatically). With wait_seconds 0 (default) it arms one coalesced native wakeup for the whole batch; when the result reports wakeArmed: true, STOP polling and end your turn, then after the <SYSTEM_MESSAGE> wakeup collect with ONE dsh_wait({ batch_id, until, wait_seconds: 60 }).',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              task: { type: 'string', description: 'Clear, self-contained task brief for this worker.' },
              role: { type: 'string' },
              role_id: { type: 'string', enum: ['research', 'coder', 'debugger', 'tester'] },
              cwd: { type: 'string' },
              permission_mode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
              session_id: { type: 'string' },
              new_session: { type: 'boolean' },
              context_files: { type: 'array', items: { type: 'string' } },
              acceptance_criteria: { type: 'string' },
              output_format: { type: 'string', enum: ['concise', 'bullets', 'table', 'json', 'patch_plan'] },
              max_output_chars: { type: 'number' },
              model_key: { type: 'string' },
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoning_effort: { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
            },
            required: ['task'],
          },
          description: 'Array of 1-32 independent subtasks. Each item is a full dsh_run-like task definition.',
        },
        cwd: { type: 'string', description: 'Default working directory applied to tasks without their own cwd.' },
        role: { type: 'string', description: 'Default role label applied to tasks without their own role.' },
        role_id: { type: 'string', enum: ['research', 'coder', 'debugger', 'tester'], description: 'Default role preset ID applied to tasks without their own role_id.' },
        permission_mode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Default sandbox mode for all tasks (capped by the user permission ceiling).' },
        model_key: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoning_effort: { type: 'string' },
        max_concurrent: { type: 'number', description: 'Optional concurrency for this batch (1..panel maxConcurrent). Defaults to panel maxConcurrent.' },
        until: { type: 'string', enum: ['all', 'any'], description: 'Batch completion condition used when wait_seconds > 0. Default "all".' },
        wait_seconds: { type: 'number', description: 'Optional bounded wait (0-120, default 0 = return immediately with batch_id and queued/running members). For parallel fan-out use 0 so the call returns fast and arms native wakeup; then stop polling and end your turn when wakeArmed: true.' },
        include_results: { type: 'boolean', description: 'Include trimmed finalText results for completed members when waiting.' },
        max_output_chars: { type: 'number', description: 'Per-member result character cap (default 2500).' },
        conversation_id: { type: 'string' },
        notify_on_complete: { type: 'boolean', description: 'Arm native reactive wakeup for this batch (default true). Set false to opt out (e.g. when you will synchronously wait in the same call).' },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'dsh_wait',
    description:
      'Await or inspect a batch of External Subagent jobs (created by dsh_fanout or multiple async dsh_run calls). Pass batch_id or job_ids, until: "all" (default) or "any", and wait_seconds (0-60, default 0 = immediate inspect + arm native wakeup). When members are still pending and notify_on_complete is true, returns wakeArmed: true → STOP polling and end your turn; after the <SYSTEM_MESSAGE> wakeup call dsh_wait again to collect. Returns per-member status and trimmed results for terminal members.',
    inputSchema: {
      type: 'object',
      properties: {
        batch_id: { type: 'string', description: 'Batch ID returned by dsh_fanout.' },
        job_ids: { type: 'array', items: { type: 'string' }, description: 'Optional explicit list of job IDs to await together.' },
        until: { type: 'string', enum: ['all', 'any'], description: 'Return when all members are terminal (default) or as soon as one is terminal.' },
        wait_seconds: { type: 'number', description: 'Seconds to wait (0-60; default 0 = inspect immediately).' },
        include_results: { type: 'boolean', description: 'Include trimmed finalText for completed members (default true).' },
        max_output_chars: { type: 'number', description: 'Per-member result character cap (default 2500).' },
        conversation_id: { type: 'string' },
        notify_on_complete: { type: 'boolean', description: 'Arm native reactive wakeup when members are still pending (default true). With wait_seconds 0 this returns immediately with wakeArmed: true; then stop polling and end your turn.' },
      },
    },
  },
  {
    name: 'dsh_status',
    description:
      'Inspect live progress, recent tool steps, token/cache usage, or final result of an External Subagent job (Codex CLI / DeepSeek Harness / OpenAI API, by job_id), inspect a whole fan-out batch by batch_id, or list recent jobs/batches for this conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Job ID returned by dsh_run or dsh_fanout. Omit to list recent jobs.',
        },
        batch_id: {
          type: 'string',
          description: 'Batch ID returned by dsh_fanout to inspect/wait on all member jobs.',
        },
        conversation_id: {
          type: 'string',
          description: 'Optional Antigravity conversationId filter when listing jobs.',
        },
        wait_seconds: {
          type: 'number',
          description: 'Optional seconds (0-60) to wait for a running job to finish before returning.',
        },
      },
    },
  },
  {
    name: 'dsh_stop',
    description: 'Immediately terminate a running External Subagent process tree (Codex CLI / DeepSeek Harness / OpenAI API) by job_id, or stop an entire fan-out batch by batch_id.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'Job ID of the running External Subagent to terminate.',
        },
        batch_id: {
          type: 'string',
          description: 'Batch ID returned by dsh_fanout to terminate every running member and cancel queued tasks.',
        },
      },
    },
  },
  {
    name: 'dsh_info',
    description: 'Inspect whether External Subagent (Codex CLI / DeepSeek Harness / OpenAI API) is enabled for this conversation, plus the user\'s default model, routing policy (user-locked vs orchestrator-free vs orchestrator-any), allowed free/whitelisted models, role presets, permission ceiling, and anti-ban circuit breakers.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'Optional Antigravity conversationId to inspect.',
        },
      },
    },
  },
  {
    name: 'dsh_ask',
    description: 'Fast single-turn question, architecture check, or second-opinion request on the External Subagent backend (default read-only permission, fresh session, bounded sync wait up to 140s). Use for quick answers only; for substantive coding/exploration tasks use dsh_run or dsh_fanout.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Question or prompt for the subagent.' },
        cwd: { type: 'string', description: 'Optional working directory.' },
        role: { type: 'string', description: 'Optional short role label.' },
        model_key: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoning_effort: { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
        timeout_seconds: { type: 'number', description: 'Sync wait budget in seconds (5-140, default 120).' },
        max_output_chars: { type: 'number' },
        conversation_id: { type: 'string' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'dsh_list_workers',
    description: 'List active and recent External Subagent workers (jobs/batches) for this conversation, plus the native wakeup capability (wakeupCapability) and DSH transport mode.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string' },
        limit: { type: 'number', description: 'Max recent workers to return (1-50, default 15).' },
      },
    },
  },
];

let fallbackManager = null;
function getFallbackManager(configDir) {
  if (!fallbackManager) {
    fallbackManager = createExtSubagentManager({ configDir });
  }
  return fallbackManager;
}

async function callViaBridgeOrLocal(endpoint, payload, { configDir = getExtSubagentDir(), timeoutMs = 300_000 } = {}) {
  const bridge = readBridgeConnection(configDir);
  if (bridge) {
    try {
      return await bridgeHttpRequest({
        port: bridge.port,
        token: bridge.token,
        method: 'POST',
        path: endpoint,
        body: payload,
        timeoutMs,
      });
    } catch {}
  }
  const mgr = getFallbackManager(configDir);
  if (endpoint === '/bridge/info') return { ok: true, snapshot: mgr.getSnapshot(payload.conversationId || '') };
  if (endpoint === '/bridge/run') return await mgr.runTask(payload);
  if (endpoint === '/bridge/fanout') return await mgr.runFanout(payload);
  if (endpoint === '/bridge/wait') return await mgr.waitForBatch(payload);
  if (endpoint === '/bridge/status') {
    if (payload.batchId) {
      const waitSec = Math.max(0, Math.min(60, Number(payload.waitSeconds) || 0));
      const waitRes = await mgr.waitForBatch({ batchId: payload.batchId, until: payload.until || '', waitMs: waitSec * 1000, includeResults: false });
      return waitRes?.ok ? { ok: true, batch: { batch_id: waitRes.batch_id, until: waitRes.until, members: waitRes.members }, wait: waitRes } : waitRes;
    }
    if (payload.jobId) {
      const waitSec = Math.max(0, Math.min(60, Number(payload.waitSeconds) || 0));
      const job = waitSec > 0
        ? await mgr.waitForJob(payload.jobId, waitSec * 1000)
        : mgr.listJobs({ limit: 30 }).find(j => j.jobId === payload.jobId) || null;
      return job ? { ok: true, job } : { ok: false, error: `未找到任务 ${payload.jobId}` };
    }
    return { ok: true, jobs: mgr.listJobs({ conversationId: payload.conversationId || '', limit: 15 }) };
  }
  if (endpoint === '/bridge/stop') return payload.batchId ? mgr.stopBatch(payload.batchId) : mgr.stopJob(payload.jobId || '');
  if (endpoint === '/bridge/wake') return await handleSidecarExternalWake({ dataDir: configDir, batchId: payload.batchId, generation: Number(payload.generation), wakeToken: payload.wakeToken, env: process.env });
  if (endpoint === '/bridge/wake/arm') return await mgr.armBatchWakeup(payload);
  return { ok: false, error: `Unknown endpoint ${endpoint}` };
}

const MCP_PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function computeWakeupCapability(configDir = getExtSubagentDir()) {
  const state = readExtSubagentState(getExtSubagentStatePath(configDir));
  const enabled = state.wakeupEnabled !== false;
  const agentApiAvailable = isAgentApiWakeAvailable(process.env);
  let bridgeReady = false;
  try { bridgeReady = Boolean(readBridgeConnection(configDir)); } catch {}
  let preToolHookConfigured = false;
  try { preToolHookConfigured = isPreToolHookConfigured(MCP_PLUGIN_ROOT); } catch {}
  const via = agentApiAvailable ? 'local-agentapi' : (bridgeReady ? 'bridge' : 'none');
  return {
    enabled,
    nativePushAvailable: enabled && (agentApiAvailable || bridgeReady),
    via,
    bridgeReady,
    agentApiAvailable,
    preToolHookConfigured,
  };
}

function mapWorkerForLlm(j) {
  return {
    job_id: j.jobId,
    session_id: j.sessionId || '',
    status: j.status,
    role: j.role || '',
    model: `${j.provider ? j.provider + '::' : ''}${j.model || ''}`,
    reasoning_effort: j.reasoningEffort || '',
    permission: j.permissionMode || '',
    started_at: j.startedAt || 0,
    duration_s: Number(((j.durationMs || 0) / 1000).toFixed(1)),
    task_preview: String(j.taskPreview || '').slice(0, 120),
  };
}

function resolveWakeOwnerForCall({ configDir, toolName, args = {}, convId = '', extra = {} }) {
  try {
    const members = Array.isArray(args.members) ? args.members.map(m => (m && typeof m === 'object' ? (m.job_id || m.jobId || m.sessionId || '') : m)) : [];
    return resolveVerifiedWakeOwner({
      dataDir: configDir,
      toolName,
      prompt: String(args.task || args.prompt || args.question || ''),
      cwd: String(args.cwd || ''),
      role: String(args.role || extra.role || ''),
      sessionId: String(args.session_id || extra.sessionId || ''),
      memberSessionIds: Array.isArray(args.job_ids) ? args.job_ids : (members.length ? members : (extra.jobIds || [])),
      batchId: String(args.batch_id || extra.batchId || ''),
      explicitId: convId,
      env: process.env,
    });
  } catch {
    return { verified: false, conversationId: '', source: '', reason: 'claim-error' };
  }
}

async function armWakeupForPending({ configDir, convId, toolName, args = {}, batchId = '', jobIds = [], until = 'all', role = '', notifyOnComplete = true, extra = {} } = {}) {
  if (notifyOnComplete === false) {
    return { ok: true, wakeArmed: false, wakeMode: 'fallback', wakeFallbackReason: 'notify_disabled', batch_id: batchId };
  }
  const ids = (Array.isArray(jobIds) ? jobIds : []).map(x => String(x || '').trim()).filter(Boolean);
  if (!ids.length) return { ok: false, wakeArmed: false, wakeFallbackReason: 'no_members' };
  const owner = resolveWakeOwnerForCall({ configDir, toolName, args, convId, extra: { ...extra, batchId, jobIds: ids, role } });
  const ownerConvId = owner.verified ? owner.conversationId : String(convId || '').trim();
  const res = await callViaBridgeOrLocal('/bridge/wake/arm', {
    batchId,
    jobIds: ids,
    until: until === 'any' ? 'any' : 'all',
    conversationId: ownerConvId,
    ownerVerified: Boolean(owner.verified),
    notifyOnComplete: true,
    role,
  }, { configDir, timeoutMs: 15_000 });
  if (!res?.ok) {
    return { ok: false, wakeArmed: false, wakeMode: 'fallback', wakeFallbackReason: res?.error || 'arm_failed', batch_id: res?.batch_id || batchId };
  }
  const wakeArmed = Boolean(res.wakeArmed);
  let reason = res.wakeFallbackReason || '';
  if (!wakeArmed && !reason) reason = owner.verified ? 'wakeup_unavailable' : 'owner_unverified';
  return { ok: true, ...res, wakeArmed, wakeMode: wakeArmed ? 'push' : 'fallback', wakeFallbackReason: reason, ownerSource: owner.source || '' };
}

function appendWakeupLines(lines, { wake, jobIds = [], batchId = '' } = {}) {
  if (!wake) return;
  if (wake.wakeArmed) {
    lines.push(`- wakeup: wakeArmed=true (wakeMode=push) batch_id=${wake.batch_id || batchId || '-'} — STOP polling and end your turn now; Antigravity will wake you via <SYSTEM_MESSAGE> when the worker(s) finish. Then collect with dsh_wait({ "batch_id": ${JSON.stringify(wake.batch_id || batchId || '')}, "include_results": true }) (or dsh_status({ "job_id": ${JSON.stringify(jobIds[0] || '')}, "wait_seconds": 60 })). Do NOT re-dispatch.`);
  } else {
    lines.push(`- wakeup: wakeArmed=false (wakeMode=fallback, reason=${wake.wakeFallbackReason || 'unknown'}) — native push wakeup is unavailable; do NOT tight-poll. Use a bounded dsh_wait({ "batch_id": ${JSON.stringify(wake.batch_id || batchId || '')}, "wait_seconds": 60 }), or dsh_status({ "job_id": ${JSON.stringify(jobIds[0] || '')}, "wait_seconds": 60 }), or schedule a single timer, then collect. Do NOT re-dispatch.`);
  }
}

function formatCompactJobForLlm(job, configDir = '', { wake = null } = {}) {
  if (!job) return 'No job data.';
  const usage = job.usage || {};
  const promptTok = computePromptTokens(usage);
  const cachePct = computeCacheHitPct(usage);
  // Keep inline MCP output under ~5.5K chars so Antigravity delivers it inline without extra output.txt read turns
  const maxText = 5_500;
  let body = String(job.finalText || '');
  if (body.length > maxText) {
    let archiveNote = 'full log visible in AGY Beautify control panel';
    if (configDir && job.jobId) {
      try {
        const outDir = join(configDir, 'dsh-outputs');
        mkdirSync(outDir, { recursive: true });
        const outPath = join(outDir, `${job.jobId}.md`);
        writeFileSync(outPath, body, 'utf8');
        archiveNote = `full text archived at ${outPath} (read only if specific lines are missing)`;
      } catch {}
    }
    body = body.slice(0, maxText) + `\n\n...[trimmed ${body.length - maxText} chars to keep main context lean; ${archiveNote}]`;
  }
  const modelLabel = `${job.provider ? job.provider + '::' : ''}${job.model}${job.isFreeModel ? ' [FREE 0x]' : ''}`;
  const reuseLabel = job.sessionReuseMode === 'auto-sticky'
    ? 'auto-sticky (warm)'
    : job.sessionReuseMode === 'explicit'
      ? 'resumed'
      : 'fresh';
  const backendTag = job.backend === 'codex-cli'
    ? 'OpenAI Codex CLI Subagent'
    : job.backend === 'openai-api'
      ? 'OpenAI API Subagent'
      : 'DeepSeek Harness Subagent';
  const lines = [
    `[${backendTag} · ${job.status}${job.autoFinalized ? ' · auto-finalized' : ''}]`,
    `- job_id: ${job.jobId}`,
    `- session_id: ${job.sessionId || '(none)'} (${reuseLabel})`,
    `- model: ${modelLabel}${job.reasoningEffort ? ` (effort: ${job.reasoningEffort})` : ''} | role: ${job.role}${job.roleId ? ` (${job.roleId})` : ''} | permission: ${job.permissionMode} | duration: ${((job.durationMs || 0) / 1000).toFixed(1)}s`,
    `- tokens: prompt=${promptTok} (cache_read=${usage.cacheReadTokens || 0}, input_cache_hit=${cachePct}%), output=${usage.outputTokens || 0}, total=${usage.totalTokens || 0}`,
  ];
  if (job.policyNote) lines.push(`- policy_note: ${job.policyNote}`);
  if (Array.isArray(job.changedFiles) && job.changedFiles.length > 0) {
    lines.push(`- changed_files (${job.changedFiles.length}): ${job.changedFiles.join(', ')}`);
  }
  if (job.error) lines.push(`- error: ${job.error}`);
  if (job.status === 'timeout' && job.sessionId) {
    lines.push(`- recovery_hint: Warm cached session preserved! Do NOT redo all file reading in the main model — call dsh_run(session_id="${job.sessionId}", task="STOP calling tools; synthesize the complete final answer directly from the files you already read.") to finish in ~15s.`);
  }
  if (job.status === 'running') {
    if (wake?.wakeArmed) {
      lines.push(`- wakeup: wakeArmed=true (wakeMode=push) batch_id=${wake.batch_id || '-'} — STOP polling and end your turn now; Antigravity will wake you via <SYSTEM_MESSAGE> when finished, then collect with dsh_wait({ "batch_id": ${JSON.stringify(wake.batch_id || '')}, "include_results": true }) or dsh_status({ "job_id": ${JSON.stringify(job.jobId)}, "wait_seconds": 60 }). Do NOT re-dispatch dsh_run.`);
    } else if (wake) {
      lines.push(`- wakeup: wakeArmed=false (wakeMode=fallback, reason=${wake.wakeFallbackReason || 'unknown'}) — native push wakeup unavailable; do NOT tight-poll. Use a bounded dsh_status({ "job_id": ${JSON.stringify(job.jobId)}, "wait_seconds": 60 }) or a single schedule timer, then collect. Do NOT re-dispatch dsh_run.`);
    } else {
      lines.push(`- next_action: Job is still running in background (safe early return before host 180s MCP timeout). Do NOT re-dispatch dsh_run; call dsh_status(job_id="${job.jobId}", wait_seconds=60) to collect the final result.`);
    }
    const recent = (job.events || []).slice(-6).map(e => `  • [${e.kind}] ${e.title}${e.detail ? ': ' + e.detail.slice(0, 120) : ''}`);
    if (recent.length) lines.push('- recent_progress:', ...recent);
  } else if (body) {
    lines.push('', '--- Result ---', body);
  }
  return lines.join('\n');
}

function formatFanoutForLlm(res, { wake = null } = {}) {
  if (!res?.ok) return `[DSH Fanout failed] ${res?.error || 'Unknown error'}`;
  const lines = [
    `[DSH Fanout · ${res.batch_id}]`,
    `- batch_id: ${res.batch_id}`,
    `- until: ${res.until} | limit: ${res.limit} | total: ${res.total} | running: ${res.running} | queued: ${res.queued} | completed: ${res.completed} | failed: ${res.failed}`,
    '- members:',
  ];
  for (const m of res.members || []) {
    lines.push(`  - #${m.index + 1} job_id=${m.job_id} status=${m.status} role=${m.role || '-'}${m.session_id ? ` session_id=${m.session_id}` : ''}${m.error ? ` error=${m.error}` : ''} task=${JSON.stringify(String(m.task_preview || '').slice(0, 80))}`);
  }
  if (res.wait) {
    lines.push('', formatWaitForLlm(res.wait, { wake }));
  } else if (wake?.wakeArmed) {
    lines.push('', `- next_action: wakeArmed=true (wakeMode=push) batch_id=${res.batch_id} — STOP polling and end your turn now; Antigravity will wake you via <SYSTEM_MESSAGE>, then collect with dsh_wait({ "batch_id": ${JSON.stringify(res.batch_id)}, "until": ${JSON.stringify(res.until || 'all')}, "include_results": true }). Do NOT re-dispatch the same tasks.`);
  } else if (wake) {
    lines.push('', `- next_action: wakeArmed=false (wakeMode=fallback, reason=${wake.wakeFallbackReason || 'unknown'}) — do NOT tight-poll; use dsh_wait({ "batch_id": ${JSON.stringify(res.batch_id)}, "wait_seconds": 60 }) or a single schedule timer, then collect. Do NOT re-dispatch the same tasks.`);
  } else {
    lines.push('', `- next_action: call dsh_wait({ "batch_id": ${JSON.stringify(res.batch_id)}, "until": ${JSON.stringify(res.until || 'all')}, "wait_seconds": 60 }) to collect results. Do NOT re-dispatch the same tasks.`);
  }
  return lines.join('\n');
}

function formatWaitForLlm(res, { wake = null } = {}) {
  if (!res) return 'No batch data.';
  if (res.ok === false) return `[DSH Batch error] ${res.error || res.code || 'Unknown error'}`;
  const elapsed = (Number(res.elapsed_ms || 0) / 1000).toFixed(1);
  const lines = [
    `[DSH Batch wait${res.batch_id ? ' · ' + res.batch_id : ''} · until=${res.until || 'all'} · reached=${Boolean(res.reached)} · ${elapsed}s]`,
    `- total: ${res.total} | done: ${res.done} | pending: ${res.pending} | failed: ${res.failed}${res.timed_out ? ' | timed_out: true' : ''}`,
  ];
  if (!res.reached && Number(res.pending) > 0) {
    if (wake?.wakeArmed) {
      lines.push(`- wakeup: wakeArmed=true (wakeMode=push) batch_id=${wake.batch_id || res.batch_id || '-'} — STOP polling and end your turn now; Antigravity will wake you via <SYSTEM_MESSAGE>, then call dsh_wait({ "batch_id": ${JSON.stringify(wake.batch_id || res.batch_id || '')}, "until": ${JSON.stringify(res.until || 'all')}, "include_results": true }) to collect. Do NOT re-dispatch.`);
    } else if (wake) {
      lines.push(`- wakeup: wakeArmed=false (wakeMode=fallback, reason=${wake.wakeFallbackReason || 'unknown'}) — do NOT tight-poll; use a bounded dsh_wait(..., wait_seconds: 60) or a single schedule timer, then collect. Do NOT re-dispatch.`);
    } else {
      lines.push(`- next_action: call dsh_wait({ "batch_id": ${JSON.stringify(res.batch_id || '')}, "until": ${JSON.stringify(res.until || 'all')}, "wait_seconds": 60 }) to keep waiting. Do NOT re-dispatch.`);
    }
  }
  let totalChars = lines.join('\n').length;
  const maxTotal = 52000;
  let truncated = false;
  for (const m of res.members || []) {
    const head = `- #${m.index + 1} job_id=${m.job_id} status=${m.status} role=${m.role || '-'}${m.session_id ? ` session_id=${m.session_id}` : ''}${m.duration_s ? ` duration=${m.duration_s}s` : ''}${m.error ? ` error=${m.error}` : ''}`;
    lines.push(head);
    totalChars += head.length;
    if (m.result !== undefined && !truncated) {
      let block = '  --- Result ---\n' + String(m.result).split('\n').map(l => '  ' + l).join('\n');
      if (totalChars + block.length > maxTotal) {
        block = block.slice(0, Math.max(200, maxTotal - totalChars)) + '\n  ...[batch output trimmed to keep main context lean]';
        truncated = true;
      }
      lines.push(block);
      totalChars += block.length;
    } else if (m.status === 'running' || m.status === 'queued') {
      lines.push('  (still running)');
    }
  }
  return lines.join('\n');
}
export async function executeDshMcpTool(name, args = {}, { configDir = getExtSubagentDir() } = {}) {
  const a = args && typeof args === 'object' ? args : {};
  const state = readExtSubagentState(getExtSubagentStatePath(configDir));
  const convId = String(a.conversation_id || state.activeConversationId || '').trim();

  if (name === 'dsh_info') {
    const res = await callViaBridgeOrLocal('/bridge/info', { conversationId: convId }, { configDir, timeoutMs: 10_000 });
    const snap = res?.snapshot;
    if (!snap) {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: res?.error || 'Unable to read status' }) }], isError: true };
    }
    const allowedDetails = (snap.effectiveAllowedModels || []).slice(0, 20).map(key => {
      const m = (snap.catalog?.models || []).find(x => x.key === key);
      return m ? { key: m.key, name: m.name, free: m.free, multiplier: m.creditMultiplier } : { key };
    });
    const summary = {
      enabledForConversation: snap.effective,
      moduleEnabled: snap.moduleEnabled,
      globalEnabled: snap.globalEnabled,
      sessionOverride: snap.override,
      conversationId: snap.conversationId || convId,
      defaultModelKey: snap.dshModelKey,
      defaultModelFree: Boolean(snap.dshModelMeta?.free),
      modelRoutingPolicy: snap.modelRoutingPolicy,
      orchestrationMode: snap.orchestrationMode || 'balanced',
      autoSessionReuse: snap.autoSessionReuse !== false,
      customDirective: snap.customDirective || '',
      allowedModels: allowedDetails,
      rolePresets: snap.rolePresets,
      warmSessions: snap.warmSessions || [],
      cacheStats: {
        convInputCacheHitPct: snap.convStats?.cacheHitPct || 0,
        lastTaskInputCacheHitPct: snap.convStats?.lastCacheHitPct || 0,
        realRuns: snap.convStats?.runs || 0,
      },
      permissionCeiling: snap.permissionMode,
      antiBanGuardrails: {
        maxConcurrent: snap.maxConcurrent,
        cooldownSec: snap.cooldownSec,
        circuitBreakers: snap.circuitBreakers || {},
      },
      cliInstalled: snap.detected?.installed || false,
      codexInstalled: snap.codexDetected?.installed || false,
      apiConnectionCount: (snap.apiConnections || []).filter(c => c.enabled !== false).length,
      anyBackendReady: Boolean(snap.anyBackendReady),
      backend: snap.effectiveBackend || snap.backend || 'deepseek-harness',
      desktopFreeModelCount: snap.detected?.desktopFreeModelCount || 0,
      runningCount: snap.runningCount || 0,
      batches: snap.batches || [],
      lastSessionId: snap.lastSessionId || '',
      dshTransport: snap.dshTransport || 'auto',
      wakeupCapability: computeWakeupCapability(configDir),
      activeWorkers: (snap.recentJobs || []).filter(j => j.status === 'running').map(mapWorkerForLlm),
      recentWorkers: (snap.recentJobs || []).filter(j => j.status !== 'running').slice(0, 10).map(mapWorkerForLlm),
    };
    return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }], isError: false };
  }

  if (name === 'dsh_run') {
    if (!isExtSubagentEffective(state, convId)) {
      return {
        content: [{
          type: 'text',
          text: 'External Subagent (Codex CLI / DeepSeek Harness / OpenAI API) is currently DISABLED in the AGY Beautify control panel for this conversation. Do NOT retry dsh_run; use Antigravity built-in subagents (invoke_subagent) or native tools instead.',
        }],
        isError: true,
      };
    }
    if (a.wait_only) {
      const waitSeconds = Math.max(0, Math.min(60, Number(a.wait_seconds) || Math.round(Number(a.wait_ms) / 1000) || 60));
      let jobId = String(a.job_id || '').trim();
      if (!jobId && a.session_id) {
        const listRes = await callViaBridgeOrLocal('/bridge/status', { jobId: '', conversationId: convId, waitSeconds: 0 }, { configDir, timeoutMs: 15_000 });
        const found = (Array.isArray(listRes?.jobs) ? listRes.jobs : []).find(j => j.sessionId && j.sessionId === String(a.session_id).trim());
        if (found) jobId = found.jobId;
      }
      if (!jobId) return { content: [{ type: 'text', text: 'dsh_run wait_only requires job_id or a known session_id' }], isError: true };
      const res = await callViaBridgeOrLocal('/bridge/status', { jobId, conversationId: convId, waitSeconds }, { configDir, timeoutMs: (waitSeconds + 15) * 1000 });
      if (!res?.ok || !res.job) return { content: [{ type: 'text', text: res?.error || `未找到任务 ${jobId}` }], isError: true };
      let wake = null;
      if (res.job.status === 'running') {
        wake = await armWakeupForPending({ configDir, convId, toolName: 'dsh_run', args: a, batchId: a.batch_id || '', jobIds: [jobId], until: 'all', notifyOnComplete: a.notify_on_complete !== false, role: res.job.role || a.role || '', extra: { sessionId: a.session_id || '' } });
      }
      return { content: [{ type: 'text', text: formatCompactJobForLlm(res.job, configDir, { wake }) }], isError: false };
    }
    const waitMs = a.wait_ms !== undefined ? Math.max(0, Math.min(140_000, Number(a.wait_ms) || 0)) : 0;
    // /bridge/run returns immediately for async dispatches and within syncWaitMs otherwise,
    // so this HTTP timeout only needs to cover the bounded sync wait plus process startup.
    const timeoutMs = Math.max(60_000, waitMs + 120_000);
    const res = await callViaBridgeOrLocal('/bridge/run', {
      task: a.task,
      cwd: a.cwd || '',
      role: a.role || '',
      roleId: a.role_id || '',
      modelKey: a.model_key || '',
      provider: a.provider || '',
      model: a.model || '',
      permissionMode: a.permission_mode || '',
      reasoningEffort: a.reasoning_effort || '',
      sessionId: a.session_id || '',
      newSession: Boolean(a.new_session),
      contextFiles: Array.isArray(a.context_files) ? a.context_files : [],
      acceptanceCriteria: a.acceptance_criteria || '',
      outputFormat: a.output_format || '',
      maxOutputChars: Number(a.max_output_chars) || 0,
      conversationId: convId,
      async: Boolean(a.async) || (a.wait_ms !== undefined && waitMs === 0),
      syncWaitMs: waitMs,
      fromPanel: false,
    }, { configDir, timeoutMs });
    if (!res?.ok && !res?.job) {
      return {
        content: [{ type: 'text', text: `External subagent failed: ${res?.error || 'Unknown error'}` }],
        isError: true,
      };
    }
    const jobStatus = res.job?.status || '';
    let wake = null;
    if (jobStatus === 'running' || res.stillRunning) {
      const jobId = res.job?.jobId || '';
      wake = await armWakeupForPending({
        configDir,
        convId,
        toolName: 'dsh_run',
        args: a,
        batchId: a.batch_id || '',
        jobIds: jobId ? [jobId] : [],
        until: 'all',
        notifyOnComplete: a.notify_on_complete !== false,
        role: a.role || res.job?.role || '',
        extra: { sessionId: a.session_id || '' },
      });
    }
    return {
      content: [{ type: 'text', text: formatCompactJobForLlm(res.job, configDir, { wake }) }],
      isError: !res.ok && jobStatus !== 'running',
    };
  }

  if (name === 'dsh_fanout') {
    if (!isExtSubagentEffective(state, convId)) {
      return {
        content: [{
          type: 'text',
          text: 'External Subagent (Codex CLI / DeepSeek Harness / OpenAI API) is currently DISABLED in the AGY Beautify control panel for this conversation. Do NOT retry dsh_fanout; use Antigravity built-in subagents (invoke_subagent) or native tools instead.',
        }],
        isError: true,
      };
    }
    const waitSec = Math.max(0, Math.min(120, Number(a.wait_seconds) || 0));
    const includeResults = a.include_results !== undefined ? Boolean(a.include_results) : waitSec > 0;
    const res = await callViaBridgeOrLocal('/bridge/fanout', {
      tasks: Array.isArray(a.tasks) ? a.tasks : [],
      defaults: {
        cwd: a.cwd || '',
        role: a.role || '',
        roleId: a.role_id || '',
        permissionMode: a.permission_mode || '',
        modelKey: a.model_key || '',
        provider: a.provider || '',
        model: a.model || '',
        reasoningEffort: a.reasoning_effort || '',
      },
      conversationId: convId,
      maxConcurrent: Number(a.max_concurrent) || 0,
      until: a.until || 'all',
      waitMs: waitSec * 1000,
      includeResults,
      maxOutputChars: Number(a.max_output_chars) || 0,
      fromPanel: false,
    }, { configDir, timeoutMs: (waitSec + 30) * 1000 });
    if (!res?.ok) {
      return {
        content: [{ type: 'text', text: `External subagent fanout failed: ${res?.error || 'Unknown error'}` }],
        isError: true,
      };
    }
    const members = Array.isArray(res.members) ? res.members : [];
    const jobIds = members.map(m => m.job_id).filter(Boolean);
    const hasPending = members.some(m => m.status === 'running' || m.status === 'queued') || Boolean(res.wait && !res.wait.reached && Number(res.wait.pending) > 0);
    let wake = null;
    if (hasPending) {
      wake = await armWakeupForPending({
        configDir,
        convId,
        toolName: 'dsh_fanout',
        args: a,
        batchId: res.batch_id || '',
        jobIds,
        until: res.until || a.until || 'all',
        notifyOnComplete: a.notify_on_complete !== false,
        role: a.role || '',
      });
    }
    return {
      content: [{ type: 'text', text: formatFanoutForLlm(res, { wake }) }],
      isError: false,
    };
  }

  if (name === 'dsh_wait') {
    const waitSec = Math.max(0, Math.min(60, Number(a.wait_seconds) || 0));
    const includeResults = a.include_results !== false;
    const res = await callViaBridgeOrLocal('/bridge/wait', {
      batchId: a.batch_id || '',
      jobIds: Array.isArray(a.job_ids) ? a.job_ids : [],
      until: a.until || '',
      waitMs: waitSec * 1000,
      includeResults,
      maxOutputChars: Number(a.max_output_chars) || 0,
    }, { configDir, timeoutMs: (waitSec + 20) * 1000 });
    if (!res?.ok) {
      return { content: [{ type: 'text', text: `Batch wait failed: ${res?.error || 'Unknown error'}` }], isError: true };
    }
    let wake = null;
    if (!res.reached && Number(res.pending) > 0) {
      const memberIds = (res.members || []).map(m => m.job_id).filter(Boolean);
      wake = await armWakeupForPending({
        configDir,
        convId,
        toolName: 'dsh_wait',
        args: a,
        batchId: res.batch_id || a.batch_id || '',
        jobIds: memberIds.length ? memberIds : (Array.isArray(a.job_ids) ? a.job_ids : []),
        until: res.until || a.until || 'all',
        notifyOnComplete: a.notify_on_complete !== false,
      });
    }
    return { content: [{ type: 'text', text: formatWaitForLlm(res, { wake }) }], isError: false };
  }
  if (name === 'dsh_ask') {
    if (!isExtSubagentEffective(state, convId)) {
      return {
        content: [{ type: 'text', text: 'External Subagent (Codex CLI / DeepSeek Harness / OpenAI API) is currently DISABLED in the AGY Beautify control panel for this conversation. Do NOT retry dsh_ask; use native tools instead.' }],
        isError: true,
      };
    }
    const question = String(a.prompt || a.question || '').trim();
    if (!question) return { content: [{ type: 'text', text: 'dsh_ask requires a non-empty prompt.' }], isError: true };
    const waitSec = Math.max(5, Math.min(140, Number(a.timeout_seconds) || 120));
    const timeoutMs = (waitSec + 20) * 1000;
    const res = await callViaBridgeOrLocal('/bridge/run', {
      task: question,
      cwd: a.cwd || '',
      role: a.role || '快问快答',
      roleId: '',
      modelKey: a.model_key || '',
      provider: a.provider || '',
      model: a.model || '',
      permissionMode: 'read-only',
      reasoningEffort: a.reasoning_effort || '',
      sessionId: '',
      newSession: true,
      contextFiles: [],
      outputFormat: 'concise',
      maxOutputChars: Number(a.max_output_chars) || 2000,
      conversationId: convId,
      async: false,
      syncWaitMs: waitSec * 1000,
      timeoutSec: Math.max(60, waitSec + 30),
      fromPanel: false,
    }, { configDir, timeoutMs });
    if (!res?.ok && !res?.job) {
      return { content: [{ type: 'text', text: `dsh_ask failed: ${res?.error || 'Unknown error'}` }], isError: true };
    }
    const jobStatus = res.job?.status || '';
    let wake = null;
    if (jobStatus === 'running' || res.stillRunning) {
      const jobId = res.job?.jobId || '';
      wake = await armWakeupForPending({ configDir, convId, toolName: 'dsh_ask', args: a, jobIds: jobId ? [jobId] : [], until: 'all', notifyOnComplete: a.notify_on_complete !== false, role: a.role || '快问快答' });
    }
    return { content: [{ type: 'text', text: formatCompactJobForLlm(res.job, configDir, { wake }) }], isError: !res.ok && jobStatus !== 'running' };
  }

  if (name === 'dsh_list_workers') {
    const res = await callViaBridgeOrLocal('/bridge/info', { conversationId: convId }, { configDir, timeoutMs: 10_000 });
    const snap = res?.snapshot;
    if (!snap) {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: res?.error || 'Unable to read status' }) }], isError: true };
    }
    const limit = Math.max(1, Math.min(50, Number(a.limit) || 15));
    const recent = Array.isArray(snap.recentJobs) ? snap.recentJobs : [];
    const payload = {
      ok: true,
      enabledForConversation: snap.effective,
      backend: snap.effectiveBackend || snap.backend || 'deepseek-harness',
      dshTransport: snap.dshTransport || 'auto',
      defaultModelKey: snap.dshModelKey,
      permissionCeiling: snap.permissionMode,
      wakeupCapability: computeWakeupCapability(configDir),
      activeWorkers: recent.filter(j => j.status === 'running').map(mapWorkerForLlm),
      recentWorkers: recent.filter(j => j.status !== 'running').slice(0, limit).map(mapWorkerForLlm),
      batches: snap.batches || [],
    };
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: false };
  }

  if (name === 'dsh_status') {
    const waitSeconds = Math.max(0, Math.min(60, Number(a.wait_seconds) || 0));
    if (a.batch_id) {
      const res = await callViaBridgeOrLocal('/bridge/wait', { batchId: a.batch_id, until: '', waitMs: waitSeconds * 1000, includeResults: false }, { configDir, timeoutMs: (waitSeconds + 15) * 1000 });
      if (!res?.ok) return { content: [{ type: 'text', text: res?.error || 'Batch lookup failed' }], isError: true };
      return { content: [{ type: 'text', text: formatWaitForLlm(res) }], isError: false };
    }
    const res = await callViaBridgeOrLocal('/bridge/status', {
      jobId: a.job_id || '',
      conversationId: convId,
      waitSeconds,
    }, { configDir, timeoutMs: (waitSeconds + 15) * 1000 });
    if (!res?.ok) {
      return { content: [{ type: 'text', text: res?.error || 'Status lookup failed' }], isError: true };
    }
    if (res.job) {
      return { content: [{ type: 'text', text: formatCompactJobForLlm(res.job, configDir) }], isError: false };
    }
    const list = Array.isArray(res.jobs) ? res.jobs : [];
    const brief = list.map(j => ({
      job_id: j.jobId,
      status: j.status,
      role: j.role,
      model: `${j.provider ? j.provider + '::' : ''}${j.model}`,
      reasoning_effort: j.reasoningEffort || '',
      free: Boolean(j.isFreeModel),
      session_id: j.sessionId,
      session_reuse: j.sessionReuseMode || 'fresh',
      duration_s: Number(((j.durationMs || 0) / 1000).toFixed(1)),
      prompt_tokens: computePromptTokens(j.usage),
      cache_read: j.usage?.cacheReadTokens || 0,
      input_cache_hit_pct: computeCacheHitPct(j.usage),
      output_tokens: j.usage?.outputTokens || 0,
    }));
    return { content: [{ type: 'text', text: JSON.stringify(brief, null, 2) }], isError: false };
  }

  if (name === 'dsh_stop') {
    if (!a.job_id && !a.batch_id) {
      return { content: [{ type: 'text', text: 'dsh_stop requires job_id or batch_id' }], isError: true };
    }
    const res = await callViaBridgeOrLocal('/bridge/stop', a.batch_id ? { batchId: a.batch_id } : { jobId: a.job_id || '' }, { configDir, timeoutMs: 10_000 });
    return {
      content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      isError: !res?.ok,
    };
  }

  return {
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    isError: true,
  };
}

export async function handleMcpJsonRpc(msg, opts = {}) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  const okRes = result => (hasId ? { jsonrpc: '2.0', id, result } : null);
  const errRes = (code, message) => (hasId ? { jsonrpc: '2.0', id, error: { code, message } } : null);

  if (method === 'initialize') {
    return okRes({
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method === 'initialized') {
    return null;
  }
  if (method === 'ping') {
    return okRes({});
  }
  if (method === 'tools/list') {
    return okRes({ tools: DSH_MCP_TOOLS });
  }
  if (method === 'tools/call') {
    const toolName = String(params?.name || '');
    const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    try {
      const result = await executeDshMcpTool(toolName, toolArgs, opts);
      return okRes(result);
    } catch (err) {
      return okRes({
        content: [{ type: 'text', text: `Tool error: ${err?.message || String(err)}` }],
        isError: true,
      });
    }
  }
  if (!hasId) return null;
  return errRes(-32601, `Method not found: ${method}`);
}

function startStdioServer() {
  ensureLoopbackNoProxy();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let inFlight = 0;
  let stdinClosed = false;
  const maybeExit = () => {
    if (stdinClosed && inFlight <= 0) {
      fallbackManager?.stopAllJobs?.();
      process.exit(0);
    }
  };
  const writeMsg = obj => {
    if (!obj) return;
    try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch {}
  };
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    inFlight++;
    void handleMcpJsonRpc(parsed)
      .then(writeMsg)
      .catch(err => {
        if (parsed?.id !== undefined && parsed?.id !== null) {
          writeMsg({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: err?.message || 'Internal error' } });
        }
      })
      .finally(() => {
        inFlight--;
        maybeExit();
      });
  });
  rl.on('close', () => {
    stdinClosed = true;
    maybeExit();
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      fallbackManager?.stopAllJobs?.();
      process.exit(0);
    });
  }
}

const isEntry = (() => {
  try {
    return Boolean(process.argv[1]) && process.argv[1].replace(/\\/g, '/').endsWith('/dsh_mcp_server.mjs');
  } catch {
    return false;
  }
})();

if (isEntry) {
  startStdioServer();
}