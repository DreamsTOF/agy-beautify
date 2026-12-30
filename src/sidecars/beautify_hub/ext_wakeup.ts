// agy-beautify native external-worker wakeup state machine.
// Ported 1:1 from agy-powertools/lib/external-wakeup.mjs (MIT) and adapted for agy-beautify:
//   * Wake files live under <dataDir>/wakeup/ (owner-claims.json, batches/<batchId>.json).
//     defaultDataDir() is the agy-beautify config dir: ~/.gemini/config/agy-beautify.
//   * canonicalToolName() recognises beautify's dsh_* tools (dsh_run / dsh_fanout / dsh_wait /
//     dsh_status / dsh_stop / dsh_info / dsh_ask / dsh_list_workers), including prefixed MCP
//     forms such as mcp__agy-dsh-subagent__dsh_run and call_mcp_tool ToolName="dsh_run".
//   * Batch records keep the powertools field name `sessionId`; for beautify its semantic is the
//     worker jobId (dsh-ab12cd34, cdx-xxxxxxxx, api-xxxxxxxx, batch-xxxxxxxx). The same holds for
//     member.sessionId, memberSessionIds, ackedSessionIds and ready[].sessionId.
//   * Wake envelopes use the beautify header, event `dsh_worker_ready` and dsh_wait nextStep text.
//   * The native wakeup switch is <dataDir>/settings.json `extSubagentWakeup` (missing or non-false
//     means enabled).
//   * Delivery goes through the beautify bridge (<dataDir>/dsh-bridge.json -> POST /bridge/wake
//     with the x-bridge-token header) and falls back to local agentapi send-message.
// Self-contained: Node built-ins only, no imports from other repo modules.
import { execFile } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
// Compiled module lives at <pluginRoot>/sidecars/beautify_hub/ext_wakeup.mjs.
export const DEFAULT_PLUGIN_ROOT = resolve(MODULE_DIR, '../..');

export const WAKEUP_DIR_NAME = 'wakeup';
export const OWNER_CLAIMS_FILE_NAME = 'owner-claims.json';
export const BATCHES_DIR_NAME = 'batches';
export const BRIDGE_FILE_NAME = 'dsh-bridge.json';
export const OWNER_CLAIM_TTL_MS = 30_000;
export const SOLE_CLAIM_WINDOW_MS = 5_000;
export const MAX_OWNER_CLAIMS = 64;
export const MAX_BATCH_FILES = 128;
export const STALE_BATCH_MAX_AGE_MS = 24 * 60 * 60_000;
export const DEFAULT_AGENTAPI_TIMEOUT_MS = 15_000;
export const MAX_WAKEUP_ENVELOPE_CHARS = 1800;
export const MAX_ROLE_CHARS = 60;

const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
const SAFE_BATCH_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$/;
const SAFE_WAKE_TOKEN_RE = /^[a-f0-9]{32,64}$/i;
const SAFE_PROMPT_HASH_RE = /^[a-f0-9]{64}$/i;
const CANONICAL_TOOL_RE = /(?:^|[_:/. -])(dsh_(?:run|fanout|wait|status|stop|info|ask|list_workers))$/i;
const ALLOWED_TERMINAL_STATUSES = new Set(['completed', 'failed', 'aborted', 'timeout', 'stale', 'missing']);
const ACKABLE_STATES = new Set(['armed', 'claimed', 'dispatching', 'sent', 'delivery_unknown', 'fallback']);
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

// Tool names that must be covered by the PreToolUse matcher for owner claims to be recorded.
// dsh_wait is also reachable through the lazy call_mcp_tool wrapper, so matching either form counts.
const HOOK_PROBE_RUN_NAMES = ['dsh_run', 'mcp__agy-dsh-subagent__dsh_run', 'agy-beautify_agy-dsh-subagent_dsh_run'];
const HOOK_PROBE_WAIT_NAMES = ['dsh_wait', 'mcp__agy-dsh-subagent__dsh_wait', 'agy-beautify_agy-dsh-subagent_dsh_wait', 'call_mcp_tool'];

function syncWaitMs(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Fallback spin wait when Atomics.wait is unavailable.
    }
  }
}

function nowValue(now) {
  if (typeof now === 'function') {
    const v = Number(now());
    return Number.isFinite(v) ? v : Date.now();
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

function renameBackoffMs(attempt, remaining) {
  return Math.min(remaining, 10 * (attempt + 1) + Math.random() * 15, 120);
}

// Inlined equivalent of agy-powertools/lib/atomic-fs.mjs atomicWriteJson so this module stays
// self-contained. Windows rename retries cover AV/indexer handles on the destination file.
function atomicWriteFile(filePath, content, { encoding = 'utf8', mode }: any = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const writeOpts: any = { flag: 'wx', encoding, ...(mode != null ? { mode } : {}) };
    writeFileSync(temp, content, writeOpts);
    if (process.platform !== 'win32' && mode != null) {
      try { chmodSync(temp, mode); } catch {}
    }
    const retryUntil = performance.now() + 1500;
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, filePath);
        renamed = true;
        break;
      } catch (err) {
        const remaining = retryUntil - performance.now();
        if (process.platform !== 'win32' || !RETRYABLE_RENAME_CODES.has(err?.code) || remaining <= 0) throw err;
        syncWaitMs(renameBackoffMs(attempt, remaining));
      }
    }
    if (process.platform !== 'win32' && mode != null) {
      try { chmodSync(filePath, mode); } catch {}
    }
  } finally {
    if (!renamed) {
      try { unlinkSync(temp); } catch {}
    }
  }
}

function atomicWriteJson(filePath, data, opts: any = {}) {
  const { pretty = true, ...writeOpts } = opts || {};
  const serialized = (pretty === false ? JSON.stringify(data) : JSON.stringify(data, null, 2)) + '\n';
  return atomicWriteFile(filePath, serialized, { encoding: 'utf8', ...writeOpts });
}

// Minimal inline secret redaction for wake transport errors (agentapi stderr).
function redactSensitiveText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
  const BEARER_RE = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi;
  const CREDENTIAL_VALUE_RE = /((?:api[_-]?key|(?:access|refresh|auth|id)[_-]?token|client[_-]?secret|secret|password|passwd|token)["']?[ \t]*[:=][ \t]*)[^\s"']+/gi;
  const CREDENTIAL_URL_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;
  const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
  const TOKEN_RE = /(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{30,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})/g;
  return raw
    .replace(PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(CREDENTIAL_VALUE_RE, '$1[REDACTED]')
    .replace(CREDENTIAL_URL_RE, '$1[REDACTED]@')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(TOKEN_RE, '[REDACTED_SECRET]');
}

export function defaultDataDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'agy-beautify');
}

export function normalizeWakeConversationId(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim();
  if (!clean || clean.startsWith('-')) return '';
  return SAFE_CONVERSATION_ID_RE.test(clean) ? clean : '';
}

export function normalizeBatchId(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim();
  if (!clean || clean.startsWith('-')) return '';
  return SAFE_BATCH_ID_RE.test(clean) ? clean : '';
}

export function normalizeSafeSessionId(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim();
  if (!clean || clean.startsWith('-')) return '';
  return SAFE_SESSION_ID_RE.test(clean) ? clean : '';
}

export function allocateBatchId() {
  return `batch_${randomBytes(8).toString('hex')}`;
}

export function allocateRunId() {
  return `run_${randomBytes(8).toString('hex')}`;
}

export function hashPrompt(prompt) {
  if (typeof prompt !== 'string') return '';
  const clean = prompt.trim();
  if (!clean) return '';
  return createHash('sha256').update(clean, 'utf8').digest('hex');
}

export function normalizeCwdForMatch(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return '';
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function sanitizeRole(raw) {
  if (typeof raw !== 'string') return 'External Worker';
  const cleaned = raw.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'External Worker';
  return cleaned.slice(0, MAX_ROLE_CHARS);
}

export function sanitizeTitle(raw, fallback = 'External Worker Ready') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 120) : fallback;
}

