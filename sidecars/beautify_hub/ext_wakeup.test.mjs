// Tests for agy-beautify's ported native external-worker wakeup state machine.
// Every test uses an mkdtemp dataDir; the real ~/.gemini/config/agy-beautify is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRIDGE_FILE_NAME,
  DEFAULT_PLUGIN_ROOT,
  OWNER_CLAIM_TTL_MS,
  allocateBatchId,
  allocateRunId,
  batchFilePath,
  batchesDir,
  buildSafeWakeupEnvelope,
  buildSafeWakeupTitle,
  canonicalToolName,
  claimBatchForDispatch,
  consumeOwnerClaim,
  createOrUpdateBatch,
  defaultDataDir,
  dispatchWakeViaBridgeOrLocal,
  evaluateBatchWakeup,
  handleSidecarExternalWake,
  hashPrompt,
  isAgentApiWakeAvailable,
  isPreToolHookConfigured,
  listArmedBatchesForSession,
  markBatchAcked,
  markBatchDispatched,
  normalizeBatchId,
  normalizeCwdForMatch,
  normalizeSafeSessionId,
  normalizeWakeConversationId,
  ownerClaimsPath,
  probeWakeupCapability,
  readBatch,
  readBridgeConnection,
  readNativeWakeupSetting,
  reconcileDeadWorkerBatches,
  recordBatchMemberResult,
  recordOwnerClaim,
  resolveVerifiedWakeOwner,
  sanitizeRole,
  sanitizeTitle,
  sendAgentApiWakeMessage,
  supersedeAutoSingleBatches,
  suppressBatchesForShutdown
} from './ext_wakeup.mjs';

const AGENTAPI_ENV = {
  ANTIGRAVITY_AGENTAPI_EXE: '/mock/bin/antigravity',
  ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41238'
};

function makeTempDataDir(t, prefix = 'agy-beautify-wakeup-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  return { root, dataDir };
}

function writeBridge(dataDir, port = 45678, token = 'bridge-token-123') {
  writeFileSync(join(dataDir, BRIDGE_FILE_NAME), JSON.stringify({ port, token, pid: 4321, updatedAt: 1 }), 'utf8');
}

function jsonResponse(status, body, headers = { 'content-type': 'application/json' }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => headers[String(name).toLowerCase()] ?? null },
    json: async () => body
  };
}

function createDispatchingBatch(dataDir, { batchId, members = [{ sessionId: 'dsh-ab12cd34', role: 'Coder' }], until = 'all', ownerConversationId = 'conv-owner-1', now = 1_700_000_000_000 } = {}) {
  createOrUpdateBatch({
    dataDir,
    batchId,
    members,
    until,
    ownerConversationId,
    ownerVerified: true,
    notifyOnComplete: true,
    now
  });
  const memberStatuses = {};
  for (const member of members) memberStatuses[member.sessionId] = { status: 'completed', role: member.role || 'Coder' };
  const wake = evaluateBatchWakeup({ dataDir, batchId, memberStatuses, now });
  return { batchId, wake, batch: readBatch({ dataDir, batchId }) };
}

function makeHookRoot(t, hooksConfig) {
  const root = mkdtempSync(join(tmpdir(), 'agy-beautify-hookroot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (hooksConfig !== undefined) {
    writeFileSync(join(root, 'hooks.json'), typeof hooksConfig === 'string' ? hooksConfig : JSON.stringify(hooksConfig), 'utf8');
  }
  return root;
}

function hookEntry(matcher, command = 'agy-node hooks/ext_subagent_hook.mjs', extra = {}) {
  return {
    'agy-beautify-ext-subagent': {
      PreToolUse: [{ matcher, hooks: [{ type: 'command', command, timeout: 10 }] }],
      ...extra
    }
  };
}

test('defaultDataDir and wakeup paths follow the agy-beautify config dir', () => {
  assert.equal(defaultDataDir(), join(homedir(), '.gemini', 'config', 'agy-beautify'));
  const dataDir = join('fake-root', 'cfg');
  assert.equal(ownerClaimsPath(dataDir), join(dataDir, 'wakeup', 'owner-claims.json'));
  assert.equal(batchesDir(dataDir), join(dataDir, 'wakeup', 'batches'));
  assert.equal(batchFilePath(dataDir, 'batch_abcdef12'), join(dataDir, 'wakeup', 'batches', 'batch_abcdef12.json'));
  assert.equal(batchFilePath(dataDir, '../bad'), '');
  assert.equal(batchFilePath(dataDir, ''), '');
});

test('canonicalToolName maps beautify dsh_* tools and jobId shapes stay valid', () => {
  for (const raw of ['dsh_run', 'DSH_RUN', 'mcp__agy-dsh-subagent__dsh_run', 'mcp__agy-beautify_agy-dsh-subagent__dsh_run', 'agy-beautify_agy-dsh-subagent_dsh_run']) {
    assert.equal(canonicalToolName(raw), 'dsh_run', raw);
  }
  const expected = {
    dsh_fanout: 'dsh_fanout',
    dsh_wait: 'dsh_wait',
    dsh_status: 'dsh_status',
    dsh_stop: 'dsh_stop',
    dsh_info: 'dsh_info',
    dsh_ask: 'dsh_ask',
    dsh_list_workers: 'dsh_list_workers',
    'mcp__agy-dsh-subagent__dsh_list_workers': 'dsh_list_workers'
  };
  for (const [raw, want] of Object.entries(expected)) assert.equal(canonicalToolName(raw), want, raw);
  for (const raw of ['call_mcp_tool', 'dsh_unknown', 'dsh_run_backup', 'external_worker_run', '', null, 42]) {
    assert.equal(canonicalToolName(raw), '', String(raw));
  }
  for (const id of ['dsh-ab12cd34', 'cdx-abcd1234', 'api-abcd1234', 'batch-abcd1234', 'dsh_abc']) {
    assert.equal(normalizeSafeSessionId(id), id, id);
  }
  for (const bad of ['ab', '-flag', '../x', 'has space', '']) {
    assert.equal(normalizeSafeSessionId(bad), '', bad);
  }
  assert.equal(normalizeWakeConversationId('conv-owner-1'), 'conv-owner-1');
  assert.equal(normalizeWakeConversationId('-flag'), '');
  assert.equal(normalizeBatchId('batch_abcdef12'), 'batch_abcdef12');
  assert.equal(normalizeBatchId('batch-abcdef12'), 'batch-abcdef12');
  assert.equal(normalizeCwdForMatch('E:\\Repo\\App\\'), process.platform === 'win32' ? 'e:/repo/app' : 'E:/Repo/App');
  assert.match(allocateBatchId(), /^batch_[a-f0-9]{16}$/);
  assert.match(allocateRunId(), /^run_[a-f0-9]{16}$/);
  assert.equal(hashPrompt('  hello '), hashPrompt('hello'));
  assert.equal(sanitizeRole('Line1\nLine2\t' + 'X'.repeat(200)).length, 60);
  assert.equal(/[\r\n\t]/.test(sanitizeRole('Line1\nLine2\t')), false);
  assert.equal(sanitizeRole(''), 'External Worker');
  assert.equal(sanitizeTitle(''), 'External Worker Ready');
  assert.equal(isAgentApiWakeAvailable({}), false);
  assert.equal(isAgentApiWakeAvailable(AGENTAPI_ENV), true);
});

test('owner claim: recordOwnerClaim is consumed once by resolveVerifiedWakeOwner', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  const rec = recordOwnerClaim({
    dataDir,
    conversationId: 'conv-owner-1',
    toolCallId: 'tc_run_1',
    toolName: 'mcp__agy-dsh-subagent__dsh_run',
    prompt: 'Refactor auth',
    cwd: '/workspace/app',
    role: 'Auth Coder',
    sessionId: 'dsh-ab12cd34',
    batchId: 'batch_abcdef12',
    now
  });
  assert.equal(rec.ok, true);
  assert.equal(rec.claim.toolName, 'dsh_run');
  assert.equal(rec.claim.promptHash, hashPrompt('Refactor auth'));
  assert.equal(existsSync(ownerClaimsPath(dataDir)), true);

  const verified = resolveVerifiedWakeOwner({
    dataDir,
    toolName: 'dsh_run',
    prompt: 'Refactor auth',
    cwd: '/workspace/app',
    role: 'Auth Coder',
    sessionId: 'dsh-ab12cd34',
    env: {},
    now
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.conversationId, 'conv-owner-1');
  assert.equal(verified.source, 'pre-tool-hook');
  assert.equal(verified.toolCallId, 'tc_run_1');

  // The claim is single-use.
  const second = resolveVerifiedWakeOwner({ dataDir, toolName: 'dsh_run', prompt: 'Refactor auth', cwd: '/workspace/app', env: {}, now });
  assert.equal(second.verified, false);
  assert.equal(second.reason, 'owner_unverified');
});

test('recordOwnerClaim dedupes by toolCallId', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = 1_700_000_000_000;
  recordOwnerClaim({ dataDir, conversationId: 'conv-first', toolCallId: 'tc_same', toolName: 'dsh_run', prompt: 'Job', now });
  recordOwnerClaim({ dataDir, conversationId: 'conv-second', toolCallId: 'tc_same', toolName: 'dsh_run', prompt: 'Job', now });
  const file = JSON.parse(readFileSync(ownerClaimsPath(dataDir), 'utf8'));
  assert.equal(file.claims.length, 1);
  assert.equal(file.claims[0].conversationId, 'conv-second');
  const res = resolveVerifiedWakeOwner({ dataDir, toolName: 'dsh_run', prompt: 'Job', env: {}, now });
  assert.equal(res.verified, true);
  assert.equal(res.conversationId, 'conv-second');
});

