// Real DSH ACP smoke test (not part of `npm test`).
// Spawns the locally installed `dsh --profile acp` through the bundled
// sidecars/beautify_hub/dsh_acp.mjs module, using a throwaway temp workspace and a
// temp dataDir for generated overlays. It never writes to ~/.dsh/profiles.
//
// Usage: node scripts/smoke-dsh-acp.mjs
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  disposeDshAcp,
  isDshAcpInstalled,
  probeDshAcp,
  runDshAcpTurn,
} from '../sidecars/beautify_hub/dsh_acp.mjs';

function log(title, value) {
  console.log(`\n=== ${title}`);
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'beauty-dsh-smoke-'));
  const dataDir = path.join(root, 'data');
  const workDir = path.join(root, 'work');
  await mkdir(workDir, { recursive: true });
  let failed = false;
  try {
    log('1) install detection', isDshAcpInstalled());

    const probe = await probeDshAcp({
      cwd: workDir,
      dataDir,
      force: true,
      timeoutMs: 120_000,
    });
    const providerCounts = {};
    for (const model of probe.models) {
      const key = model.provider ?? 'default';
      providerCounts[key] = (providerCounts[key] ?? 0) + 1;
    }
    log('2) probeDshAcp', {
      installed: probe.installed,
      resolvedExecutable: probe.resolvedExecutable,
      connected: probe.connected,
      modelCount: probe.models.length,
      modelsByProvider: providerCounts,
      currentModel: probe.currentModel,
      reasoningOptions: probe.reasoningOptions.map((r) => r.value),
      currentReasoningEffort: probe.currentReasoningEffort,
      error: probe.error,
      probedAt: probe.probedAt,
    });
    if (probe.connected) {
      try {
        const files = await readdir(dataDir);
        log('2b) generated overlays in temp dataDir', files);
      } catch (error) {
        log('2b) generated overlays in temp dataDir', `none (${error.message})`);
      }
    }
    if (!probe.installed || !probe.connected) {
      throw new Error(`DSH ACP probe failed: ${probe.error ?? 'not installed/connected'}`);
    }

    // Turn 1: read-only tiny prompt.
    const text1 = [];
    const thought1 = [];
    const toolCalls1 = [];
    const usages1 = [];
    const started1 = Date.now();
    const turn1 = await runDshAcpTurn({
      cwd: workDir,
      prompt: 'Reply with exactly OK and nothing else. Do not use any tools.',
      permission: 'read-only',
      dataDir,
      timeoutMs: 240_000,
      idleTimeoutMs: 150_000,
      onText: (chunk) => text1.push(chunk),
      onThought: (chunk) => thought1.push(chunk),
      onToolCall: (info) => toolCalls1.push({ callId: info.callId, title: info.title, kind: info.kind }),
      onUsage: (usage) => usages1.push(usage),
    });
    log('3) runDshAcpTurn (read-only, expect OK)', {
      ok: turn1.ok,
      stopReason: turn1.stopReason,
      sessionId: turn1.sessionId,
      model: turn1.model,
      outputText: turn1.outputText,
      textChunks: text1.length,
      thoughtChars: thought1.join('').length,
      toolCalls: toolCalls1,
      usage: turn1.usage,
      error: turn1.error,
      elapsedMs: Date.now() - started1,
    });
    if (!turn1.ok) failed = true;

    // Turn 2: workspace-write file creation on the same pooled connection.
    const text2 = [];
    const toolCalls2 = [];
    const started2 = Date.now();
    const turn2 = await runDshAcpTurn({
      cwd: workDir,
      prompt:
        'Create a file named hello.txt in the current working directory with exact content "hello from dsh" and no other files, then reply with DONE.',
      permission: 'workspace-write',
      dataDir,
      timeoutMs: 240_000,
      idleTimeoutMs: 150_000,
      onText: (chunk) => text2.push(chunk),
      onToolCall: (info) => toolCalls2.push({ callId: info.callId, title: info.title, kind: info.kind }),
    });
    const helloPath = path.join(workDir, 'hello.txt');
    const helloExists = existsSync(helloPath);
    const helloContent = helloExists ? await readFile(helloPath, 'utf8') : undefined;
    log('4) runDshAcpTurn (workspace-write, expect hello.txt)', {
      ok: turn2.ok,
      stopReason: turn2.stopReason,
      sessionId: turn2.sessionId,
      model: turn2.model,
      outputText: turn2.outputText,
      toolCalls: toolCalls2,
      usage: turn2.usage,
      error: turn2.error,
      helloExists,
      helloContent,
      elapsedMs: Date.now() - started2,
    });
    if (!turn2.ok || !helloExists || (helloContent ?? '').trim() !== 'hello from dsh') {
      failed = true;
    }

    // Turn 3: resume turn 1's session over the pooled connection (should stay on it).
    const turn3 = await runDshAcpTurn({
      cwd: workDir,
      prompt: 'Reply with exactly OK and nothing else.',
      permission: 'read-only',
      sessionId: turn1.sessionId,
      dataDir,
      timeoutMs: 240_000,
      idleTimeoutMs: 150_000,
    });
    log('5) runDshAcpTurn (resume session)', {
      ok: turn3.ok,
      stopReason: turn3.stopReason,
      sessionId: turn3.sessionId,
      sameSession: turn3.sessionId === turn1.sessionId,
      model: turn3.model,
      outputText: turn3.outputText,
      error: turn3.error,
    });
    if (!turn3.ok || turn3.sessionId !== turn1.sessionId) failed = true;
  } finally {
    await disposeDshAcp().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
  if (failed) {
    console.error('\nSMOKE TEST FAILED');
    process.exitCode = 1;
  } else {
    console.log('\nSMOKE TEST PASSED');
  }
}

main().catch((error) => {
  console.error('SMOKE TEST FAILED:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