export function canonicalToolName(raw) {
  if (typeof raw !== 'string') return '';
  const lower = raw.trim().toLowerCase();
  if (!lower) return '';
  const match = CANONICAL_TOOL_RE.exec(lower);
  return match ? match[1] : '';
}

function normalizeMemberSessionKey(memberSessionIds) {
  if (!Array.isArray(memberSessionIds) || !memberSessionIds.length) return '';
  const clean = [...new Set(memberSessionIds.map(normalizeSafeSessionId).filter(Boolean))].sort();
  return clean.length ? clean.slice(0, 32).join(',') : '';
}

export function ownerClaimsPath(dataDir = defaultDataDir()) {
  return join(dataDir, WAKEUP_DIR_NAME, OWNER_CLAIMS_FILE_NAME);
}

export function batchesDir(dataDir = defaultDataDir()) {
  return join(dataDir, WAKEUP_DIR_NAME, BATCHES_DIR_NAME);
}

export function batchFilePath(dataDir = defaultDataDir(), batchId = '') {
  const clean = normalizeBatchId(batchId);
  if (!clean) return '';
  return join(batchesDir(dataDir), `${clean}.json`);
}

function withFileLock(lockPath, fn, { timeoutMs = 1000, staleMs = 5000, requireLock = false }: any = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = performance.now() + timeoutMs;
  let acquired = false;
  let attempt = 0;

  while (performance.now() < deadline) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') break;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {
        continue;
      }
      attempt += 1;
      syncWaitMs(Math.min(25, 5 + attempt * 3));
    }
  }

  if (requireLock && !acquired) throw new Error('Wake batch lock unavailable');
  try {
    return fn();
  } finally {
    if (acquired) {
      try { unlinkSync(lockPath); } catch {}
    }
  }
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isFreshClaim(claim, nowMs) {
  if (!claim || typeof claim !== 'object') return false;
  if (!normalizeWakeConversationId(claim.conversationId)) return false;
  const ts = Number(claim.ts);
  if (!Number.isFinite(ts)) return false;
  if (nowMs - ts > OWNER_CLAIM_TTL_MS) return false;
  if (ts - nowMs > 5_000) return false;
  const expiresAt = Number(claim.expiresAt);
  if (Number.isFinite(expiresAt) && expiresAt > 0 && nowMs > expiresAt) return false;
  return true;
}

function readClaimsUnlocked(filePath, nowMs) {
  const parsed = readJsonSafe(filePath);
  const raw = Array.isArray(parsed?.claims) ? parsed.claims : [];
  return raw.filter(c => isFreshClaim(c, nowMs)).slice(-MAX_OWNER_CLAIMS);
}

export function recordOwnerClaim({
  dataDir = defaultDataDir(),
  conversationId,
  toolCallId = '',
  toolName = '',
  prompt = '',
  promptHash = '',
  cwd = '',
  role = '',
  sessionId = '',
  memberSessionIds = [],
  batchId = '',
  now = Date.now
}: any = {}) {
  const cleanConvId = normalizeWakeConversationId(conversationId);
  if (!cleanConvId) {
    return { ok: false, reason: 'invalid-conversation-id' };
  }
  const nowMs = nowValue(now);
  const cleanTool = canonicalToolName(toolName) || (typeof toolName === 'string' ? toolName.trim().slice(0, 80) : '');
  const cleanHash = typeof promptHash === 'string' && SAFE_PROMPT_HASH_RE.test(promptHash.trim())
    ? promptHash.trim().toLowerCase()
    : hashPrompt(prompt);
  const cleanToolCallId = typeof toolCallId === 'string' ? toolCallId.trim().slice(0, 128) : '';
  const cleanSessionId = normalizeSafeSessionId(sessionId);
  const cleanBatchId = normalizeBatchId(batchId);
  const memberKey = normalizeMemberSessionKey(memberSessionIds);
  const filePath = ownerClaimsPath(dataDir);

  const claim = {
    id: randomBytes(8).toString('hex'),
    conversationId: cleanConvId,
    toolCallId: cleanToolCallId,
    toolName: cleanTool,
    promptHash: cleanHash,
    cwd: normalizeCwdForMatch(cwd),
    role: typeof role === 'string' ? role.trim().slice(0, 80) : '',
    sessionId: cleanSessionId,
    ...(memberKey ? { memberKey } : {}),
    batchId: cleanBatchId,
    ts: nowMs,
    expiresAt: nowMs + OWNER_CLAIM_TTL_MS
  };

  withFileLock(`${filePath}.lock`, () => {
    const existing = readClaimsUnlocked(filePath, nowMs).filter(
      c => !(cleanToolCallId && c.toolCallId && c.toolCallId === cleanToolCallId)
    );
    existing.push(claim);
    const bounded = existing.slice(-MAX_OWNER_CLAIMS);
    atomicWriteJson(filePath, { version: 1, claims: bounded }, { mode: 0o600, pretty: false });
  });

  return { ok: true, claim };
}

function pickUniqueOwnerClaim(candidates) {
  if (!candidates.length) return { matched: null, ambiguous: false };
  const owners = new Set(candidates.map(c => c.conversationId));
  if (owners.size > 1) return { matched: null, ambiguous: true };
  const sorted = [...candidates].sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
  return { matched: sorted[0], ambiguous: false };
}

function hasClaimConflict(claim, { promptHash, cwd, role, sessionId, batchId, memberKey }) {
  if (batchId && claim.batchId && claim.batchId !== batchId) return true;
  if (sessionId && claim.sessionId && claim.sessionId !== sessionId) return true;
  if (memberKey && claim.memberKey && claim.memberKey !== memberKey) return true;
  if (promptHash && claim.promptHash && claim.promptHash !== promptHash) return true;
  if (cwd && claim.cwd && claim.cwd !== cwd) return true;
  if (role && claim.role && claim.role !== role) return true;
  return false;
}