test('owner claims expire after OWNER_CLAIM_TTL_MS', (t) => {
  const { dataDir } = makeTempDataDir(t);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  recordOwnerClaim({ dataDir, conversationId: 'conv-ttl', toolCallId: 'tc_ttl', toolName: 'dsh_run', prompt: 'Stale prompt', now });
  clock += OWNER_CLAIM_TTL_MS + 1_000;
  const stale = consumeOwnerClaim({ dataDir, toolName: 'dsh_run', prompt: 'Stale prompt', now });
  assert.equal(stale.verified, false);

  recordOwnerClaim({ dataDir, conversationId: 'conv-fresh', toolCallId: 'tc_fresh', toolName: 'dsh_run', prompt: 'Fresh prompt', now });
  const fresh = consumeOwnerClaim({ dataDir, toolName: 'dsh_run', prompt: 'Fresh prompt', now });
  assert.equal(fresh.verified, true);
  assert.equal(fresh.conversationId, 'conv-fresh');

  // A claim timestamped in the future is not trusted either.
  recordOwnerClaim({ dataDir, conversationId: 'conv-future', toolCallId: 'tc_future', toolName: 'dsh_run', prompt: 'Future prompt', now: () => clock + 10_000 });
  assert.equal(consumeOwnerClaim({ dataDir, toolName: 'dsh_run', prompt: 'Future prompt', now }).verified, false);
});

