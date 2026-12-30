import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { processExtSubagentHook } from '../../hooks/ext_subagent_hook.mjs';
import { handleMcpJsonRpc } from '../../mcp/dsh_mcp_server.mjs';
import { bridgeHttpRequest, createExtSubagentManager, setConversationOverride, updateExtSubagentState } from './ext_subagent.mjs';
import { evaluateBatchWakeup, handleSidecarExternalWake, readBatch, resolveVerifiedWakeOwner } from './ext_wakeup.mjs';

function withFakeAgentApiEnv(fn) {
  const prevExe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_AGENTAPI_EXE = 'C:/fake-agentapi/agentapi.exe';
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  const restore = () => {
    if (prevExe === undefined) delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
    else process.env.ANTIGRAVITY_AGENTAPI_EXE = prevExe;
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
  };
  return Promise.resolve().then(() => fn()).finally(restore);
}

test('Dispatch wakeup: PreToolUse hook records owner claims that MCP wakeup resolution verifies and consumes', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-dispatch-hook-'));
  try {
    const statePath = join(root, 'ext-subagent-state.json');
    updateExtSubagentState({ moduleEnabled: true, globalEnabled: true, sessionOverrides: {}, conversations: {} }, statePath);
    const allow = processExtSubagentHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-owner-9',
      cwd: root,
      toolCall: {
        id: 'tc-claim-1',
        name: 'call_mcp_tool',
        arguments: JSON.stringify({
          ServerName: 'agy-beautify_agy-dsh-subagent',
          ToolName: 'dsh_run',
          Arguments: { task: 'audit the module', cwd: root, role: 'research' },
        }),
      },
    }, { statePath });
    assert.equal(allow.decision, 'allow');
    const claimsPath = join(root, 'wakeup', 'owner-claims.json');
    assert.equal(existsSync(claimsPath), true);
    const claims = JSON.parse(readFileSync(claimsPath, 'utf8'));
    assert.equal(claims.claims.length, 1);
    assert.equal(claims.claims[0].conversationId, 'conv-owner-9');
    assert.equal(claims.claims[0].toolName, 'dsh_run');

    const owner = resolveVerifiedWakeOwner({ dataDir: root, toolName: 'dsh_run', prompt: 'audit the module', cwd: root, role: 'research', env: {} });
    assert.equal(owner.verified, true);
    assert.equal(owner.conversationId, 'conv-owner-9');
    assert.equal(owner.source, 'pre-tool-hook');
    const consumed = resolveVerifiedWakeOwner({ dataDir: root, toolName: 'dsh_run', prompt: 'audit the module', cwd: root, role: 'research', env: {} });
    assert.equal(consumed.verified, false);

    const envOwner = resolveVerifiedWakeOwner({ dataDir: root, toolName: 'dsh_run', prompt: 'x', env: { ANTIGRAVITY_CONVERSATION_ID: 'conv-env-1' }, explicitId: 'conv-env-1' });
    assert.equal(envOwner.verified, true);
    assert.equal(envOwner.conversationId, 'conv-env-1');

    const waitAllow = processExtSubagentHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-owner-9',
      cwd: root,
      toolCall: { id: 'tc-claim-2', name: 'dsh_wait', arguments: { batch_id: 'batch-abc12345', job_ids: ['dsh-12345678'] } },
    }, { statePath });
    assert.equal(waitAllow.decision, 'allow');
    const waitOwner = resolveVerifiedWakeOwner({ dataDir: root, toolName: 'dsh_wait', batchId: 'batch-abc12345', memberSessionIds: ['dsh-12345678'], env: {} });
    assert.equal(waitOwner.verified, true);
    assert.equal(waitOwner.conversationId, 'conv-owner-9');

    updateExtSubagentState({ moduleEnabled: true, globalEnabled: false, sessionOverrides: {}, conversations: {} }, statePath);
    const deny = processExtSubagentHook({ hookEventName: 'PreToolUse', conversationId: 'conv-off', toolCall: { name: 'dsh_run', arguments: { task: 'hi' } } }, { statePath });
    assert.equal(deny.decision, 'deny');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Dispatch wakeup: manager arms a batch, dispatches on the final member completion and does not re-dispatch', () => withFakeAgentApiEnv(async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-dispatch-mgr-'));
  try {
    const statePath = join(root, 'ext-subagent-state.json');
    updateExtSubagentState({ moduleEnabled: true, globalEnabled: false, sessionOverrides: {}, conversations: {}, wakeupEnabled: true }, statePath);
    setConversationOverride('conv-w1', 'on', statePath);
    const wakeCalls = [];
    const mgr = createExtSubagentManager({
      configDir: root,
      wakeImpl: async args => {
        wakeCalls.push(args);
        return await handleSidecarExternalWake({ ...args, execFileFn: (exe, argv, opts, cb) => cb(null, '', '') });
      },
    });
    const armed = await mgr.armBatchWakeup({ batchId: 'batch-wake0001', jobIds: ['dsh-aaaa1111', 'dsh-bbbb2222'], until: 'all', conversationId: 'conv-w1', ownerVerified: true, notifyOnComplete: true, role: 'research' });
    assert.equal(armed.ok, true);
    assert.equal(armed.wakeArmed, true);
    assert.equal(armed.wakeMode, 'push');
    assert.equal(armed.pendingCount, 2);
    assert.equal(existsSync(join(root, 'wakeup', 'batches', 'batch-wake0001.json')), true);
    assert.equal(readBatch({ dataDir: root, batchId: 'batch-wake0001' }).state, 'armed');

    await mgr.dispatchWakeupsForJob({ jobId: 'dsh-aaaa1111', status: 'completed', isPing: false, role: 'research' });
    assert.equal(wakeCalls.length, 0, 'one member done under until=all must not wake yet');

    await mgr.dispatchWakeupsForJob({ jobId: 'dsh-bbbb2222', status: 'completed', isPing: false, role: 'research' });
    assert.equal(wakeCalls.length, 1, 'final member completion wakes exactly once');
    assert.equal(wakeCalls[0].batchId, 'batch-wake0001');
    assert.equal(readBatch({ dataDir: root, batchId: 'batch-wake0001' }).state, 'sent');

    await mgr.dispatchWakeupsForJob({ jobId: 'dsh-bbbb2222', status: 'completed', isPing: false, role: 'research' });
    assert.equal(wakeCalls.length, 1, 'already-sent batch is not re-dispatched');

    const fallback = await mgr.armBatchWakeup({ batchId: 'batch-wake0003', jobIds: ['dsh-dddd4444'], until: 'all', conversationId: '', ownerVerified: false });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.wakeArmed, false);
    assert.equal(fallback.wakeFallbackReason, 'owner_unverified');

    const cap = mgr.getWakeupCapability();
    assert.equal(cap.enabled, true);
    assert.equal(cap.agentApiAvailable, true);
    assert.equal(cap.nativePushAvailable, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}));