export function consumeOwnerClaim({
  dataDir = defaultDataDir(),
  toolName = '',
  prompt = '',
  promptHash = '',
  cwd = '',
  role = '',
  sessionId = '',
  memberSessionIds = [],
  batchId = '',
  now = Date.now
}: any = {}) {
  const filePath = ownerClaimsPath(dataDir);
  if (!existsSync(filePath)) {
    return { verified: false, conversationId: '', source: '' };
  }

  const nowMs = nowValue(now);
  const cleanTool = canonicalToolName(toolName) || (typeof toolName === 'string' ? toolName.trim() : '');
  const targetPromptHash = typeof promptHash === 'string' && SAFE_PROMPT_HASH_RE.test(promptHash.trim())
    ? promptHash.trim().toLowerCase()
    : hashPrompt(prompt);
  const targetCwd = normalizeCwdForMatch(cwd);
  const targetRole = typeof role === 'string' ? role.trim().slice(0, 80) : '';
  const targetSessionId = normalizeSafeSessionId(sessionId);
  const targetBatchId = normalizeBatchId(batchId);
  const targetMemberKey = normalizeMemberSessionKey(memberSessionIds);
  const targetAttrs = {
    promptHash: targetPromptHash,
    cwd: targetCwd,
    role: targetRole,
    sessionId: targetSessionId,
    batchId: targetBatchId,
    memberKey: targetMemberKey
  };

  return withFileLock(`${filePath}.lock`, () => {
    const parsed = readJsonSafe(filePath);
    const rawClaims = Array.isArray(parsed?.claims) ? parsed.claims : [];
    const fresh = rawClaims.filter(c => isFreshClaim(c, nowMs));

    const toolMatches = cleanTool
      ? fresh.filter(c => {
          const ct = canonicalToolName(c.toolName) || String(c.toolName || '').trim();
          return !ct || ct === cleanTool;
        })
      : fresh;

    let selected = null;
    let ambiguous = false;

    const tryCandidates = candidates => {
      if (selected || ambiguous || !candidates.length) return;
      const res = pickUniqueOwnerClaim(candidates);
      if (res.ambiguous) ambiguous = true;
      else if (res.matched) selected = res.matched;
    };

    if (targetBatchId) {
      tryCandidates(toolMatches.filter(c => c.batchId && c.batchId === targetBatchId));
    }

    if (targetSessionId) {
      tryCandidates(toolMatches.filter(c => c.sessionId && c.sessionId === targetSessionId));
    }

    if (targetMemberKey) {
      tryCandidates(toolMatches.filter(c => c.memberKey && c.memberKey === targetMemberKey));
    }

    if (targetPromptHash) {
      const byPrompt = toolMatches.filter(
        c => c.promptHash && c.promptHash === targetPromptHash && !hasClaimConflict(c, targetAttrs)
      );
      if (byPrompt.length) {
        const refined = byPrompt.filter(c => {
          const cwdOk = !targetCwd || !c.cwd || c.cwd === targetCwd;
          const roleOk = !targetRole || !c.role || c.role === targetRole;
          return cwdOk && roleOk;
        });
        tryCandidates(refined.length ? refined : byPrompt);
      }
    }

    if (!selected && !ambiguous) {
      const recentWindow = toolMatches.filter(c => (nowMs - Number(c.ts)) <= SOLE_CLAIM_WINDOW_MS);
      const nonConflicting = recentWindow.filter(c => !hasClaimConflict(c, targetAttrs));
      const allOwnersInWindow = new Set(recentWindow.map(c => c.conversationId));
      if (nonConflicting.length === 1 && allOwnersInWindow.size === 1) {
        selected = nonConflicting[0];
      }
    }

    if (!selected) {
      if (fresh.length !== rawClaims.length) {
        atomicWriteJson(filePath, { version: 1, claims: fresh.slice(-MAX_OWNER_CLAIMS) }, { mode: 0o600, pretty: false });
      }
      return { verified: false, conversationId: '', source: '' };
    }

    const remaining = fresh.filter(c => c !== selected && c.id !== selected.id);
    atomicWriteJson(filePath, { version: 1, claims: remaining.slice(-MAX_OWNER_CLAIMS) }, { mode: 0o600, pretty: false });

    return {
      verified: true,
      conversationId: selected.conversationId,
      source: 'pre-tool-hook',
      toolCallId: selected.toolCallId || ''
    };
  });
}

export function resolveVerifiedWakeOwner({
  dataDir = defaultDataDir(),
  toolName = '',
  prompt = '',
  promptHash = '',
  cwd = '',
  role = '',
  sessionId = '',
  memberSessionIds = [],
  batchId = '',
  explicitId = '',
  meta = null,
  env = process.env,
  now = Date.now
}: any = {}) {
  const claimed = consumeOwnerClaim({
    dataDir,
    toolName,
    prompt,
    promptHash,
    cwd,
    role,
    sessionId,
    memberSessionIds,
    batchId,
    now
  });
  if (claimed.verified) {
    return claimed;
  }

  const envConvId = normalizeWakeConversationId(env?.ANTIGRAVITY_CONVERSATION_ID);
  if (envConvId) {
    const cleanExplicit = normalizeWakeConversationId(explicitId)
      || normalizeWakeConversationId(meta?.parentConversationId)
      || normalizeWakeConversationId(meta?.conversationId)
      || normalizeWakeConversationId(meta?.cascadeId);
    if (!cleanExplicit || cleanExplicit === envConvId) {
      return {
        verified: true,
        conversationId: envConvId,
        source: 'env-conversation-id',
        toolCallId: ''
      };
    }
  }

  return {
    verified: false,
    conversationId: '',
    source: '',
    reason: 'owner_unverified'
  };
}

function normalizeBatchMembers(members = [], existingMembers = []) {
  const bySession = new Map();
  for (const item of Array.isArray(existingMembers) ? existingMembers : []) {
    const sid = normalizeSafeSessionId(item?.sessionId);
    if (!sid) continue;
    bySession.set(sid, {
      sessionId: sid,
      runId: normalizeSafeSessionId(item?.runId || ''),
      role: sanitizeRole(item?.role || '')
    });
  }
  for (const item of Array.isArray(members) ? members : []) {
    const sid = normalizeSafeSessionId(item?.sessionId);
    if (!sid) continue;
    const prev = bySession.get(sid);
    const nextRunId = normalizeSafeSessionId(item?.runId || '') || prev?.runId || '';
    const nextRole = (typeof item?.role === 'string' && item.role.trim())
      ? sanitizeRole(item.role)
      : (prev?.role || 'External Worker');
    bySession.set(sid, {
      sessionId: sid,
      runId: nextRunId,
      role: nextRole
    });
  }
  return [...bySession.values()];
}