test('multi-chat ambiguity, unverified explicit ids and env fallback', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = 1_700_000_000_000;
  recordOwnerClaim({ dataDir, conversationId: 'conv-chat-A', toolCallId: 'tc_a', toolName: 'dsh_run', prompt: 'Run tests', cwd: '/repo/x', now });
  recordOwnerClaim({ dataDir, conversationId: 'conv-chat-B', toolCallId: 'tc_b', toolName: 'dsh_run', prompt: 'Run tests', cwd: '/repo/x', now });

  const ambiguous = resolveVerifiedWakeOwner({ dataDir, toolName: 'dsh_run', prompt: 'Run tests', cwd: '/repo/x', explicitId: 'conv-chat-A', env: {}, now });
  assert.equal(ambiguous.verified, false);
  assert.equal(ambiguous.conversationId, '');
  assert.equal(ambiguous.reason, 'owner_unverified');
  // An ambiguous lookup must not consume the claims.
  assert.equal(JSON.parse(readFileSync(ownerClaimsPath(dataDir), 'utf8')).claims.length, 2);

  const explicitOnly = resolveVerifiedWakeOwner({ dataDir, toolName: 'dsh_run', prompt: 'Untrusted explicit', explicitId: 'conv-spoofed', env: {}, now });
  assert.equal(explicitOnly.verified, false);
  assert.equal(explicitOnly.reason, 'owner_unverified');

  const envOk = resolveVerifiedWakeOwner({ dataDir, toolName: 'dsh_run', prompt: 'CLI task', env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-cli-bound' }, now });
  assert.equal(envOk.verified, true);
  assert.equal(envOk.conversationId, 'conv-cli-bound');
  assert.equal(envOk.source, 'env-conversation-id');

  const envMismatch = resolveVerifiedWakeOwner({ dataDir, toolName: 'dsh_run', prompt: 'CLI spoof', explicitId: 'conv-other-chat', env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-cli-bound' }, now });
  assert.equal(envMismatch.verified, false);
  assert.equal(envMismatch.reason, 'owner_unverified');

  const envMetaMismatch = resolveVerifiedWakeOwner({ dataDir, toolName: 'dsh_run', prompt: 'meta', meta: { parentConversationId: 'conv-other' }, env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-cli-bound' }, now });
  assert.equal(envMetaMismatch.verified, false);

  const envMetaMatch = resolveVerifiedWakeOwner({ dataDir, toolName: 'dsh_run', prompt: 'meta', meta: { cascadeId: 'conv-cli-bound' }, env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-cli-bound' }, now });
  assert.equal(envMetaMatch.verified, true);
});

test('recordOwnerClaim rejects invalid conversation ids without writing', (t) => {
  const { dataDir } = makeTempDataDir(t);
  for (const bad of ['', '../invalid', '-flag', 'has space', 'a'.repeat(129), null, undefined]) {
    const res = recordOwnerClaim({ dataDir, conversationId: bad, toolName: 'dsh_run', prompt: 'x' });
    assert.equal(res.ok, false, String(bad));
    assert.equal(res.reason, 'invalid-conversation-id');
  }
  assert.equal(existsSync(ownerClaimsPath(dataDir)), false);
});

test('owner claim matching prefers batchId / jobId / member set and rejects conflicting attributes', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = 1_700_000_000_000;
  recordOwnerClaim({
    dataDir,
    conversationId: 'conv-batch',
    toolCallId: 'tc_batch',
    toolName: 'dsh_fanout',
    batchId: 'batch_fanout_1',
    memberSessionIds: ['dsh-aaaa1111', 'cdx-bbbb2222'],
    now
  });
  const conflict = consumeOwnerClaim({ dataDir, toolName: 'dsh_fanout', memberSessionIds: ['dsh-aaaa1111'], now });
  assert.equal(conflict.verified, false);
  const matched = consumeOwnerClaim({ dataDir, toolName: 'dsh_fanout', memberSessionIds: ['cdx-bbbb2222', 'dsh-aaaa1111'], now });
  assert.equal(matched.verified, true);
  assert.equal(matched.conversationId, 'conv-batch');

  recordOwnerClaim({ dataDir, conversationId: 'conv-wait', toolCallId: 'tc_wait', toolName: 'dsh_wait', batchId: 'batch_fanout_2', now });
  const byBatch = consumeOwnerClaim({ dataDir, toolName: 'dsh_wait', batchId: 'batch_fanout_2', now });
  assert.equal(byBatch.verified, true);
  assert.equal(byBatch.conversationId, 'conv-wait');

  recordOwnerClaim({ dataDir, conversationId: 'conv-run', toolCallId: 'tc_run', toolName: 'dsh_run', sessionId: 'dsh-ab12cd34', now });
  assert.equal(consumeOwnerClaim({ dataDir, toolName: 'dsh_wait', sessionId: 'dsh-ab12cd34', now }).verified, false);
  const bySession = consumeOwnerClaim({ dataDir, toolName: 'dsh_run', sessionId: 'dsh-ab12cd34', now });
  assert.equal(bySession.verified, true);
  assert.equal(bySession.conversationId, 'conv-run');
});

test('createOrUpdateBatch arms verified batches and rotates generation/token when re-arming', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  const first = createOrUpdateBatch({
    dataDir,
    batchId: 'batch_arm_1',
    members: [{ sessionId: 'dsh-ab12cd34', role: 'Coder' }],
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    notifyOnComplete: true,
    now
  });
  assert.equal(first.state, 'armed');
  assert.equal(first.generation, 1);
  assert.match(first.wakeToken, /^[a-f0-9]{32}$/);
  assert.equal(first.ownerVerified, true);
  assert.equal(first.members.length, 1);
  assert.equal(first.members[0].sessionId, 'dsh-ab12cd34');
  assert.equal(first.members[0].role, 'Coder');
  assert.equal(first.pendingCount, 1);
  assert.equal(first.autoSingleWorker, false);

  const updated = createOrUpdateBatch({
    dataDir,
    batchId: 'batch_arm_1',
    members: [{ sessionId: 'cdx-abcd1234', role: 'Tester' }],
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    notifyOnComplete: true,
    now
  });
  assert.equal(updated.generation, 1);
  assert.equal(updated.wakeToken, first.wakeToken);
  assert.equal(updated.state, 'armed');
  assert.deepEqual(updated.members.map(m => m.sessionId), ['dsh-ab12cd34', 'cdx-abcd1234']);

  const fallback = createOrUpdateBatch({
    dataDir,
    batchId: 'batch_arm_1',
    members: [],
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    notifyOnComplete: false,
    now
  });
  assert.equal(fallback.state, 'fallback');
  assert.equal(fallback.notifyOnComplete, false);

  const rearmed = createOrUpdateBatch({
    dataDir,
    batchId: 'batch_arm_1',
    members: [],
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    notifyOnComplete: true,
    now
  });
  assert.equal(rearmed.state, 'armed');
  assert.equal(rearmed.generation, 2);
  assert.notEqual(rearmed.wakeToken, first.wakeToken);
  assert.deepEqual(rearmed.ackedSessionIds, []);

  const unverified = createOrUpdateBatch({
    dataDir,
    batchId: 'batch_unverified',
    members: [{ sessionId: 'dsh-ab12cd34' }],
    ownerConversationId: 'conv-owner-1',
    ownerVerified: false,
    notifyOnComplete: true,
    now
  });
  assert.equal(unverified.state, 'fallback');
  assert.equal(unverified.ownerVerified, false);
  assert.equal(readBatch({ dataDir, batchId: 'batch_unverified' }).state, 'fallback');

  const autoSingle = createOrUpdateBatch({
    dataDir,
    batchId: 'batch_auto_1',
    members: [{ sessionId: 'dsh-ab12cd34' }],
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    autoSingleWorker: true,
    now
  });
  assert.equal(autoSingle.autoSingleWorker, true);
  const autoMulti = createOrUpdateBatch({
    dataDir,
    batchId: 'batch_auto_2',
    members: [{ sessionId: 'dsh-ab12cd34' }, { sessionId: 'cdx-abcd1234' }],
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    autoSingleWorker: true,
    now
  });
  assert.equal(autoMulti.autoSingleWorker, false);
  assert.equal(readBatch({ dataDir, batchId: 'batch_missing_1' }), null);
});

test('evaluateBatchWakeup honours until=all/any, run pinning and guard reasons', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;

  const missing = evaluateBatchWakeup({ dataDir, batchId: 'batch_missing_1', memberStatuses: {}, now });
  assert.equal(missing.shouldDispatch, false);
  assert.equal(missing.reason, 'batch-not-found');

  createOrUpdateBatch({
    dataDir,
    batchId: 'batch_all_1',
    members: [{ sessionId: 'dsh-aaaa1111', role: 'Coder' }, { sessionId: 'cdx-bbbb2222', role: 'Tester' }],
    until: 'all',
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    now
  });
  const partial = evaluateBatchWakeup({
    dataDir,
    batchId: 'batch_all_1',
    memberStatuses: { 'dsh-aaaa1111': { status: 'completed' } },
    now
  });
  assert.equal(partial.shouldDispatch, false);
  assert.equal(partial.reason, 'condition-not-met');
  assert.equal(partial.ready.length, 1);
  assert.equal(partial.pendingCount, 1);
  assert.equal(readBatch({ dataDir, batchId: 'batch_all_1' }).state, 'armed');

  const stillRunning = evaluateBatchWakeup({
    dataDir,
    batchId: 'batch_all_1',
    memberStatuses: { 'dsh-aaaa1111': { status: 'running' }, 'cdx-bbbb2222': { status: 'completed' } },
    now
  });
  assert.equal(stillRunning.shouldDispatch, false);
  assert.equal(stillRunning.reason, 'condition-not-met');

  const genMismatch = evaluateBatchWakeup({
    dataDir,
    batchId: 'batch_all_1',
    expectedGeneration: 99,
    memberStatuses: { 'dsh-aaaa1111': { status: 'completed' }, 'cdx-bbbb2222': { status: 'completed' } },
    now
  });
  assert.equal(genMismatch.reason, 'generation-mismatch');

  const dispatched = evaluateBatchWakeup({
    dataDir,
    batchId: 'batch_all_1',
    memberStatuses: { 'dsh-aaaa1111': { status: 'completed' }, 'cdx-bbbb2222': { status: 'failed', role: 'Tester' } },
    now
  });
  assert.equal(dispatched.shouldDispatch, true);
  assert.equal(dispatched.batchId, 'batch_all_1');
  assert.equal(dispatched.generation, 1);
  assert.match(dispatched.wakeToken, /^[a-f0-9]{32}$/);
  assert.equal(dispatched.recipientId, 'conv-owner-1');
  assert.equal(dispatched.until, 'all');
  assert.equal(dispatched.ready.length, 2);
  assert.equal(dispatched.pendingCount, 0);
  const afterDispatch = readBatch({ dataDir, batchId: 'batch_all_1' });
  assert.equal(afterDispatch.state, 'dispatching');
  assert.equal(afterDispatch.claimedAt, now());
  assert.equal(afterDispatch.dispatchedAt, now());
  assert.equal(afterDispatch.sendInProgress, false);
  assert.equal(afterDispatch.agentApiRetryable, false);

  const again = evaluateBatchWakeup({ dataDir, batchId: 'batch_all_1', memberStatuses: {}, now });
  assert.equal(again.shouldDispatch, false);
  assert.equal(again.reason, 'state-dispatching');

  createOrUpdateBatch({
    dataDir,
    batchId: 'batch_any_1',
    members: [{ sessionId: 'dsh-aaaa1111' }, { sessionId: 'cdx-bbbb2222' }],
    until: 'any',
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    now
  });
  const anyRes = evaluateBatchWakeup({
    dataDir,
    batchId: 'batch_any_1',
    memberStatuses: { 'dsh-aaaa1111': { status: 'completed' } },
    now
  });
  assert.equal(anyRes.shouldDispatch, true);
  assert.equal(anyRes.until, 'any');
  assert.equal(anyRes.pendingCount, 1);
  assert.equal(readBatch({ dataDir, batchId: 'batch_any_1' }).state, 'dispatching');

  createOrUpdateBatch({
    dataDir,
    batchId: 'batch_run_1',
    members: [{ sessionId: 'dsh-ab12cd34', runId: 'run_aaaa1111' }],
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    now
  });
  const otherRun = evaluateBatchWakeup({
    dataDir,
    batchId: 'batch_run_1',
    memberStatuses: { 'dsh-ab12cd34': { status: 'completed', runId: 'run_bbbb2222' } },
    now
  });
  assert.equal(otherRun.shouldDispatch, false);
  assert.equal(otherRun.reason, 'condition-not-met');
  const altRun = evaluateBatchWakeup({
    dataDir,
    batchId: 'batch_run_1',
    memberStatuses: { 'dsh-ab12cd34': { status: 'completed', runId: 'run_bbbb2222', altRunId: 'run_aaaa1111' } },
    now
  });
  assert.equal(altRun.shouldDispatch, true);

  createOrUpdateBatch({
    dataDir,
    batchId: 'batch_guard_1',
    members: [{ sessionId: 'dsh-ab12cd34' }],
    ownerConversationId: 'conv-owner-1',
    ownerVerified: true,
    now
  });
  const guardPath = batchFilePath(dataDir, 'batch_guard_1');
  const guardBatch = JSON.parse(readFileSync(guardPath, 'utf8'));
  writeFileSync(guardPath, JSON.stringify({ ...guardBatch, notifyOnComplete: false }), 'utf8');
  assert.equal(evaluateBatchWakeup({ dataDir, batchId: 'batch_guard_1', memberStatuses: { 'dsh-ab12cd34': { status: 'completed' } }, now }).reason, 'notify-disabled');
  writeFileSync(guardPath, JSON.stringify({ ...guardBatch, ownerVerified: false }), 'utf8');
  assert.equal(evaluateBatchWakeup({ dataDir, batchId: 'batch_guard_1', memberStatuses: { 'dsh-ab12cd34': { status: 'completed' } }, now }).reason, 'owner-unverified');
  writeFileSync(guardPath, JSON.stringify({ ...guardBatch, members: [] }), 'utf8');
  assert.equal(evaluateBatchWakeup({ dataDir, batchId: 'batch_guard_1', memberStatuses: {}, now }).reason, 'no-members');
});

test('markBatchDispatched records sent/fallback/retryable outcomes with generation guards', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  const setup = batchId => {
    createOrUpdateBatch({ dataDir, batchId, members: [{ sessionId: 'dsh-ab12cd34' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, now });
    return evaluateBatchWakeup({ dataDir, batchId, memberStatuses: { 'dsh-ab12cd34': { status: 'completed' } }, now });
  };

  assert.deepEqual(markBatchDispatched({ dataDir, batchId: 'batch_none_1', generation: 1, ok: true, now }), { ok: false, reason: 'batch-not-found' });

  const okWake = setup('batch_disp_ok');
  assert.equal(okWake.shouldDispatch, true);
  const sent = markBatchDispatched({ dataDir, batchId: 'batch_disp_ok', generation: okWake.generation, ok: true, now });
  assert.equal(sent.ok, true);
  assert.equal(sent.batch.state, 'sent');
  assert.equal(sent.batch.sentAt, now());
  assert.equal(sent.batch.lastError, '');

  const preserved = markBatchDispatched({ dataDir, batchId: 'batch_disp_ok', generation: okWake.generation, ok: false, error: 'late', now });
  assert.equal(preserved.ok, true);
  assert.equal(preserved.preserved, true);
  assert.equal(readBatch({ dataDir, batchId: 'batch_disp_ok' }).state, 'sent');

  const mismatch = markBatchDispatched({ dataDir, batchId: 'batch_disp_ok', generation: 99, ok: true, now });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'generation-mismatch');

  const fallbackWake = setup('batch_disp_fallback');
  const fallback = markBatchDispatched({ dataDir, batchId: 'batch_disp_fallback', generation: fallbackWake.generation, ok: false, error: 'no transport', undelivered: true, now });
  assert.equal(fallback.batch.state, 'fallback');
  assert.equal(fallback.batch.lastError, 'no transport');
  assert.equal(fallback.batch.sentAt, null);

  const retryWake = setup('batch_disp_retry');
  const retryPath = batchFilePath(dataDir, 'batch_disp_retry');
  writeFileSync(retryPath, JSON.stringify({ ...JSON.parse(readFileSync(retryPath, 'utf8')), sendInProgress: true }), 'utf8');
  const retry = markBatchDispatched({ dataDir, batchId: 'batch_disp_retry', generation: retryWake.generation, ok: false, error: 'agentapi send-message failed (ENOENT)', fromAgentApi: true, retryable: true, now });
  assert.equal(retry.batch.state, 'dispatching');
  assert.equal(retry.batch.agentApiRetryable, true);
  assert.equal(retry.batch.sendInProgress, false);
  assert.equal(retry.batch.lastError, 'agentapi send-message failed (ENOENT)');

  const unknownWake = setup('batch_disp_unknown');
  const unknownPath = batchFilePath(dataDir, 'batch_disp_unknown');
  writeFileSync(unknownPath, JSON.stringify({ ...JSON.parse(readFileSync(unknownPath, 'utf8')), sendInProgress: true }), 'utf8');
  const unknown = markBatchDispatched({ dataDir, batchId: 'batch_disp_unknown', generation: unknownWake.generation, ok: false, error: 'agentapi failed', fromAgentApi: true, retryable: false, now });
  assert.equal(unknown.batch.state, 'delivery_unknown');
  assert.equal(unknown.batch.agentApiRetryable, false);
  assert.equal(unknown.batch.sentAt, null);
});

test('markBatchAcked acknowledges by batchId or by member jobId', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  const dispatch = batchId => {
    createOrUpdateBatch({ dataDir, batchId, members: [{ sessionId: 'dsh-aaaa1111' }, { sessionId: 'cdx-bbbb2222' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, now });
    evaluateBatchWakeup({ dataDir, batchId, memberStatuses: { 'dsh-aaaa1111': { status: 'completed' }, 'cdx-bbbb2222': { status: 'completed' } }, now });
  };
  dispatch('batch_ack_1');
  const ackedByBatch = markBatchAcked({ dataDir, batchId: 'batch_ack_1', now });
  assert.deepEqual(ackedByBatch.ackedBatchIds, ['batch_ack_1']);
  const acked = readBatch({ dataDir, batchId: 'batch_ack_1' });
  assert.equal(acked.state, 'acked');
  assert.equal(acked.ackedAt, now());
  assert.deepEqual([...acked.ackedSessionIds].sort(), ['cdx-bbbb2222', 'dsh-aaaa1111']);
  assert.deepEqual(markBatchAcked({ dataDir, batchId: 'batch_ack_1', now }).ackedBatchIds, []);

  dispatch('batch_ack_2');
  const partial = markBatchAcked({ dataDir, sessionId: 'dsh-aaaa1111', now });
  assert.deepEqual(partial.ackedBatchIds, []);
  const partialBatch = readBatch({ dataDir, batchId: 'batch_ack_2' });
  assert.equal(partialBatch.state, 'dispatching');
  assert.deepEqual(partialBatch.ackedSessionIds, ['dsh-aaaa1111']);
  const final = markBatchAcked({ dataDir, sessionId: 'cdx-bbbb2222', now });
  assert.deepEqual(final.ackedBatchIds, ['batch_ack_2']);
  assert.equal(readBatch({ dataDir, batchId: 'batch_ack_2' }).state, 'acked');

  assert.deepEqual(markBatchAcked({ dataDir, batchId: 'batch_missing_1', now }).ackedBatchIds, []);
});

test('recordBatchMemberResult and claimBatchForDispatch preserve stale results', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  createOrUpdateBatch({
    dataDir,
    batchId: 'batch_record_1',
    members: [{ sessionId: 'dsh_record_1', runId: 'run_record_1' }],
    ownerConversationId: 'conv-record',
    ownerVerified: true,
    notifyOnComplete: true,
    now
  });
  const recorded = recordBatchMemberResult({
    dataDir,
    batchId: 'batch_record_1',
    member: { sessionId: 'dsh_record_1', runId: 'run_record_1' },
    status: 'stale',
    role: 'Crashed',
    now
  });
  assert.equal(recorded.ok, true, recorded.reason);
  assert.deepEqual(recorded.ready.map(entry => [entry.sessionId, entry.status]), [['dsh_record_1', 'stale']]);
  assert.equal(recordBatchMemberResult({ dataDir, batchId: 'batch_record_1', member: { sessionId: 'dsh_record_1', runId: 'run_record_1' }, status: 'stale', now }).reason, 'already-recorded');
  assert.equal(recordBatchMemberResult({ dataDir, batchId: 'batch_record_1', member: { sessionId: 'dsh_record_1', runId: 'run_other_1' }, status: 'stale', now }).reason, 'member-run-mismatch');
  assert.equal(recordBatchMemberResult({ dataDir, batchId: 'batch_record_1', member: { sessionId: 'dsh_other_1' }, status: 'bogus', now }).ok, false);
  assert.equal(recordBatchMemberResult({ dataDir, batchId: 'batch_missing_1', member: { sessionId: 'dsh_other_1' }, status: 'stale', now }).reason, 'batch-not-found');

  const claim = claimBatchForDispatch({ dataDir, batchId: 'batch_record_1', memberStatuses: {}, now });
  assert.equal(claim.ok, true, claim.reason);
  assert.equal(claim.batchId, 'batch_record_1');
  assert.equal(claim.generation, 1);
  assert.equal(typeof claim.wakeToken, 'string');
  assert.equal(claim.recipientId, 'conv-record');
  assert.deepEqual(claim.ready.map(entry => [entry.sessionId, entry.status]), [['dsh_record_1', 'stale']]);
  assert.equal(readBatch({ dataDir, batchId: 'batch_record_1' }).state, 'dispatching');
  const repeat = claimBatchForDispatch({ dataDir, batchId: 'batch_record_1', memberStatuses: {}, now });
  assert.equal(repeat.ok, false);
  assert.equal(repeat.reason, 'state-dispatching');
  assert.equal(recordBatchMemberResult({ dataDir, batchId: 'batch_record_1', member: { sessionId: 'dsh_record_1', runId: 'run_record_1' }, status: 'stale', now }).reason, 'batch-not-armed');

  createOrUpdateBatch({ dataDir, batchId: 'batch_record_2', members: [{ sessionId: 'dsh_record_2' }], ownerConversationId: 'conv-record', ownerVerified: true, now });
  const incomplete = claimBatchForDispatch({ dataDir, batchId: 'batch_record_2', memberStatuses: {}, now });
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.reason, 'condition-not-met');
});

test('listArmedBatchesForSession, suppressBatchesForShutdown and supersedeAutoSingleBatches', (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  createOrUpdateBatch({ dataDir, batchId: 'batch_list_1', members: [{ sessionId: 'dsh-aaaa1111', runId: 'run_aaaa1111' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, now });
  createOrUpdateBatch({ dataDir, batchId: 'batch_list_2', members: [{ sessionId: 'dsh-aaaa1111', runId: 'run_bbbb2222' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, now });
  assert.deepEqual(listArmedBatchesForSession({ dataDir, sessionId: 'dsh-aaaa1111' }).map(b => b.batchId).sort(), ['batch_list_1', 'batch_list_2']);
  assert.deepEqual(listArmedBatchesForSession({ dataDir, sessionId: 'dsh-aaaa1111', runId: 'run_aaaa1111' }).map(b => b.batchId), ['batch_list_1']);
  assert.deepEqual(listArmedBatchesForSession({ dataDir, sessionId: '-bad' }), []);

  const shut = suppressBatchesForShutdown({ dataDir, sessionIds: ['dsh-aaaa1111'], now });
  assert.deepEqual(shut.suppressedBatchIds.sort(), ['batch_list_1', 'batch_list_2']);
  assert.equal(readBatch({ dataDir, batchId: 'batch_list_1' }).state, 'suppressed');
  assert.equal(readBatch({ dataDir, batchId: 'batch_list_1' }).suppressedBy, 'shutdown');
  assert.deepEqual(suppressBatchesForShutdown({ dataDir, sessionIds: ['dsh-aaaa1111'], now }).suppressedBatchIds, []);

  createOrUpdateBatch({ dataDir, batchId: 'batch_shut_3', members: [{ sessionId: 'cdx-cccc3333' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, now });
  evaluateBatchWakeup({ dataDir, batchId: 'batch_shut_3', memberStatuses: { 'cdx-cccc3333': { status: 'completed' } }, now });
  assert.deepEqual(suppressBatchesForShutdown({ dataDir, batchIds: ['batch_shut_3'], now }).suppressedBatchIds, ['batch_shut_3']);
  assert.equal(readBatch({ dataDir, batchId: 'batch_shut_3' }).state, 'suppressed');
  assert.deepEqual(suppressBatchesForShutdown({ dataDir }).suppressedBatchIds, []);

  createOrUpdateBatch({ dataDir, batchId: 'batch_auto_old', members: [{ sessionId: 'dsh-auto1111' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, autoSingleWorker: true, now });
  createOrUpdateBatch({ dataDir, batchId: 'batch_auto_new', members: [{ sessionId: 'dsh-auto1111' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, autoSingleWorker: true, now });
  createOrUpdateBatch({ dataDir, batchId: 'batch_auto_group', members: [{ sessionId: 'dsh-auto1111' }, { sessionId: 'dsh-auto2222' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, autoSingleWorker: true, now });
  const superseded = supersedeAutoSingleBatches({ dataDir, excludeBatchId: 'batch_auto_new', sessionIds: ['dsh-auto1111'], now });
  assert.deepEqual(superseded.suppressedBatchIds, ['batch_auto_old']);
  assert.equal(readBatch({ dataDir, batchId: 'batch_auto_old' }).state, 'suppressed');
  assert.equal(readBatch({ dataDir, batchId: 'batch_auto_old' }).suppressedBy, 'batch_auto_new');
  assert.equal(readBatch({ dataDir, batchId: 'batch_auto_new' }).state, 'armed');
  assert.equal(readBatch({ dataDir, batchId: 'batch_auto_group' }).state, 'armed');
  assert.deepEqual(supersedeAutoSingleBatches({ dataDir, sessionIds: [], now }).suppressedBatchIds, []);
});

test('buildSafeWakeupTitle and buildSafeWakeupEnvelope use beautify wake wording', () => {
  assert.equal(buildSafeWakeupTitle({ ready: [], pendingCount: 0 }), 'External Worker Ready');
  assert.equal(buildSafeWakeupTitle({ ready: [{ sessionId: 'dsh-ab12cd34' }], pendingCount: 0 }), 'External Worker Ready');
  assert.equal(buildSafeWakeupTitle({ ready: [{ sessionId: 'dsh-ab12cd34' }], pendingCount: 1 }), 'External Worker Ready');
  assert.equal(buildSafeWakeupTitle({ ready: [{ sessionId: 'dsh-ab12cd34' }, { sessionId: 'cdx-abcd1234' }], pendingCount: 0 }), 'External Workers Ready (2)');

  const single = buildSafeWakeupEnvelope({
    batchId: 'batch_env_1',
    generation: 2,
    until: 'all',
    pendingCount: 0,
    ready: [{ sessionId: 'dsh-ab12cd34', runId: 'run_ab12cd34', status: 'completed', role: 'Coder' }]
  });
  const lines = single.split('\n');
  assert.equal(lines[0], '[agy-beautify external-worker wakeup]');
  assert.equal(lines[2], 'Next step: Call dsh_wait({ batch_id: "batch_env_1" }) to retrieve the completed worker result.');
  assert.deepEqual(JSON.parse(lines[1]), {
    v: 1,
    event: 'dsh_worker_ready',
    batchId: 'batch_env_1',
    generation: 2,
    until: 'all',
    ready: [{ sessionId: 'dsh-ab12cd34', runId: 'run_ab12cd34', status: 'completed', role: 'Coder' }],
    pendingCount: 0
  });

  const multi = buildSafeWakeupEnvelope({
    batchId: 'batch_env_2',
    generation: 1,
    until: 'any',
    pendingCount: 1,
    ready: [{ sessionId: 'dsh-ab12cd34', status: 'completed' }, { sessionId: 'cdx-abcd1234', status: 'failed', role: 'Tester' }]
  });
  assert.match(multi, /Next step: Call dsh_wait\(\{ batch_id: "batch_env_2" \}\) to retrieve the completed worker results\.$/);
  const multiMeta = JSON.parse(multi.split('\n')[1]);
  assert.equal(multiMeta.until, 'any');
  assert.equal(multiMeta.pendingCount, 1);
  assert.equal(multiMeta.ready.length, 2);

  const pendingOne = buildSafeWakeupEnvelope({ batchId: 'batch_env_3', pendingCount: 1, ready: [{ sessionId: 'dsh-ab12cd34', status: 'completed' }] });
  assert.match(pendingOne, /completed worker results\.$/);
});

test('buildSafeWakeupEnvelope truncates, sanitizes and skips unsafe fields', () => {
  const dirtyRole = 'Line1\nLine2\t' + 'X'.repeat(200);
  const ready = [];
  for (let i = 0; i < 25; i++) {
    const tag = String(i).padStart(4, '0');
    ready.push({ sessionId: `dsh-cap${tag}`, runId: `run-cap${tag}`, status: 'completed', role: dirtyRole });
  }
  ready.push({ sessionId: '../bad', status: 'completed', role: 'Bad' });
  const envelope = buildSafeWakeupEnvelope({ batchId: 'bad batch id', generation: -5, until: 'weird', pendingCount: -3, ready });
  assert.ok(envelope.length <= 1800, `envelope length ${envelope.length}`);
  const meta = JSON.parse(envelope.split('\n')[1]);
  assert.equal(meta.batchId, 'batch_unknown');
  assert.equal(meta.generation, 1);
  assert.equal(meta.until, 'all');
  assert.equal(meta.pendingCount, 0);
  assert.ok(meta.ready.length >= 1 && meta.ready.length < 25);
  assert.ok(meta.ready.length <= 20);
  assert.equal(meta.ready.every(r => r.sessionId !== '../bad'), true);
  assert.ok(meta.ready.every(r => r.role.length <= 60));
  assert.equal(meta.ready.every(r => /[\r\n\t]/.test(r.role) === false), true);
  assert.ok(meta.ready.every(r => /^[\x20-\x7e]+$/.test(r.role)));
  assert.equal(meta.ready.every(r => r.status === 'completed'), true);

  const many = [];
  for (let i = 0; i < 25; i++) many.push({ sessionId: `dsh-many${String(i).padStart(4, '0')}`, status: 'completed' });
  const capped = JSON.parse(buildSafeWakeupEnvelope({ batchId: 'batch_cap_1', ready: many }).split('\n')[1]);
  assert.equal(capped.ready.length, 20);

  const bogus = JSON.parse(buildSafeWakeupEnvelope({ batchId: 'batch_bogus_1', ready: [{ sessionId: 'cdx-badstat1', status: 'bogus', role: '' }] }).split('\n')[1]);
  assert.equal(bogus.ready[0].status, 'completed');
  assert.equal(bogus.ready[0].role, 'External Worker');
});

test('handleSidecarExternalWake dispatches via agentapi and validates the wake token', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  const { batchId, wake } = createDispatchingBatch(dataDir, { batchId: 'batch_wake_1', now });
  assert.equal(wake.shouldDispatch, true);
  const noopExec = async () => ({ stdout: '', stderr: '' });

  const badRequest = await handleSidecarExternalWake({ dataDir, batchId: 'bad id', generation: 1, wakeToken: 'f'.repeat(32), env: AGENTAPI_ENV, execFileFn: noopExec, now });
  assert.equal(badRequest.status, 400);
  assert.equal(badRequest.code, 'invalid-wake-request');
  assert.equal((await handleSidecarExternalWake({ dataDir, batchId, generation: 0, wakeToken: wake.wakeToken, env: AGENTAPI_ENV, execFileFn: noopExec, now })).code, 'invalid-wake-request');
  assert.equal((await handleSidecarExternalWake({ dataDir, batchId, generation: 1, wakeToken: 'short', env: AGENTAPI_ENV, execFileFn: noopExec, now })).code, 'invalid-wake-request');

  const missing = await handleSidecarExternalWake({ dataDir, batchId: 'batch_unknown_1', generation: 1, wakeToken: 'f'.repeat(32), env: AGENTAPI_ENV, execFileFn: noopExec, now });
  assert.equal(missing.status, 404);
  assert.equal(missing.code, 'batch-not-found');

  const wrongToken = await handleSidecarExternalWake({ dataDir, batchId, generation: wake.generation, wakeToken: '0'.repeat(32), env: AGENTAPI_ENV, execFileFn: noopExec, now });
  assert.equal(wrongToken.status, 403);
  assert.equal(wrongToken.code, 'invalid-wake-token');
  const wrongGen = await handleSidecarExternalWake({ dataDir, batchId, generation: wake.generation + 1, wakeToken: wake.wakeToken, env: AGENTAPI_ENV, execFileFn: noopExec, now });
  assert.equal(wrongGen.status, 403);
  assert.equal(wrongGen.code, 'invalid-wake-token');

  const unavailable = await handleSidecarExternalWake({ dataDir, batchId, generation: wake.generation, wakeToken: wake.wakeToken, env: {}, execFileFn: noopExec, now });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.code, 'agentapi-unavailable');
  assert.equal(readBatch({ dataDir, batchId }).state, 'dispatching');

  const calls = [];
  const ok = await handleSidecarExternalWake({
    dataDir,
    batchId,
    generation: wake.generation,
    wakeToken: wake.wakeToken,
    recipientId: 'conv-attacker',
    title: 'ATTACKER TITLE',
    content: 'ATTACKER PAYLOAD',
    env: AGENTAPI_ENV,
    execFileFn: async (exe, args, opts) => { calls.push({ exe, args, opts }); return { stdout: '', stderr: '' }; },
    now
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.ok, true);
  assert.equal(ok.dispatched, true);
  assert.equal(ok.recipientId, 'conv-owner-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, AGENTAPI_ENV.ANTIGRAVITY_AGENTAPI_EXE);
  assert.deepEqual(calls[0].args.slice(0, 4), ['agentapi', 'send-message', '--title', 'External Worker Ready']);
  assert.equal(calls[0].args[4], 'conv-owner-1');
  assert.equal(calls[0].args[5].includes('ATTACKER'), false);
  assert.equal(calls[0].args[5].includes('[agy-beautify external-worker wakeup]'), true);
  assert.equal(calls[0].args[5].includes(batchId), true);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].args.includes('--as-user'), false);
  const sentBatch = readBatch({ dataDir, batchId });
  assert.equal(sentBatch.state, 'sent');
  assert.equal(sentBatch.sentAt, now());
  assert.equal(sentBatch.sendInProgress, false);

  const dup = await handleSidecarExternalWake({ dataDir, batchId, generation: wake.generation, wakeToken: wake.wakeToken, env: AGENTAPI_ENV, execFileFn: async () => { throw new Error('should not send'); }, now });
  assert.equal(dup.status, 200);
  assert.equal(dup.ok, true);
  assert.equal(dup.skipped, true);
  assert.equal(dup.reason, 'already-sent');
});

test('handleSidecarExternalWake skips acked batches and rejects non-dispatching states', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  createOrUpdateBatch({ dataDir, batchId: 'batch_state_1', members: [{ sessionId: 'dsh-ab12cd34' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, now });
  const armed = readBatch({ dataDir, batchId: 'batch_state_1' });
  const notDispatching = await handleSidecarExternalWake({ dataDir, batchId: 'batch_state_1', generation: armed.generation, wakeToken: armed.wakeToken, env: AGENTAPI_ENV, execFileFn: async () => ({ stdout: '', stderr: '' }), now });
  assert.equal(notDispatching.status, 409);
  assert.equal(notDispatching.code, 'batch-not-dispatching');

  const { batchId, wake } = createDispatchingBatch(dataDir, { batchId: 'batch_state_2', now });
  const path = batchFilePath(dataDir, batchId);
  const tampered = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...tampered, ownerVerified: false }), 'utf8');
  const unverified = await handleSidecarExternalWake({ dataDir, batchId, generation: wake.generation, wakeToken: wake.wakeToken, env: AGENTAPI_ENV, execFileFn: async () => ({ stdout: '', stderr: '' }), now });
  assert.equal(unverified.status, 403);
  assert.equal(unverified.code, 'owner-unverified');
  writeFileSync(path, JSON.stringify({ ...tampered, ownerVerified: true }), 'utf8');

  markBatchAcked({ dataDir, batchId, now });
  const acked = await handleSidecarExternalWake({ dataDir, batchId, generation: wake.generation, wakeToken: wake.wakeToken, env: AGENTAPI_ENV, execFileFn: async () => { throw new Error('should not send'); }, now });
  assert.equal(acked.status, 200);
  assert.equal(acked.skipped, true);
  assert.equal(acked.reason, 'already-acked');
});

test('handleSidecarExternalWake records failed, retryable and conflicting sends', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;

  const fail1 = createDispatchingBatch(dataDir, { batchId: 'batch_fail_1', now });
  const failed = await handleSidecarExternalWake({
    dataDir,
    batchId: fail1.batchId,
    generation: fail1.wake.generation,
    wakeToken: fail1.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    execFileFn: (_exe, _args, _opts, callback) => callback(
      Object.assign(new Error('Command failed with the complete argument list'), { code: 1 }),
      '',
      'Language server reply timed out; token=private-fixture-value'
    )
  });
  assert.equal(failed.status, 502);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'agentapi-failed');
  assert.equal(failed.error, 'agentapi send-message failed (1): Language server reply timed out; token=[REDACTED]');
  const failedBatch = readBatch({ dataDir, batchId: fail1.batchId });
  assert.equal(failedBatch.state, 'delivery_unknown');
  assert.equal(failedBatch.lastError, failed.error);
  assert.equal(failedBatch.sentAt, null);
  assert.equal(failedBatch.sendInProgress, false);

  const retry1 = createDispatchingBatch(dataDir, { batchId: 'batch_retry_1', now });
  const retry = await handleSidecarExternalWake({
    dataDir,
    batchId: retry1.batchId,
    generation: retry1.wake.generation,
    wakeToken: retry1.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    execFileFn: async exe => { throw Object.assign(new Error('Executable missing'), { code: 'ENOENT', syscall: `spawn ${exe}` }); }
  });
  assert.equal(retry.status, 503);
  assert.equal(retry.code, 'agentapi-not-started');
  assert.equal(retry.error, 'agentapi send-message failed (ENOENT)');
  const retryBatch = readBatch({ dataDir, batchId: retry1.batchId });
  assert.equal(retryBatch.state, 'dispatching');
  assert.equal(retryBatch.agentApiRetryable, true);
  assert.equal(retryBatch.lastError, 'agentapi send-message failed (ENOENT)');

  const conc = createDispatchingBatch(dataDir, { batchId: 'batch_conc_1', now });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const first = handleSidecarExternalWake({
    dataDir,
    batchId: conc.batchId,
    generation: conc.wake.generation,
    wakeToken: conc.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    execFileFn: async () => { started(); await gate; return { stdout: '', stderr: '' }; }
  });
  await startedPromise;
  const second = await handleSidecarExternalWake({
    dataDir,
    batchId: conc.batchId,
    generation: conc.wake.generation,
    wakeToken: conc.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    execFileFn: async () => { throw new Error('should not send'); }
  });
  assert.equal(second.status, 409);
  assert.equal(second.code, 'batch-send-conflict');
  release();
  const firstRes = await first;
  assert.equal(firstRes.status, 200);
  assert.equal(firstRes.ok, true);
  assert.equal(readBatch({ dataDir, batchId: conc.batchId }).state, 'sent');

  const flagReject = await sendAgentApiWakeMessage({ recipientId: '--as-user', content: 'test', env: AGENTAPI_ENV, execFileFn: async () => { throw new Error('Should not execute'); } });
  assert.equal(flagReject.ok, false);
  assert.equal(flagReject.code, 'invalid-recipient');
});

test('dispatchWakeViaBridgeOrLocal posts to the bridge with x-bridge-token', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  writeBridge(dataDir);
  assert.deepEqual(readBridgeConnection(dataDir), { port: 45678, token: 'bridge-token-123', pid: 4321 });
  writeFileSync(join(dataDir, BRIDGE_FILE_NAME), JSON.stringify({ port: 45678 }), 'utf8');
  assert.equal(readBridgeConnection(dataDir), null);
  writeBridge(dataDir);

  const { batchId, wake } = createDispatchingBatch(dataDir, { batchId: 'batch_bridge_1', now });
  const requests = [];
  const result = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId,
    generation: wake.generation,
    wakeToken: wake.wakeToken,
    env: {},
    now,
    fetchFn: async (url, options) => {
      requests.push({ url, options });
      return jsonResponse(200, { ok: true, dispatched: true, recipientId: 'conv-owner-1' });
    },
    execFileFn: async () => { throw new Error('should not fall back'); }
  });
  assert.deepEqual(result, { ok: true, via: 'bridge', skipped: false });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:45678/bridge/wake');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers['x-bridge-token'], 'bridge-token-123');
  assert.equal(requests[0].options.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(requests[0].options.body), { batchId, generation: wake.generation, wakeToken: wake.wakeToken });
  assert.equal(requests[0].options.redirect, 'error');

  const skipped = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId,
    generation: wake.generation,
    wakeToken: wake.wakeToken,
    env: {},
    now,
    fetchFn: async () => jsonResponse(200, { ok: true, skipped: true, reason: 'already-sent' }),
    execFileFn: async () => { throw new Error('should not fall back'); }
  });
  assert.deepEqual(skipped, { ok: true, via: 'bridge', skipped: true, reason: 'already-sent' });
});

test('dispatchWakeViaBridgeOrLocal falls back to local agentapi on 503/403/404 and unreachable bridge', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  writeBridge(dataDir);
  const localCalls = [];
  const localExec = async (exe, args, opts) => { localCalls.push({ exe, args, opts }); return { stdout: '', stderr: '' }; };
  const fallbackCases = [
    { label: '503 agentapi-unavailable', response: jsonResponse(503, { ok: false, code: 'agentapi-unavailable', error: 'agentapi unavailable' }) },
    { label: '403 stale bridge token', response: jsonResponse(403, { ok: false, error: 'Forbidden' }) },
    { label: '404 unknown batch', response: jsonResponse(404, { ok: false, code: 'batch-not-found', error: 'Batch not found' }) },
    { label: '503 bridge-unavailable', response: jsonResponse(503, { ok: false, code: 'bridge-unavailable', error: 'bridge busy' }) }
  ];
  for (const [index, item] of fallbackCases.entries()) {
    const batchId = `batch_fallback_${index}`;
    const { wake } = createDispatchingBatch(dataDir, { batchId, now });
    localCalls.length = 0;
    const result = await dispatchWakeViaBridgeOrLocal({
      dataDir,
      batchId,
      generation: wake.generation,
      wakeToken: wake.wakeToken,
      env: AGENTAPI_ENV,
      now,
      fetchFn: async () => item.response,
      execFileFn: localExec
    });
    assert.deepEqual(result, { ok: true, via: 'local-agentapi' }, item.label);
    assert.equal(localCalls.length, 1, item.label);
    assert.equal(localCalls[0].args[4], 'conv-owner-1', item.label);
    assert.equal(readBatch({ dataDir, batchId }).state, 'sent', item.label);
  }

  const refused = createDispatchingBatch(dataDir, { batchId: 'batch_refused_1', now });
  localCalls.length = 0;
  const refusedResult = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: refused.batchId,
    generation: refused.wake.generation,
    wakeToken: refused.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { cause: { code: 'ECONNREFUSED' } }); },
    execFileFn: localExec
  });
  assert.deepEqual(refusedResult, { ok: true, via: 'local-agentapi' });
  assert.equal(localCalls.length, 1);

  const { dataDir: dir2 } = makeTempDataDir(t);
  const direct = createDispatchingBatch(dir2, { batchId: 'batch_local_1', now });
  localCalls.length = 0;
  const directResult = await dispatchWakeViaBridgeOrLocal({
    dataDir: dir2,
    batchId: direct.batchId,
    generation: direct.wake.generation,
    wakeToken: direct.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => { throw new Error('should not call fetch'); },
    execFileFn: localExec
  });
  assert.deepEqual(directResult, { ok: true, via: 'local-agentapi' });
  assert.equal(localCalls.length, 1);
  assert.equal(readBatch({ dataDir: dir2, batchId: direct.batchId }).state, 'sent');
});