test('Dispatch wakeup: bridge /bridge/wake/arm arms a batch and /bridge/wake dispatches a claimed batch', () => withFakeAgentApiEnv(async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-dispatch-bridge-'));
  try {
    const bStatePath = join(root, 'ext-subagent-state.json');
    updateExtSubagentState({ moduleEnabled: true, globalEnabled: false, sessionOverrides: {}, conversations: {}, wakeupEnabled: true }, bStatePath);
    setConversationOverride('conv-b1', 'on', bStatePath);
    const wakeCalls = [];
    const mgr = createExtSubagentManager({
      configDir: root,
      wakeImpl: async args => {
        const res = await handleSidecarExternalWake({ ...args, execFileFn: (exe, argv, opts, cb) => cb(null, '', '') });
        if (res?.ok) wakeCalls.push(args);
        return res;
      },
    });
    const bridge = await mgr.startBridge();
    try {
      const armed = await bridgeHttpRequest({ port: bridge.port, token: bridge.token, method: 'POST', path: '/bridge/wake/arm', body: { batchId: 'batch-bridge001', jobIds: ['dsh-eeee5555'], until: 'all', conversationId: 'conv-b1', ownerVerified: true, notifyOnComplete: true } });
      assert.equal(armed.ok, true);
      assert.equal(armed.wakeArmed, true);
      assert.equal(readBatch({ dataDir: root, batchId: 'batch-bridge001' }).state, 'armed');

      await assert.rejects(() => bridgeHttpRequest({ port: bridge.port, token: 'wrong-token', method: 'POST', path: '/bridge/wake/arm', body: {} }), /Forbidden/);

      const early = await bridgeHttpRequest({ port: bridge.port, token: bridge.token, method: 'POST', path: '/bridge/wake', body: { batchId: 'batch-bridge001', generation: 1, wakeToken: readBatch({ dataDir: root, batchId: 'batch-bridge001' }).wakeToken } });
      assert.equal(early.ok, false, 'armed batch cannot be dispatched before evaluation claims it');
      assert.equal(early.code, 'batch-not-dispatching');

      const evalRes = evaluateBatchWakeup({ dataDir: root, batchId: 'batch-bridge001', memberStatuses: { 'dsh-eeee5555': { sessionId: 'dsh-eeee5555', status: 'completed', role: 'research' } } });
      assert.equal(evalRes.shouldDispatch, true);
      const woke = await bridgeHttpRequest({ port: bridge.port, token: bridge.token, method: 'POST', path: '/bridge/wake', body: { batchId: 'batch-bridge001', generation: evalRes.generation, wakeToken: evalRes.wakeToken } });
      assert.equal(woke.ok, true);
      assert.equal(woke.dispatched, true);
      assert.equal(wakeCalls.length, 1);
      assert.equal(readBatch({ dataDir: root, batchId: 'batch-bridge001' }).state, 'sent');
    } finally {
      await mgr.stopBridge();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}));

test('Dispatch wakeup: MCP info exposes wakeup capability, removed tools are absent and dispatch respects the OFF gate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-dispatch-mcp-'));
  try {
    const mStatePath = join(root, 'ext-subagent-state.json');
    updateExtSubagentState({ moduleEnabled: true, globalEnabled: false, sessionOverrides: {}, conversations: {} }, mStatePath);
    setConversationOverride('conv-list-a', 'on', mStatePath);
    const mgr = createExtSubagentManager({ configDir: root });
    const bridge = await mgr.startBridge();
    try {
      const tools = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }, { configDir: root });
      assert.deepEqual(tools.result.tools.map(t => t.name), ['dsh_run', 'dsh_fanout', 'dsh_wait', 'dsh_status', 'dsh_stop', 'dsh_info']);

      const info = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dsh_info', arguments: { conversation_id: 'conv-list-a' } } }, { configDir: root });
      assert.equal(info.result.isError, false);
      const infoPayload = JSON.parse(info.result.content[0].text);
      assert.equal(infoPayload.enabledForConversation, true);
      assert.equal(infoPayload.dshTransport, 'auto');
      assert.equal(typeof infoPayload.wakeupCapability.nativePushAvailable, 'boolean');
      assert.equal(Array.isArray(infoPayload.activeWorkers), true);
      assert.equal(Array.isArray(infoPayload.recentWorkers), true);
      assert.equal(Array.isArray(infoPayload.batches), true);

      for (const removed of ['dsh_ask', 'dsh_list_workers']) {
        const res = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: removed, arguments: { conversation_id: 'conv-list-a' } } }, { configDir: root });
        assert.equal(res.result.isError, true);
        assert.match(res.result.content[0].text, /Unknown tool/);
      }

      const blocked = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'dsh_run', arguments: { task: 'hello', conversation_id: 'conv-list-off' } } }, { configDir: root });
      assert.equal(blocked.result.isError, true);
      assert.match(blocked.result.content[0].text, /DISABLED/);
    } finally {
      await mgr.stopBridge();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