function pruneOldBatchesBestEffort(dataDir, nowMs) {
  const dir = batchesDir(dataDir);
  if (!existsSync(dir)) return;
  try {
    const entries = readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => {
        const full = join(dir, name);
        try {
          const st = statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    if (entries.length <= MAX_BATCH_FILES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remaining = entries.length;
    for (const entry of entries) {
      const parsed = readJsonSafe(entry.full);
      const isTerminal = parsed && parsed.state !== 'armed' && parsed.state !== 'claimed' && parsed.state !== 'dispatching';
      const isStale = (nowMs - entry.mtimeMs) > STALE_BATCH_MAX_AGE_MS;
      if (isStale || (remaining > MAX_BATCH_FILES && isTerminal)) {
        try { unlinkSync(entry.full); remaining -= 1; } catch {}
      }
      if (remaining <= MAX_BATCH_FILES) break;
    }
  } catch {}
}

export function readBatch({ dataDir = defaultDataDir(), batchId = '' }: any = {}) {
  const filePath = batchFilePath(dataDir, batchId);
  if (!filePath) return null;
  return readJsonSafe(filePath);
}

export function createOrUpdateBatch({
  dataDir = defaultDataDir(),
  batchId = '',
  members = [],
  until = 'all',
  ownerConversationId = '',
  ownerVerified = false,
  notifyOnComplete = true,
  autoSingleWorker = false,
  now = Date.now
}: any = {}) {
  const nowMs = nowValue(now);
  const cleanBatchId = normalizeBatchId(batchId) || allocateBatchId();
  const filePath = batchFilePath(dataDir, cleanBatchId);
  const cleanUntil = until === 'any' ? 'any' : 'all';
  const cleanOwner = normalizeWakeConversationId(ownerConversationId);
  const wantNotify = notifyOnComplete !== false;

  const saved = withFileLock(`${filePath}.lock`, () => {
    const existing = readJsonSafe(filePath);
    const mergedMembers = normalizeBatchMembers(members, existing?.members || []);
    const existingOwner = normalizeWakeConversationId(existing?.ownerConversationId || '');
    const existingVerified = existing?.ownerVerified === true && Boolean(existingOwner);

    let finalOwner = '';
    let finalVerified = false;
    if (ownerVerified === true && cleanOwner) {
      finalOwner = cleanOwner;
      finalVerified = true;
    } else if (existingVerified && (!cleanOwner || cleanOwner === existingOwner)) {
      finalOwner = existingOwner;
      finalVerified = true;
    } else {
      finalOwner = cleanOwner || existingOwner;
      finalVerified = false;
    }

    const canArm = wantNotify && finalVerified && Boolean(finalOwner);
    const isNew = !existing;
    let generation = Number.isInteger(existing?.generation) && existing.generation > 0 ? existing.generation : 1;
    let wakeToken = typeof existing?.wakeToken === 'string' && SAFE_WAKE_TOKEN_RE.test(existing.wakeToken)
      ? existing.wakeToken
      : randomBytes(16).toString('hex');
    let state = canArm ? 'armed' : 'fallback';
    let ackedSessionIds = Array.isArray(existing?.ackedSessionIds) ? [...existing.ackedSessionIds] : [];

    if (!isNew) {
      if (canArm) {
        if (existing.state !== 'armed') {
          generation += 1;
          wakeToken = randomBytes(16).toString('hex');
          ackedSessionIds = [];
        }
        state = 'armed';
      } else {
        state = existing.state === 'acked' || existing.state === 'suppressed' ? existing.state : 'fallback';
      }
    }

    const record = {
      version: 1,
      batchId: cleanBatchId,
      generation,
      wakeToken,
      until: cleanUntil,
      members: mergedMembers,
      ownerConversationId: finalOwner,
      ownerVerified: finalVerified,
      notifyOnComplete: wantNotify,
      autoSingleWorker: Boolean(autoSingleWorker && mergedMembers.length <= 1),
      state,
      ready: Array.isArray(existing?.ready) && (state !== 'armed' || existing.state === 'armed') ? existing.ready : [],
      pendingCount: mergedMembers.length,
      ackedSessionIds,
      createdAt: Number(existing?.createdAt) || nowMs,
      updatedAt: nowMs,
      claimedAt: state === 'armed' ? null : (existing?.claimedAt ?? null),
      dispatchedAt: state === 'armed' ? null : (existing?.dispatchedAt ?? null),
      sentAt: state === 'armed' ? null : (existing?.sentAt ?? null),
      ackedAt: state === 'acked' ? (existing?.ackedAt ?? nowMs) : null,
      suppressedAt: state === 'suppressed' ? (existing?.suppressedAt ?? nowMs) : null,
      lastError: state === 'armed' ? '' : (existing?.lastError || '')
    };

    atomicWriteJson(filePath, record, { mode: 0o600, pretty: false });
    return record;
  }, { requireLock: true });

  pruneOldBatchesBestEffort(dataDir, nowMs);
  return saved;
}

export function listArmedBatchesForSession({
  dataDir = defaultDataDir(),
  sessionId = '',
  runId = ''
}: any = {}) {
  const cleanSessionId = normalizeSafeSessionId(sessionId);
  if (!cleanSessionId) return [];
  const cleanRunId = normalizeSafeSessionId(runId);
  const dir = batchesDir(dataDir);
  if (!existsSync(dir)) return [];

  const matched = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const batch = readJsonSafe(join(dir, name));
    if (!batch || batch.state !== 'armed' || !Array.isArray(batch.members)) continue;
    const hasMember = batch.members.some(
      m => m?.sessionId === cleanSessionId && (!m.runId || !cleanRunId || m.runId === cleanRunId)
    );
    if (hasMember) matched.push(batch);
  }
  return matched;
}

function normalizeMemberStatusMap(memberStatuses) {
  const map = new Map();
  if (memberStatuses instanceof Map) {
    for (const [k, v] of memberStatuses.entries()) {
      const sid = normalizeSafeSessionId(k);
      if (sid && v && typeof v === 'object') map.set(sid, v);
    }
    return map;
  }
  if (Array.isArray(memberStatuses)) {
    for (const item of memberStatuses) {
      const sid = normalizeSafeSessionId(item?.sessionId);
      if (sid) map.set(sid, item);
    }
    return map;
  }
  if (memberStatuses && typeof memberStatuses === 'object') {
    for (const [k, v] of Object.entries(memberStatuses)) {
      const sid = normalizeSafeSessionId(k);
      if (sid && v && typeof v === 'object') map.set(sid, v);
    }
  }
  return map;
}

function normalizeTerminalStatus(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim().toLowerCase();
  return ALLOWED_TERMINAL_STATUSES.has(clean) ? clean : '';
}

export function evaluateBatchWakeup({
  dataDir = defaultDataDir(),
  batchId = '',
  memberStatuses = {},
  expectedGeneration,
  now = Date.now
}: any = {}) {
  const filePath = batchFilePath(dataDir, batchId);
  if (!filePath || !existsSync(filePath)) {
    return { shouldDispatch: false, reason: 'batch-not-found', batch: null };
  }

  const nowMs = nowValue(now);
  const statusMap = normalizeMemberStatusMap(memberStatuses);

  return withFileLock(`${filePath}.lock`, () => {
    const batch = readJsonSafe(filePath);
    if (!batch) {
      return { shouldDispatch: false, reason: 'batch-not-found', batch: null };
    }
    if (batch.state !== 'armed') {
      return { shouldDispatch: false, reason: `state-${batch.state}`, batch };
    }
    if (expectedGeneration !== undefined && batch.generation !== expectedGeneration) {
      return { shouldDispatch: false, reason: 'generation-mismatch', batch };
    }
    if (batch.notifyOnComplete === false) {
      return { shouldDispatch: false, reason: 'notify-disabled', batch };
    }
    const recipientId = normalizeWakeConversationId(batch.ownerConversationId);
    if (batch.ownerVerified !== true || !recipientId) {
      return { shouldDispatch: false, reason: 'owner-unverified', batch };
    }
    const members = Array.isArray(batch.members) ? batch.members : [];
    if (!members.length) {
      return { shouldDispatch: false, reason: 'no-members', batch };
    }

    const recorded = normalizeMemberStatusMap(batch.ready);
    const ready = [];
    let pendingCount = 0;

    for (const member of members) {
      const sid = normalizeSafeSessionId(member?.sessionId);
      if (!sid) continue;
      const pinnedRunId = normalizeSafeSessionId(member?.runId || '');
      const saved = recorded.get(sid);
      const entry = saved && (!pinnedRunId || saved.runId === pinnedRunId) ? saved : statusMap.get(sid);
      const statusRunId = normalizeSafeSessionId(entry?.runId || '');
      const altRunId = normalizeSafeSessionId(entry?.altRunId || '');
      const runMatches = !pinnedRunId || !statusRunId || statusRunId === pinnedRunId || (altRunId && altRunId === pinnedRunId);
      const terminalStatus = runMatches ? normalizeTerminalStatus(entry?.status) : '';

      if (terminalStatus) {
        ready.push({
          sessionId: sid,
          ...(pinnedRunId || statusRunId ? { runId: pinnedRunId || statusRunId } : {}),
          status: terminalStatus,
          role: sanitizeRole(entry?.role || member?.role || '')
        });
      } else {
        pendingCount += 1;
      }
    }

    const until = batch.until === 'any' ? 'any' : 'all';
    const conditionMet = until === 'any'
      ? ready.length >= 1
      : (ready.length > 0 && pendingCount === 0);

    if (!conditionMet) {
      return {
        shouldDispatch: false,
        reason: 'condition-not-met',
        ready,
        pendingCount,
        batch
      };
    }

    // Atomic state transition: armed -> claimed -> dispatching
    const claimed = {
      ...batch,
      state: 'claimed',
      // A send reservation left by a crashed process must not block this cycle.
      sendInProgress: false,
      agentApiRetryable: false,
      claimedAt: nowMs,
      ready,
      pendingCount,
      updatedAt: nowMs
    };
    const dispatching = {
      ...claimed,
      state: 'dispatching',
      dispatchedAt: nowMs,
      updatedAt: nowMs
    };
    atomicWriteJson(filePath, dispatching, { mode: 0o600, pretty: false });

    return {
      shouldDispatch: true,
      batchId: dispatching.batchId,
      generation: dispatching.generation,
      wakeToken: dispatching.wakeToken,
      recipientId,
      until,
      ready,
      pendingCount
    };
  }, { requireLock: true });
}

export function markBatchDispatched({
  dataDir = defaultDataDir(),
  batchId = '',
  generation = 1,
  ok = false,
  error = '',
  fromAgentApi = false,
  undelivered = false,
  retryable = false,
  now = Date.now
}: any = {}) {
  const filePath = batchFilePath(dataDir, batchId);
  if (!filePath || !existsSync(filePath)) {
    return { ok: false, reason: 'batch-not-found' };
  }
  const nowMs = nowValue(now);

  return withFileLock(`${filePath}.lock`, () => {
    const batch = readJsonSafe(filePath);
    if (!batch) return { ok: false, reason: 'batch-not-found' };
    if (batch.generation !== generation) return { ok: false, reason: 'generation-mismatch', batch };
    const dispatchable = batch.state === 'claimed' || batch.state === 'dispatching';
    const canRecord = fromAgentApi
      ? batch.sendInProgress === true && (dispatchable || batch.state === 'delivery_unknown')
      : dispatchable;
    if (!canRecord) {
      return { ok: true, preserved: true, batch };
    }
    let state = 'delivery_unknown';
    if (ok) state = 'sent';
    else if (retryable) state = dispatchable ? 'dispatching' : 'fallback';
    else if (undelivered && !batch.sendInProgress) state = 'fallback';
    // An attempted send can explain what a launch failure or a lost response could not.
    const lastError = fromAgentApi && (!retryable || !dispatchable) ? error : (batch.lastError || error);
    const next = {
      ...batch,
      state,
      ...(fromAgentApi ? { sendInProgress: false, agentApiRetryable: retryable && dispatchable } : {}),
      sentAt: ok === true ? nowMs : (batch.sentAt ?? null),
      lastError: ok ? '' : String(lastError || 'dispatch-failed').slice(0, 240),
      updatedAt: nowMs
    };
    atomicWriteJson(filePath, next, { mode: 0o600, pretty: false });
    return { ok: true, batch: next };
  }, { requireLock: true });
}

export function markBatchAcked({
  dataDir = defaultDataDir(),
  batchId = '',
  sessionId = '',
  runId = '',
  now = Date.now
}: any = {}) {
  const nowMs = nowValue(now);
  const cleanBatchId = normalizeBatchId(batchId);
  const cleanSessionId = normalizeSafeSessionId(sessionId);
  const cleanRunId = normalizeSafeSessionId(runId);
  const ackedBatchIds = [];

  if (cleanBatchId) {
    const filePath = batchFilePath(dataDir, cleanBatchId);
    if (filePath && existsSync(filePath)) {
      withFileLock(`${filePath}.lock`, () => {
        const batch = readJsonSafe(filePath);
        if (!batch || !ACKABLE_STATES.has(batch.state)) return;
        const memberSids = (Array.isArray(batch.members) ? batch.members : [])
          .map(m => normalizeSafeSessionId(m?.sessionId))
          .filter(Boolean);
        const ackedSet = new Set([...(Array.isArray(batch.ackedSessionIds) ? batch.ackedSessionIds : []), ...memberSids]);
        const next = {
          ...batch,
          state: 'acked',
          ackedSessionIds: [...ackedSet],
          ackedAt: nowMs,
          updatedAt: nowMs
        };
        atomicWriteJson(filePath, next, { mode: 0o600, pretty: false });
        ackedBatchIds.push(cleanBatchId);
      });
    }
  }

  if (cleanSessionId) {
    const dir = batchesDir(dataDir);
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        const filePath = join(dir, name);
        const preview = readJsonSafe(filePath);
        if (!preview || !ACKABLE_STATES.has(preview.state)) continue;
        if (cleanBatchId && preview.batchId === cleanBatchId) continue;
        const members = Array.isArray(preview.members) ? preview.members : [];
        const matchesMember = members.some(
          m => m?.sessionId === cleanSessionId && (!m.runId || !cleanRunId || m.runId === cleanRunId)
        );
        if (!matchesMember) continue;

        withFileLock(`${filePath}.lock`, () => {
          const batch = readJsonSafe(filePath);
          if (!batch || !ACKABLE_STATES.has(batch.state)) return;
          const bMembers = Array.isArray(batch.members) ? batch.members : [];
          const ackedSet = new Set(Array.isArray(batch.ackedSessionIds) ? batch.ackedSessionIds : []);
          ackedSet.add(cleanSessionId);
          const allMembersAcked = bMembers.length > 0 && bMembers.every(m => ackedSet.has(m.sessionId));
          const next = {
            ...batch,
            ackedSessionIds: [...ackedSet],
            ...(allMembersAcked ? { state: 'acked', ackedAt: nowMs } : {}),
            updatedAt: nowMs
          };
          atomicWriteJson(filePath, next, { mode: 0o600, pretty: false });
          if (allMembersAcked) ackedBatchIds.push(batch.batchId);
        });
      }
    }
  }

  return { ackedBatchIds };
}