test('dispatchWakeViaBridgeOrLocal records definitive failures without local fallback', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  writeBridge(dataDir);
  const execFileFn = async () => { throw new Error('should not run local agentapi'); };

  const badToken = createDispatchingBatch(dataDir, { batchId: 'batch_badtoken_1', now });
  const badTokenRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: badToken.batchId,
    generation: badToken.wake.generation,
    wakeToken: badToken.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => jsonResponse(403, { ok: false, code: 'invalid-wake-token', error: 'Wake token or generation mismatch' }),
    execFileFn
  });
  assert.deepEqual(badTokenRes, { ok: false, via: 'bridge', status: 403, code: 'invalid-wake-token', error: 'Wake token or generation mismatch' });
  assert.equal(readBatch({ dataDir, batchId: badToken.batchId }).state, 'delivery_unknown');
  assert.equal(readBatch({ dataDir, batchId: badToken.batchId }).lastError, 'Wake token or generation mismatch');

  const failed = createDispatchingBatch(dataDir, { batchId: 'batch_bridge502_1', now });
  const failedRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: failed.batchId,
    generation: failed.wake.generation,
    wakeToken: failed.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => jsonResponse(502, { ok: false, code: 'agentapi-failed', error: 'agentapi send-message failed (1)' }),
    execFileFn
  });
  assert.deepEqual(failedRes, { ok: false, via: 'bridge', status: 502, code: 'agentapi-failed', error: 'agentapi send-message failed (1)' });
  assert.equal(readBatch({ dataDir, batchId: failed.batchId }).state, 'delivery_unknown');
  assert.equal(readBatch({ dataDir, batchId: failed.batchId }).lastError, 'agentapi send-message failed (1)');

  const conflict = createDispatchingBatch(dataDir, { batchId: 'batch_conflict_1', now });
  const conflictPath = batchFilePath(dataDir, conflict.batchId);
  const conflictRecord = JSON.parse(readFileSync(conflictPath, 'utf8'));
  writeFileSync(conflictPath, JSON.stringify({ ...conflictRecord, sendInProgress: true, lastError: 'send already in progress' }), 'utf8');
  const conflictRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: conflict.batchId,
    generation: conflict.wake.generation,
    wakeToken: conflict.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => jsonResponse(409, { ok: false, code: 'batch-send-conflict', error: 'Batch wake is already in progress' }),
    execFileFn
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.via, 'bridge');
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.code, 'batch-send-conflict');
  assert.equal(conflictRes.error, 'send already in progress');

  const lost = createDispatchingBatch(dataDir, { batchId: 'batch_lost_1', now });
  const lostRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: lost.batchId,
    generation: lost.wake.generation,
    wakeToken: lost.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => { throw Object.assign(new Error('Response lost'), { name: 'TimeoutError' }); },
    execFileFn
  });
  assert.equal(lostRes.ok, false);
  assert.equal(lostRes.via, 'bridge');
  assert.equal(lostRes.code, 'bridge-response-lost');
  assert.equal(lostRes.error, 'Bridge wake request timed out');
  assert.equal(readBatch({ dataDir, batchId: lost.batchId }).state, 'delivery_unknown');

  const junk = createDispatchingBatch(dataDir, { batchId: 'batch_junk_1', now });
  const junkRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: junk.batchId,
    generation: junk.wake.generation,
    wakeToken: junk.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => ({ ok: false, status: 500, headers: { get: () => null }, json: async () => { throw new Error('not json'); } }),
    execFileFn
  });
  assert.equal(junkRes.ok, false);
  assert.equal(junkRes.via, 'bridge');
  assert.equal(junkRes.code, 'bridge-rejected');
  assert.equal(junkRes.error, 'Bridge wake request failed (HTTP 500)');
});