/**
 * Records one terminal member outcome on a batch so a reconciled crash survives a
 * later read even if the worker's live-status file is swept away.
 * For beautify `member.sessionId` is the worker jobId.
 */
export function recordBatchMemberResult({
  dataDir = defaultDataDir(),
  batchId = '',
  generation,
  member = {},
  status = '',
  runId = '',
  role = '',
  now = Date.now
}: any = {}) {
  const filePath = batchFilePath(dataDir, batchId);
  if (!filePath || !existsSync(filePath)) return { ok: false, reason: 'batch-not-found' };
  const sid = normalizeSafeSessionId(member?.sessionId);
  const cleanStatus = normalizeTerminalStatus(status);
  if (!sid || !cleanStatus) return { ok: false, reason: 'invalid-member-result' };
  const nowMs = nowValue(now);

  return withFileLock(`${filePath}.lock`, () => {
    const batch = readJsonSafe(filePath);
    if (!batch) return { ok: false, reason: 'batch-not-found' };
    if (batch.state !== 'armed') return { ok: false, reason: 'batch-not-armed' };
    if (generation !== undefined && batch.generation !== generation) return { ok: false, reason: 'generation-mismatch' };
    const batchMembers = Array.isArray(batch.members) ? batch.members : [];
    const cleanRunId = normalizeSafeSessionId(runId) || normalizeSafeSessionId(member?.runId || '');
    const currentMember = batchMembers.find(entry => entry?.sessionId === sid);
    if (!currentMember || (currentMember.runId && currentMember.runId !== cleanRunId)) {
      return { ok: false, reason: 'member-run-mismatch' };
    }
    const readyBefore = Array.isArray(batch.ready) ? batch.ready : [];
    if (readyBefore.some(item => item?.sessionId === sid && (item.runId || '') === cleanRunId)) {
      return { ok: false, reason: 'already-recorded' };
    }
    const ready = readyBefore.filter(item => normalizeSafeSessionId(item?.sessionId) !== sid);
    ready.push({
      sessionId: sid,
      ...(cleanRunId ? { runId: cleanRunId } : {}),
      status: cleanStatus,
      role: sanitizeRole(role || member?.role || '')
    });
    const next = {
      ...batch,
      ready,
      updatedAt: nowMs
    };
    atomicWriteJson(filePath, next, { mode: 0o600, pretty: false });
    return { ok: true, batchId: batch.batchId, ready, status: cleanStatus, sessionId: sid };
  }, { requireLock: true });
}

/**
 * Atomically claims an armed batch for dispatch. `evaluateBatchWakeup` performs the
 * armed -> claimed -> dispatching transition, so this wrapper only surfaces the claim
 * tokens when that transition really happened.
 */
export function claimBatchForDispatch({
  dataDir = defaultDataDir(),
  batchId = '',
  memberStatuses = {},
  expectedGeneration,
  now = Date.now
}: any = {}) {
  const evaluated = evaluateBatchWakeup({ dataDir, batchId, memberStatuses, expectedGeneration, now });
  if (!evaluated?.shouldDispatch) {
    return {
      ok: false,
      reason: evaluated?.reason || 'condition-not-met',
      ready: Array.isArray(evaluated?.ready) ? evaluated.ready : [],
      pendingCount: Number(evaluated?.pendingCount) || 0,
      batch: evaluated?.batch || null
    };
  }
  return {
    ok: true,
    batchId: evaluated.batchId,
    generation: evaluated.generation,
    wakeToken: evaluated.wakeToken,
    recipientId: evaluated.recipientId,
    until: evaluated.until,
    ready: evaluated.ready,
    pendingCount: evaluated.pendingCount
  };
}

/**
 * Beautify keeps worker jobs in sidecar process memory (there are no persisted
 * external-workers/live-status or sessions files to reconcile), so the powertools dead-host
 * sweep is intentionally reduced here: only a dispatching batch whose previous agentapi wake
 * could not start (agentApiRetryable === true) is retried while a wake transport is available.
 * `isPidAlive` is accepted for powertools call-site compatibility and intentionally unused.
 */
export async function reconcileDeadWorkerBatches({
  dataDir = defaultDataDir(),
  env = process.env,
  execFileFn = execFile,
  isPidAlive = undefined,
  canContinue = () => true,
  now = Date.now
}: any = {}) {
  void isPidAlive;
  const result = { ok: true, skipped: false, recorded: [], dispatchedBatchIds: [] };
  if (!readNativeWakeupSetting(dataDir)) {
    return { ...result, skipped: true, reason: 'setting-disabled' };
  }
  const dir = batchesDir(dataDir);
  let batchNames;
  try {
    batchNames = (await readdir(dir)).filter(name => name.endsWith('.json'));
  } catch {
    return { ...result, reason: 'no-batches' };
  }

  for (const name of batchNames) {
    if (!canContinue()) break;
    const batch = await readFile(join(dir, name), 'utf8').then(JSON.parse).catch(() => null);
    if (!canContinue()) break;
    if (!batch || batch.ownerVerified !== true || batch.notifyOnComplete === false) continue;
    const batchId = normalizeBatchId(batch.batchId);
    if (!batchId || name !== `${batchId}.json`) continue;
    if (batch.state !== 'dispatching' || batch.agentApiRetryable !== true) continue;
    if (!isAgentApiWakeAvailable(env)) continue;
    try {
      const wake = await handleSidecarExternalWake({
        dataDir, batchId, generation: batch.generation, wakeToken: batch.wakeToken, env, execFileFn, now
      });
      if (wake.ok && !wake.skipped) result.dispatchedBatchIds.push(batchId);
    } catch {
      // A contended batch does not prevent other batches from being serviced.
    }
  }
  return result;
}

export function supersedeAutoSingleBatches({
  dataDir = defaultDataDir(),
  excludeBatchId = '',
  sessionIds = [],
  now = Date.now
}: any = {}) {
  const sessionSet = new Set((Array.isArray(sessionIds) ? sessionIds : []).map(normalizeSafeSessionId).filter(Boolean));
  if (!sessionSet.size) return { suppressedBatchIds: [] };
  const cleanExclude = normalizeBatchId(excludeBatchId);
  const dir = batchesDir(dataDir);
  if (!existsSync(dir)) return { suppressedBatchIds: [] };
  const nowMs = nowValue(now);
  const suppressedBatchIds = [];

  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const filePath = join(dir, name);
    const preview = readJsonSafe(filePath);
    if (!preview || preview.batchId === cleanExclude || preview.autoSingleWorker !== true) continue;
    if (preview.state !== 'armed' && preview.state !== 'claimed') continue;
    const members = Array.isArray(preview.members) ? preview.members : [];
    if (members.length !== 1 || !sessionSet.has(members[0]?.sessionId)) continue;

    withFileLock(`${filePath}.lock`, () => {
      const batch = readJsonSafe(filePath);
      if (!batch || batch.autoSingleWorker !== true || (batch.state !== 'armed' && batch.state !== 'claimed')) return;
      const next = {
        ...batch,
        state: 'suppressed',
        suppressedAt: nowMs,
        suppressedBy: cleanExclude || 'batch-group',
        updatedAt: nowMs
      };
      atomicWriteJson(filePath, next, { mode: 0o600, pretty: false });
      suppressedBatchIds.push(batch.batchId);
    });
  }

  return { suppressedBatchIds };
}

export function suppressBatchesForShutdown({
  dataDir = defaultDataDir(),
  sessionIds = [],
  batchIds = [],
  now = Date.now
}: any = {}) {
  const sessionSet = new Set((Array.isArray(sessionIds) ? sessionIds : []).map(normalizeSafeSessionId).filter(Boolean));
  const batchSet = new Set((Array.isArray(batchIds) ? batchIds : []).map(normalizeBatchId).filter(Boolean));
  if (!sessionSet.size && !batchSet.size) return { suppressedBatchIds: [] };

  const dir = batchesDir(dataDir);
  if (!existsSync(dir)) return { suppressedBatchIds: [] };
  const nowMs = nowValue(now);
  const suppressedBatchIds = [];

  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const filePath = join(dir, name);
    const preview = readJsonSafe(filePath);
    if (!preview || (preview.state !== 'armed' && preview.state !== 'claimed' && preview.state !== 'dispatching')) continue;
    const matchesBatch = batchSet.has(preview.batchId);
    const matchesSession = Array.isArray(preview.members) && preview.members.some(m => sessionSet.has(m?.sessionId));
    if (!matchesBatch && !matchesSession) continue;

    withFileLock(`${filePath}.lock`, () => {
      const batch = readJsonSafe(filePath);
      if (!batch || (batch.state !== 'armed' && batch.state !== 'claimed' && batch.state !== 'dispatching')) return;
      const next = {
        ...batch,
        state: 'suppressed',
        suppressedAt: nowMs,
        suppressedBy: 'shutdown',
        updatedAt: nowMs
      };
      atomicWriteJson(filePath, next, { mode: 0o600, pretty: false });
      suppressedBatchIds.push(batch.batchId);
    });
  }

  return { suppressedBatchIds };
}

export function buildSafeWakeupTitle({ ready = [], pendingCount = 0 }: any = {}) {
  const count = Array.isArray(ready) ? ready.length : 0;
  if (count === 1 && !(Number(pendingCount) > 0)) {
    return 'External Worker Ready';
  }
  if (count > 1) {
    return sanitizeTitle(`External Workers Ready (${count})`);
  }
  return 'External Worker Ready';
}

export function buildSafeWakeupEnvelope({
  batchId = '',
  generation = 1,
  ready = [],
  pendingCount = 0,
  until = 'all'
}: any = {}) {
  const cleanBatchId = normalizeBatchId(batchId) || 'batch_unknown';
  const cleanGen = Number.isInteger(generation) && generation > 0 ? generation : 1;
  const cleanUntil = until === 'any' ? 'any' : 'all';
  const cleanPending = Number.isInteger(pendingCount) && pendingCount >= 0 ? pendingCount : 0;

  const safeReady = [];
  for (const item of Array.isArray(ready) ? ready : []) {
    if (safeReady.length >= 20) break;
    const sid = normalizeSafeSessionId(item?.sessionId);
    if (!sid) continue;
    const runId = normalizeSafeSessionId(item?.runId || '');
    const status = normalizeTerminalStatus(item?.status) || 'completed';
    const role = sanitizeRole(item?.role || '');
    safeReady.push({
      sessionId: sid,
      ...(runId ? { runId } : {}),
      status,
      role
    });
  }

  const nextStep = (safeReady.length === 1 && cleanPending === 0)
    ? `Call dsh_wait({ batch_id: "${cleanBatchId}" }) to retrieve the completed worker result.`
    : `Call dsh_wait({ batch_id: "${cleanBatchId}" }) to retrieve the completed worker results.`;

  const formatEnvelope = readyList => {
    const metadata = {
      v: 1,
      event: 'dsh_worker_ready',
      batchId: cleanBatchId,
      generation: cleanGen,
      until: cleanUntil,
      ready: readyList,
      pendingCount: cleanPending
    };
    return `[agy-beautify external-worker wakeup]\n${JSON.stringify(metadata)}\nNext step: ${nextStep}`;
  };

  let trimmedReady = safeReady;
  let envelope = formatEnvelope(trimmedReady);
  while (envelope.length > MAX_WAKEUP_ENVELOPE_CHARS && trimmedReady.length > 1) {
    trimmedReady = trimmedReady.slice(0, trimmedReady.length - 1);
    envelope = formatEnvelope(trimmedReady);
  }
  if (envelope.length > MAX_WAKEUP_ENVELOPE_CHARS) {
    envelope = envelope.slice(0, MAX_WAKEUP_ENVELOPE_CHARS);
  }
  return envelope;
}