test('dispatchWakeViaBridgeOrLocal reports retryable launch failures and missing transports', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  writeBridge(dataDir);

  const both = createDispatchingBatch(dataDir, { batchId: 'batch_notstarted_1', now });
  const bothRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: both.batchId,
    generation: both.wake.generation,
    wakeToken: both.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    // Mirror the real bridge route: /bridge/wake forwards the body to handleSidecarExternalWake.
    fetchFn: async (_url, options) => {
      const res = await handleSidecarExternalWake({
        dataDir,
        ...JSON.parse(options.body),
        env: AGENTAPI_ENV,
        now,
        execFileFn: async exe => { throw Object.assign(new Error('Executable missing'), { code: 'ENOENT', syscall: `spawn ${exe}` }); }
      });
      return jsonResponse(res.status, res);
    },
    execFileFn: async exe => { throw Object.assign(new Error('EACCES'), { code: 'EACCES', syscall: `spawn ${exe}` }); }
  });
  assert.equal(bothRes.ok, false);
  assert.equal(bothRes.code, 'agentapi-not-started');
  assert.equal(bothRes.error, 'agentapi send-message failed (ENOENT)');
  const bothBatch = readBatch({ dataDir, batchId: both.batchId });
  assert.equal(bothBatch.state, 'fallback');
  assert.equal(bothBatch.lastError, 'agentapi send-message failed (ENOENT)');
  assert.equal(bothBatch.sentAt, null);

  const second = createDispatchingBatch(dataDir, { batchId: 'batch_second_1', now });
  const secondRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: second.batchId,
    generation: second.wake.generation,
    wakeToken: second.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => jsonResponse(503, { ok: false, code: 'agentapi-not-started', error: 'agentapi send-message failed (ENOENT)' }),
    execFileFn: async () => ({ stdout: '', stderr: '' })
  });
  assert.deepEqual(secondRes, { ok: true, via: 'local-agentapi' });
  assert.equal(readBatch({ dataDir, batchId: second.batchId }).state, 'sent');
  assert.equal(readBatch({ dataDir, batchId: second.batchId }).lastError, '');

  const none = createDispatchingBatch(dataDir, { batchId: 'batch_none_1', now });
  const noneRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: none.batchId,
    generation: none.wake.generation,
    wakeToken: none.wake.wakeToken,
    env: {},
    now,
    fetchFn: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { cause: { code: 'ECONNREFUSED' } }); },
    execFileFn: async () => { throw new Error('should not run'); }
  });
  assert.equal(noneRes.ok, false);
  assert.equal(noneRes.via, 'none');
  assert.equal(noneRes.code, 'no-wake-transport');
  const noneBatch = readBatch({ dataDir, batchId: none.batchId });
  assert.equal(noneBatch.state, 'fallback');
  assert.equal(noneBatch.lastError, 'Neither live bridge nor local agentapi wake transport is available');
});

test('readNativeWakeupSetting reads extSubagentWakeup from settings.json', (t) => {
  const { dataDir } = makeTempDataDir(t);
  assert.equal(readNativeWakeupSetting(dataDir), true);
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ extSubagentEnabled: true, extSubagentWakeup: false }), 'utf8');
  assert.equal(readNativeWakeupSetting(dataDir), false);
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ extSubagentWakeup: true }), 'utf8');
  assert.equal(readNativeWakeupSetting(dataDir), true);
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ extSubagentEnabled: false }), 'utf8');
  assert.equal(readNativeWakeupSetting(dataDir), true);
  writeFileSync(join(dataDir, 'settings.json'), '{not json', 'utf8');
  assert.equal(readNativeWakeupSetting(dataDir), true);
});

test('isPreToolHookConfigured requires a PreToolUse matcher covering dsh_run and dsh_wait', (t) => {
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, hookEntry('.*(dsh_(run|stop|wait)|call_mcp_tool).*'))), true);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, hookEntry('.*(dsh_(run|stop)|call_mcp_tool).*'))), true);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, hookEntry('.*(dsh_(run|stop)|dsh_wait).*'))), true);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, hookEntry('.*dsh_run.*'))), false);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, hookEntry('.*call_mcp_tool.*'))), false);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, hookEntry('.*dsh_(run|wait).*', 'node other_hook.mjs'))), false);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, hookEntry('.*dsh_(run|wait).*', 'agy-node hooks/ext_subagent_hook.mjs', { enabled: false }))), false);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, hookEntry('.*dsh_(run|wait).*', 'agy-node hooks/ext_subagent_hook.mjs', { enabled: true }))), true);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, undefined)), false);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, '{broken')), false);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, { other: { PreToolUse: [] } })), false);
  assert.equal(isPreToolHookConfigured(makeHookRoot(t, '[1,2]')), false);
  // The real plugin hooks.json must satisfy the check.
  assert.equal(isPreToolHookConfigured(DEFAULT_PLUGIN_ROOT), true);
});