export function isAgentApiWakeAvailable(env = process.env) {
  const exe = typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : '';
  const addr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  return Boolean(exe && addr);
}

function invokeExecFile(execFileFn, exe, args, opts) {
  if (execFileFn === execFile || execFileFn.length >= 4) {
    return new Promise((resolvePromise, rejectPromise) => {
      execFileFn(exe, args, opts, (err, stdout, stderr) => {
        if (err) rejectPromise(Object.assign(err, { stderr }));
        else resolvePromise({ stdout, stderr });
      });
    });
  }
  return Promise.resolve(execFileFn(exe, args, opts));
}

export async function sendAgentApiWakeMessage({
  recipientId,
  title = 'External Worker Ready',
  content,
  env = process.env,
  execFileFn = execFile,
  timeoutMs = DEFAULT_AGENTAPI_TIMEOUT_MS
}: any = {}) {
  const cleanRecipient = normalizeWakeConversationId(recipientId);
  if (!cleanRecipient) {
    return { ok: false, code: 'invalid-recipient', error: 'Invalid recipient conversation ID' };
  }
  if (!isAgentApiWakeAvailable(env)) {
    return { ok: false, code: 'agentapi-unavailable', error: 'ANTIGRAVITY_AGENTAPI_EXE or ANTIGRAVITY_LS_ADDRESS is unavailable' };
  }
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, code: 'invalid-content', error: 'Wake message content must be non-empty' };
  }

  const exe = env.ANTIGRAVITY_AGENTAPI_EXE.trim();
  const safeTitle = sanitizeTitle(title);
  const safeContent = content.slice(0, MAX_WAKEUP_ENVELOPE_CHARS);
  const args = ['agentapi', 'send-message', '--title', safeTitle, cleanRecipient, safeContent];
  const opts = {
    env,
    windowsHide: true,
    shell: false,
    timeout: Math.max(1000, Number(timeoutMs) || DEFAULT_AGENTAPI_TIMEOUT_MS)
  };

  try {
    await invokeExecFile(execFileFn, exe, args, opts);
    return { ok: true, recipientId: cleanRecipient };
  } catch (err) {
    // Only a spawn error proves that the command could not have delivered the wake.
    const spawnFailed = err?.syscall?.startsWith('spawn ') && ['ENOENT', 'EACCES', 'ENOEXEC'].includes(err.code);
    const exitDetail = err?.signal ? `signal ${err.signal}` : err?.code;
    const summary = exitDetail ? `agentapi send-message failed (${exitDetail})` : (err?.message || String(err));
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
    return {
      ok: false,
      code: spawnFailed ? 'agentapi-not-started' : 'agentapi-failed',
      error: redactSensitiveText(stderr ? `${summary}: ${stderr}` : summary).replace(/\s+/g, ' ').slice(0, 240)
    };
  }
}

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

export async function handleSidecarExternalWake({
  dataDir = defaultDataDir(),
  batchId,
  generation,
  wakeToken,
  env = process.env,
  execFileFn = execFile,
  now = Date.now
}: any = {}): Promise<any> {
  const cleanBatchId = normalizeBatchId(batchId);
  const cleanGen = Number(generation);
  const cleanToken = typeof wakeToken === 'string' ? wakeToken.trim() : '';

  if (!cleanBatchId || !Number.isInteger(cleanGen) || cleanGen <= 0 || !SAFE_WAKE_TOKEN_RE.test(cleanToken)) {
    return {
      status: 400,
      ok: false,
      code: 'invalid-wake-request',
      error: 'Invalid batchId, generation, or wakeToken'
    };
  }

  const filePath = batchFilePath(dataDir, cleanBatchId);
  const batch = readJsonSafe(filePath);
  if (!batch) {
    return {
      status: 404,
      ok: false,
      code: 'batch-not-found',
      error: 'Batch not found'
    };
  }

  if (batch.generation !== cleanGen || !safeTokenEquals(batch.wakeToken, cleanToken)) {
    return {
      status: 403,
      ok: false,
      code: 'invalid-wake-token',
      error: 'Wake token or generation mismatch'
    };
  }

  const recipientId = normalizeWakeConversationId(batch.ownerConversationId);
  if (batch.ownerVerified !== true || !recipientId) {
    return {
      status: 403,
      ok: false,
      code: 'owner-unverified',
      error: 'Batch owner is not verified'
    };
  }

  if (batch.state === 'acked' || batch.state === 'suppressed' || batch.state === 'sent') {
    return {
      status: 200,
      ok: true,
      skipped: true,
      reason: `already-${batch.state}`
    };
  }

  if (batch.state !== 'dispatching' && batch.state !== 'claimed') {
    return {
      status: 409,
      ok: false,
      code: 'batch-not-dispatching',
      error: `Batch state is ${batch.state}`
    };
  }

  if (!isAgentApiWakeAvailable(env)) {
    return {
      status: 503,
      ok: false,
      code: 'agentapi-unavailable',
      error: 'ANTIGRAVITY_AGENTAPI_EXE or ANTIGRAVITY_LS_ADDRESS is unavailable'
    };
  }

  const content = buildSafeWakeupEnvelope({
    batchId: batch.batchId,
    generation: batch.generation,
    ready: batch.ready,
    pendingCount: batch.pendingCount,
    until: batch.until
  });
  const title = buildSafeWakeupTitle({
    ready: batch.ready,
    pendingCount: batch.pendingCount
  });

  const reserved = withFileLock(`${filePath}.lock`, () => {
    const current = readJsonSafe(filePath);
    if (!current || current.generation !== cleanGen || !safeTokenEquals(current.wakeToken, cleanToken)) return false;
    if (current.state !== 'dispatching' && current.state !== 'claimed') return false;
    if (current.sendInProgress === true) return false;
    atomicWriteJson(filePath, { ...current, sendInProgress: true }, { mode: 0o600, pretty: false });
    return true;
  }, { requireLock: true });
  if (!reserved) {
    return { status: 409, ok: false, code: 'batch-send-conflict', error: 'Batch wake is already in progress or no longer dispatchable' };
  }

  const sendRes = await sendAgentApiWakeMessage({
    recipientId,
    title,
    content,
    env,
    execFileFn
  });

  const retryable = sendRes.code === 'agentapi-not-started';
  markBatchDispatched({
    dataDir,
    batchId: batch.batchId,
    generation: batch.generation,
    ok: sendRes.ok,
    error: sendRes.error || '',
    fromAgentApi: true,
    retryable,
    now
  });

  if (retryable) return { status: 503, ...sendRes };

  if (!sendRes.ok) {
    return {
      status: 502,
      ok: false,
      code: sendRes.code || 'agentapi-failed',
      error: sendRes.error || 'Failed to dispatch wake message'
    };
  }

  return {
    status: 200,
    ok: true,
    dispatched: true,
    recipientId
  };
}

/** Reads <dataDir>/dsh-bridge.json ({ port, token, pid }) written by the beautify sidecar bridge. */
export function readBridgeConnection(dataDir = defaultDataDir()) {
  const bridgePath = join(dataDir, BRIDGE_FILE_NAME);
  try {
    if (!existsSync(bridgePath)) return null;
    const data = JSON.parse(readFileSync(bridgePath, 'utf8'));
    const port = Number(data?.port);
    const token = typeof data?.token === 'string' ? data.token : '';
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) return null;
    return { port, token, pid: Number(data?.pid) || 0 };
  } catch {
    return null;
  }
}