test('probeWakeupCapability reports bridge/local/none transports and honours the setting', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const pluginRoot = makeHookRoot(t, hookEntry('.*(dsh_(run|stop|wait)|call_mcp_tool).*'));
  const noBridge = await probeWakeupCapability({ dataDir, env: {}, pluginRoot, fetchFn: async () => { throw new Error('should not fetch'); } });
  assert.deepEqual(noBridge, { nativePushAvailable: false, via: 'none', bridgeAvailable: false, preToolHookConfigured: true, settingEnabled: true });

  const localOnly = await probeWakeupCapability({ dataDir, env: AGENTAPI_ENV, pluginRoot, fetchFn: async () => { throw new Error('should not fetch'); } });
  assert.equal(localOnly.via, 'local-agentapi');
  assert.equal(localOnly.nativePushAvailable, true);

  writeBridge(dataDir);
  const healthCalls = [];
  const bridgeUp = await probeWakeupCapability({
    dataDir,
    env: {},
    pluginRoot,
    fetchFn: async (url, options) => {
      healthCalls.push({ url, options });
      return jsonResponse(200, { ok: true, pid: 4321, runningCount: 0 });
    }
  });
  assert.equal(bridgeUp.via, 'bridge');
  assert.equal(bridgeUp.bridgeAvailable, true);
  assert.equal(bridgeUp.nativePushAvailable, true);
  assert.equal(healthCalls[0].url, 'http://127.0.0.1:45678/bridge/health');
  assert.equal(healthCalls[0].options.headers['x-bridge-token'], 'bridge-token-123');

  const bridgeForbidden = await probeWakeupCapability({
    dataDir,
    env: {},
    pluginRoot,
    fetchFn: async () => jsonResponse(403, { ok: false, error: 'Forbidden' })
  });
  assert.equal(bridgeForbidden.bridgeAvailable, false);
  assert.equal(bridgeForbidden.via, 'none');

  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ extSubagentWakeup: false }), 'utf8');
  const disabled = await probeWakeupCapability({
    dataDir,
    env: AGENTAPI_ENV,
    pluginRoot,
    fetchFn: async () => jsonResponse(200, { ok: true, pid: 4321 })
  });
  assert.equal(disabled.settingEnabled, false);
  assert.equal(disabled.nativePushAvailable, false);
  assert.equal(disabled.via, 'none');

  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ extSubagentWakeup: true }), 'utf8');
  const bridgeAndLocal = await probeWakeupCapability({
    dataDir,
    env: AGENTAPI_ENV,
    pluginRoot,
    fetchFn: async () => jsonResponse(200, { ok: true, pid: 4321 })
  });
  assert.equal(bridgeAndLocal.via, 'bridge');

  const noHook = await probeWakeupCapability({ dataDir, env: {}, pluginRoot: makeHookRoot(t, undefined), fetchFn: async () => { throw new Error('should not fetch'); } });
  assert.equal(noHook.preToolHookConfigured, false);
});

test('reconcileDeadWorkerBatches retries only retryable dispatching wakes and honours the setting', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;

  createOrUpdateBatch({ dataDir, batchId: 'batch_rec_armed', members: [{ sessionId: 'dsh-ab12cd34' }], ownerConversationId: 'conv-owner-1', ownerVerified: true, now });
  const armedSweep = await reconcileDeadWorkerBatches({ dataDir, env: AGENTAPI_ENV, execFileFn: async () => ({ stdout: '', stderr: '' }), now });
  assert.deepEqual(armedSweep.dispatchedBatchIds, []);
  assert.equal(readBatch({ dataDir, batchId: 'batch_rec_armed' }).state, 'armed');

  createDispatchingBatch(dataDir, { batchId: 'batch_rec_retry', now });
  const retryPath = batchFilePath(dataDir, 'batch_rec_retry');
  writeFileSync(retryPath, JSON.stringify({ ...JSON.parse(readFileSync(retryPath, 'utf8')), agentApiRetryable: true }), 'utf8');
  const calls = [];
  const sweep = await reconcileDeadWorkerBatches({
    dataDir,
    env: AGENTAPI_ENV,
    now,
    execFileFn: async (exe, args) => { calls.push({ exe, args }); return { stdout: '', stderr: '' }; }
  });
  assert.deepEqual(sweep.dispatchedBatchIds, ['batch_rec_retry']);
  assert.equal(calls.length, 1);
  assert.equal(readBatch({ dataDir, batchId: 'batch_rec_retry' }).state, 'sent');

  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ extSubagentWakeup: false }), 'utf8');
  const disabled = await reconcileDeadWorkerBatches({ dataDir, env: AGENTAPI_ENV, execFileFn: async () => { throw new Error('should not run'); }, now });
  assert.equal(disabled.skipped, true);
  assert.equal(disabled.reason, 'setting-disabled');
});

test('dispatchWakeViaBridgeOrLocal understands the bridge HTTP 200 wrapper payload', async (t) => {
  const { dataDir } = makeTempDataDir(t);
  const now = () => 1_700_000_000_000;
  writeBridge(dataDir);
  const localCalls = [];
  const localExec = async (exe, args, opts) => { localCalls.push({ exe, args, opts }); return { stdout: '', stderr: '' }; };

  const retry = createDispatchingBatch(dataDir, { batchId: 'batch_wrap_retry', now });
  const retryRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: retry.batchId,
    generation: retry.wake.generation,
    wakeToken: retry.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => jsonResponse(200, { status: 503, ok: false, code: 'agentapi-not-started', error: 'agentapi send-message failed (ENOENT)' }),
    execFileFn: localExec
  });
  assert.deepEqual(retryRes, { ok: true, via: 'local-agentapi' });
  assert.equal(localCalls.length, 1);
  assert.equal(readBatch({ dataDir, batchId: retry.batchId }).state, 'sent');

  const unavailable = createDispatchingBatch(dataDir, { batchId: 'batch_wrap_unavail', now });
  localCalls.length = 0;
  const unavailableRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: unavailable.batchId,
    generation: unavailable.wake.generation,
    wakeToken: unavailable.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => jsonResponse(200, { status: 503, ok: false, code: 'agentapi-unavailable', error: 'agentapi unavailable' }),
    execFileFn: localExec
  });
  assert.deepEqual(unavailableRes, { ok: true, via: 'local-agentapi' });
  assert.equal(localCalls.length, 1);

  const failed = createDispatchingBatch(dataDir, { batchId: 'batch_wrap_failed', now });
  localCalls.length = 0;
  const failedRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: failed.batchId,
    generation: failed.wake.generation,
    wakeToken: failed.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => jsonResponse(200, { status: 502, ok: false, code: 'agentapi-failed', error: 'agentapi send-message failed (1)' }),
    execFileFn: localExec
  });
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.via, 'bridge');
  assert.equal(failedRes.code, 'agentapi-failed');
  assert.equal(localCalls.length, 0);
  assert.equal(readBatch({ dataDir, batchId: failed.batchId }).state, 'delivery_unknown');

  const badToken = createDispatchingBatch(dataDir, { batchId: 'batch_wrap_badtoken', now });
  const badTokenRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: badToken.batchId,
    generation: badToken.wake.generation,
    wakeToken: badToken.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => jsonResponse(200, { status: 403, ok: false, code: 'invalid-wake-token', error: 'Wake token or generation mismatch' }),
    execFileFn: localExec
  });
  assert.equal(badTokenRes.ok, false);
  assert.equal(badTokenRes.status, 403);
  assert.equal(badTokenRes.code, 'invalid-wake-token');
  assert.equal(localCalls.length, 0);

  const conflict = createDispatchingBatch(dataDir, { batchId: 'batch_wrap_conflict', now });
  const conflictPath = batchFilePath(dataDir, conflict.batchId);
  writeFileSync(conflictPath, JSON.stringify({ ...JSON.parse(readFileSync(conflictPath, 'utf8')), sendInProgress: true, lastError: 'send already in progress' }), 'utf8');
  const conflictRes = await dispatchWakeViaBridgeOrLocal({
    dataDir,
    batchId: conflict.batchId,
    generation: conflict.wake.generation,
    wakeToken: conflict.wake.wakeToken,
    env: AGENTAPI_ENV,
    now,
    fetchFn: async () => jsonResponse(200, { status: 409, ok: false, code: 'batch-send-conflict', error: 'Batch wake is already in progress' }),
    execFileFn: localExec
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.code, 'batch-send-conflict');
  assert.equal(conflictRes.error, 'send already in progress');
  assert.equal(localCalls.length, 0);
});