/**
 * Delivers one wake: POST http://127.0.0.1:<bridge.port>/bridge/wake with the x-bridge-token
 * header (the bridge route forwards the body to handleSidecarExternalWake), then falls back to
 * local agentapi send-message when the bridge is missing, unreachable, stale or lacks agentapi.
 * markBatchDispatched semantics match powertools: an agentapi launch failure is retryable, an
 * attempted-but-failed send becomes delivery_unknown and is never retried.
 */
export async function dispatchWakeViaBridgeOrLocal({
  dataDir = defaultDataDir(),
  batchId,
  generation,
  wakeToken,
  env = process.env,
  fetchFn = globalThis.fetch,
  execFileFn = execFile,
  now = Date.now
}: any = {}) {
  let launchFailure;

  const recordFailure = (result, { undelivered = false }: any = {}) => {
    const saved = markBatchDispatched({ dataDir, batchId, generation, error: result.error, undelivered, now });
    if (saved.ok && saved.batch?.lastError) {
      return { ...result, error: saved.batch.lastError };
    }
    return result;
  };

  const bridge = readBridgeConnection(dataDir);
  if (bridge && typeof fetchFn === 'function') {
    let response = null;
    try {
      response = await fetchFn(`http://127.0.0.1:${bridge.port}/bridge/wake`, {
        method: 'POST',
        headers: {
          'x-bridge-token': bridge.token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ batchId, generation, wakeToken }),
        redirect: 'error',
        signal: AbortSignal.timeout(DEFAULT_AGENTAPI_TIMEOUT_MS + 1000)
      });
    } catch (err) {
      if ((err?.cause?.code || err?.code) === 'ECONNREFUSED') {
        response = null;
      } else {
        // A lost response can leave agentapi running inside the bridge process.
        return recordFailure({
          ok: false,
          via: 'bridge',
          code: 'bridge-response-lost',
          error: err?.name === 'TimeoutError' ? 'Bridge wake request timed out' : 'Bridge wake response was lost'
        });
      }
    }

    if (response) {
      let body = null;
      try { body = await response.json(); } catch {}
      // The beautify bridge route answers HTTP 200 with the handler payload ({ status, ok, code, ... });
      // honour the embedded status so the same dispatch state machine covers both conventions.
      const status = response.ok && Number.isInteger(body?.status) ? body.status : response.status;
      if (response.ok && body?.ok === true) {
        return {
          ok: true,
          via: 'bridge',
          skipped: Boolean(body.skipped),
          ...(body.reason ? { reason: body.reason } : {})
        };
      }
      const code = typeof body?.code === 'string' ? body.code : '';
      const failure = {
        ok: false,
        via: 'bridge',
        status,
        code: code || 'bridge-rejected',
        error: body?.error || `Bridge wake request failed (HTTP ${status})`
      };
      // Stale bridge token (403 without a wake code), unknown route/batch (404) and an
      // unavailable bridge-side agentapi (503) mean: try the local agentapi transport.
      const staleBridgeToken = status === 403 && !code;
      if (staleBridgeToken || status === 404 || (status === 503 && (code === 'agentapi-unavailable' || code === 'bridge-unavailable'))) {
        // fall through to local agentapi
      } else if (status === 503 && code === 'agentapi-not-started') {
        launchFailure ??= failure;
        // fall through to local agentapi
      } else if (status === 409) {
        const batch = readBatch({ dataDir, batchId });
        return { ...failure, error: (batch?.generation === generation && batch.lastError) || failure.error };
      } else {
        return recordFailure(failure);
      }
    }
  }

  if (isAgentApiWakeAvailable(env)) {
    const localRes = await handleSidecarExternalWake({
      dataDir,
      batchId,
      generation,
      wakeToken,
      env,
      execFileFn,
      now
    });
    const result: any = {
      ok: localRes.ok,
      via: 'local-agentapi',
      ...(localRes.skipped ? { skipped: true, reason: localRes.reason } : {}),
      ...(!localRes.ok ? { code: localRes.code, error: localRes.error } : {})
    };
    if (localRes.code === 'agentapi-not-started') {
      return recordFailure(launchFailure || result, { undelivered: true });
    }
    return result;
  }

  return recordFailure(launchFailure || {
    ok: false,
    via: 'none',
    code: 'no-wake-transport',
    error: 'Neither live bridge nor local agentapi wake transport is available'
  }, { undelivered: true });
}

function matcherCoversTool(matcher, names) {
  if (typeof matcher !== 'string' || !matcher.trim()) return false;
  let re;
  try {
    // Antigravity anchors the entire matcher expression.
    re = new RegExp(`^(?:${matcher})$`);
  } catch {
    return false;
  }
  return names.some(name => re.test(name));
}

/**
 * True when <pluginRoot>/hooks.json registers a PreToolUse command running ext_subagent_hook.mjs
 * whose matcher covers both dsh_run and dsh_wait. Matching is deliberately loose: dsh_wait is
 * accepted through the lazy call_mcp_tool wrapper, matching the existing beautify hooks.json
 * matcher (.*(dsh_(run|stop)|call_mcp_tool).*).
 */
export function isPreToolHookConfigured(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  try {
    const hooksPath = join(pluginRoot, 'hooks.json');
    if (!existsSync(hooksPath)) return false;
    const cfg = JSON.parse(readFileSync(hooksPath, 'utf8'));
    if (!cfg || typeof cfg !== 'object') return false;
    for (const entry of Object.values(cfg)) {
      if (!entry || typeof entry !== 'object' || (entry as any).enabled === false) continue;
      const pre = (entry as any).PreToolUse;
      if (!Array.isArray(pre) || !pre.length) continue;
      for (const rule of pre) {
        if (!rule || typeof rule !== 'object') continue;
        const hooks = Array.isArray(rule.hooks) ? rule.hooks : [];
        const usesHook = hooks.some(h => typeof h?.command === 'string' && /ext_subagent_hook\.mjs\b/i.test(h.command));
        if (!usesHook) continue;
        const matcher = typeof rule.matcher === 'string' ? rule.matcher : '';
        if (matcherCoversTool(matcher, HOOK_PROBE_RUN_NAMES) && matcherCoversTool(matcher, HOOK_PROBE_WAIT_NAMES)) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Reads <dataDir>/settings.json extSubagentWakeup; missing or non-false means enabled. */
export function readNativeWakeupSetting(dataDir = defaultDataDir()) {
  try {
    const settingsPath = join(dataDir, 'settings.json');
    if (!existsSync(settingsPath)) return true;
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'extSubagentWakeup')) {
      return parsed.extSubagentWakeup !== false;
    }
  } catch {}
  return true;
}

export async function probeWakeupCapability({
  dataDir = defaultDataDir(),
  env = process.env,
  fetchFn = globalThis.fetch,
  pluginRoot = DEFAULT_PLUGIN_ROOT
}: any = {}) {
  const settingEnabled = readNativeWakeupSetting(dataDir);
  const preToolHookConfigured = isPreToolHookConfigured(pluginRoot);
  const bridge = readBridgeConnection(dataDir);

  let bridgeAvailable = false;
  if (bridge && typeof fetchFn === 'function') {
    try {
      const response = await fetchFn(`http://127.0.0.1:${bridge.port}/bridge/health`, {
        headers: { 'x-bridge-token': bridge.token },
        signal: AbortSignal.timeout(1200)
      });
      if (response.ok) {
        let body = null;
        try { body = await response.json(); } catch {}
        if (body?.ok === true) bridgeAvailable = true;
      }
    } catch {
      // Ignore stale or unreachable bridge entries.
    }
  }

  const localAvailable = isAgentApiWakeAvailable(env);
  const via = !settingEnabled ? 'none' : (bridgeAvailable ? 'bridge' : (localAvailable ? 'local-agentapi' : 'none'));

  return {
    nativePushAvailable: via !== 'none',
    via,
    bridgeAvailable,
    preToolHookConfigured,
    settingEnabled
  };
}
