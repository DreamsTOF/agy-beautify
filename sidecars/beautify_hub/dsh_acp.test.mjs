// Unit tests for the bundled DSH ACP transport (sidecars/beautify_hub/dsh_acp.mjs).
// Covers: overlay building, permission mapping, spawn/shim resolution, and the full
// ACP turn flow against an in-memory fake agent (no real dsh process is spawned here).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import yaml from 'js-yaml';
import {
  agent as createAcpAgentApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import {
  buildDshLlmOverlay,
  buildDshSandboxOverlay,
  cancelDshAcpSession,
  detectCommand,
  disposeDshAcp,
  findExecutableOnPath,
  isDshAcpCommand,
  isDshAcpInstalled,
  mapPermissionToDshMode,
  parseAcpConfigOptions,
  parseWindowsCmdShimContent,
  prepareSpawnInvocation,
  probeDshAcp,
  resolveDshTargetProfile,
  runDshAcpTurn,
} from './dsh_acp.mjs';

const tempDirs = [];

async function makeTempDir(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await disposeDshAcp().catch(() => undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// dsh-overlay
// ---------------------------------------------------------------------------

test('dsh-overlay: isDshAcpCommand / resolveDshTargetProfile / mapPermissionToDshMode', () => {
  assert.equal(isDshAcpCommand('dsh'), true);
  assert.equal(isDshAcpCommand('dsh', ['--profile', 'acp']), true);
  assert.equal(isDshAcpCommand('C:\\npm\\dsh.cmd', ['--profile', 'acp']), true);
  assert.equal(isDshAcpCommand('/usr/local/bin/dsh-headless'), true);
  assert.equal(isDshAcpCommand('dsh', ['--profile', 'acp', '--patch', './my.yml']), false);
  assert.equal(isDshAcpCommand('dsh', ['--profile', 'acp', '--patch=./my.yml']), false);
  assert.equal(isDshAcpCommand('claude-code-acp'), false);
  assert.equal(isDshAcpCommand('dshx'), false);

  assert.equal(resolveDshTargetProfile(['--profile', 'acp']), 'acp');
  assert.equal(resolveDshTargetProfile(['--profile=custom']), 'custom');
  assert.equal(resolveDshTargetProfile([]), 'acp');

  assert.equal(mapPermissionToDshMode('read-only'), 'read-only');
  assert.equal(mapPermissionToDshMode('workspace-write'), 'workspace-write');
  assert.equal(mapPermissionToDshMode('workspace-exec'), 'workspace-write');
  assert.equal(mapPermissionToDshMode('full-access'), 'danger-full-access');
  assert.equal(mapPermissionToDshMode('danger-full-access'), 'danger-full-access');
  assert.equal(mapPermissionToDshMode(undefined), undefined);
});

test('dsh-overlay: LLM overlay merges sibling profiles, strips !!js, and has a stable hash', async () => {
  const root = await makeTempDir('beautify-llm-overlay-');
  const dataDir = path.join(root, 'data');
  const dshHome = path.join(root, 'dsh-home');
  await mkdir(path.join(dshHome, 'profiles', 'tui'), { recursive: true });
  await mkdir(path.join(dshHome, 'profiles', 'web'), { recursive: true });
  await mkdir(path.join(dshHome, 'profiles', 'desktop'), { recursive: true });

  await writeFile(
    path.join(dshHome, 'profiles', 'tui', 'cordis.patch.yml'),
    [
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      '      legacy:',
      '        apiKeyEnv: LEGACY_KEY',
      '        api: openai-completions',
      '        baseURL: https://legacy.example/v1',
      '        models:',
      '          - id: m1',
      '            name: m1',
      '',
    ].join('\n'),
    'utf8',
  );

  await writeFile(
    path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
    [
      '- id: connection',
      "  name: '@deepseek-ai/dsh-client-connection'",
      '  config:',
      '    trustedHosts: !!js "[ \'localhost\' ]"',
      '- id: ui-chat',
      "  name: '@deepseek-ai/dsh-client-ui-chat'",
      '  config:',
      '    transcriptView: standard',
      '- id: llm-deepseek',
      "  name: '@deepseek-ai/dsh-llm-deepseek-api-key'",
      '  config:',
      '    baseURL: https://api.deepseek.com/anthropic',
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      '      qiyuan:',
      '        apiKeyEnv: QIYUAN_API_KEY',
      '        api: openai-completions',
      '        baseURL: https://api.qiyuanapi.cc/v1',
      '        models:',
      '          - id: deepseek-v4.1',
      '            name: deepseek-v4.1',
      '- id: llm-deepseek-account',
      "  name: '@deepseek-ai/dsh-llm-deepseek-account'",
      '  config:',
      '    modelOverrides:',
      '      deepseek-v4-pro:',
      '        name: DeepSeek-V4-Pro',
      '',
    ].join('\n'),
    'utf8',
  );

  // desktop profile carries a !!js expression inside a provider config: it must be stripped.
  await writeFile(
    path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
    [
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      '      desktopprov:',
      '        apiKey: !!js "ctx.env.DESKTOP_KEY"',
      '        api: openai-completions',
      '        baseURL: https://desktop.example/v1',
      '        models:',
      '          - id: d1',
      '            name: d1',
      '',
    ].join('\n'),
    'utf8',
  );

  const res1 = await buildDshLlmOverlay({ dataDir, dshHome });
  assert.ok(res1.overlayPath, 'overlay path should be written');
  assert.equal(existsSync(res1.overlayPath), true);
  assert.deepEqual(res1.providerIds, ['legacy', 'desktopprov', 'qiyuan']);
  assert.deepEqual(res1.sourceProfiles, ['tui', 'desktop', 'web']);

  const raw = await readFile(res1.overlayPath, 'utf8');
  assert.match(raw, /^# Auto-generated by agy-beautify from DSH profiles \(tui, desktop, web\)/);
  assert.equal(raw.includes('__dshJsExpr'), false);
  assert.equal(raw.includes('!!js'), false);
  assert.equal(raw.includes('trustedHosts'), false);
  assert.equal(raw.includes('ui-chat'), false);
  assert.equal(res1.hash, createHash('sha256').update(raw).digest('hex'));

  const parsed = yaml.load(raw);
  assert.deepEqual(parsed.map((row) => row.id), ['llm-pi-ai', 'llm-deepseek', 'llm-deepseek-account']);
  assert.equal(parsed[0].name, '@deepseek-ai/dsh-llm-pi-ai');
  assert.equal(parsed[0].config.providers.desktopprov.apiKey, undefined);
  assert.equal(parsed[0].config.providers.desktopprov.baseURL, 'https://desktop.example/v1');
  assert.equal(parsed[0].config.providers.qiyuan.models[0].id, 'deepseek-v4.1');
  assert.equal(parsed[1].config.baseURL, 'https://api.deepseek.com/anthropic');
  assert.equal(parsed[2].config.modelOverrides['deepseek-v4-pro'].name, 'DeepSeek-V4-Pro');

  // Same inputs -> identical hash; changed profile -> new hash.
  const res2 = await buildDshLlmOverlay({ dataDir, dshHome });
  assert.equal(res2.hash, res1.hash);

  // Target profile is excluded from the merge.
  const resTui = await buildDshLlmOverlay({ dataDir, dshHome, targetProfile: 'tui' });
  assert.deepEqual(resTui.providerIds, ['desktopprov', 'qiyuan']);
  assert.deepEqual(resTui.sourceProfiles, ['desktop', 'web']);

  await writeFile(
    path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
    [
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      '      qiyuan:',
      '        apiKeyEnv: QIYUAN_API_KEY',
      '        api: openai-completions',
      '        baseURL: https://api.qiyuanapi.cc/v1',
      '        models:',
      '          - id: deepseek-v4.1',
      '            name: deepseek-v4.1',
      '          - id: gemini-4-neon',
      '            name: gemini-4-neon',
      '',
    ].join('\n'),
    'utf8',
  );
  const res3 = await buildDshLlmOverlay({ dataDir, dshHome });
  assert.notEqual(res3.hash, res1.hash);
});

test('dsh-overlay: LLM overlay inherits desktop default model and agent preset composition', async () => {
  const root = await makeTempDir('beautify-preset-overlay-');
  const dshHome = path.join(root, 'dsh');
  const dataDir = path.join(root, 'data');
  const desktopDir = path.join(dshHome, 'profiles', 'desktop');
  const bundleDir = path.join(desktopDir, 'node_modules', 'dsh-compact-batching');
  await mkdir(bundleDir, { recursive: true });
  await writeFile(
    path.join(desktopDir, 'cordis.patch.yml'),
    [
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      '      new-api:',
      '        apiKeyEnv: NEW_API_KEY',
      '        api: openai-completions',
      '        baseURL: https://new-api.example/v1',
      '        models:',
      '          - id: group/m1',
      '            name: group/m1',
      '- id: agent-default-model',
      "  name: '@deepseek-ai/dsh-agent-default-model'",
      '  config:',
      '    provider: new-api',
      '    model: group/m1',
      '- id: agent-preset-registry',
      "  name: '@deepseek-ai/dsh-agent-preset-registry'",
      '  config:',
      '    default: standard',
      '    selectedDefault: compact-batching',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(
    path.join(desktopDir, 'package.json'),
    JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-compact-batching'] } } }),
    'utf8',
  );
  await writeFile(path.join(bundleDir, 'index.js'), 'export function apply() {}\n', 'utf8');

  const res = await buildDshLlmOverlay({ dataDir, dshHome });
  assert.ok(res.overlayPath);
  const raw = await readFile(res.overlayPath, 'utf8');
  assert.equal(raw.includes('!!js'), false);
  const rows = yaml.load(raw);
  const ids = rows.map((row) => row.id).filter(Boolean);
  assert.deepEqual(ids.slice(0, 2), ['llm-pi-ai', 'agent-default-model']);
  assert.ok(ids.includes('agent-preset-registry'));
  assert.ok(ids.includes('ptc-runtime'));
  assert.ok(ids.includes('tool-registry-native'));
  assert.ok(ids.includes('tool-registry-ptc'));
  const inserted = rows
    .filter((row) => Array.isArray(row.insert))
    .flatMap((row) => row.insert);
  const presetRow = inserted.find((row) => row.id === 'dsh-compact-batching');
  assert.ok(presetRow?.name.startsWith('file:'));
  const bridgeRow = inserted.find((row) => row.id === 'agy-dsh-preset-bridge');
  assert.ok(bridgeRow?.name.startsWith('file:'));
  const bridgeText = await readFile(new URL(bridgeRow.name), 'utf8');
  assert.match(bridgeText, /const presetId = "compact-batching";/);
  assert.equal(existsSync(path.join(dataDir, 'dsh-preset-bridge.mjs')), true);
  const registryRow = rows.find((row) => row.id === 'agent-preset-registry');
  assert.equal(registryRow?.config?.selectedDefault, 'compact-batching');
  const presetToolRow = rows.find((row) => row.id === 'tool-registry-native');
  assert.equal(presetToolRow?.disabled, true);
});

test('dsh-overlay: LLM overlay inherits desktop agent plugin rows and tool overrides', async () => {
  const root = await makeTempDir('beautify-agent-plugins-');
  const dshHome = path.join(root, 'dsh');
  const dataDir = path.join(root, 'data');
  const desktopDir = path.join(dshHome, 'profiles', 'desktop');
  const mods = path.join(desktopDir, 'node_modules');
  const writePkg = async (rel, pkg, files) => {
    const dir = path.join(mods, ...rel.split('/'));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg), 'utf8');
    for (const [name, content] of Object.entries(files)) {
      const target = path.join(dir, name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
    }
  };
  await mkdir(desktopDir, { recursive: true });
  await writeFile(
    path.join(desktopDir, 'cordis.patch.yml'),
    [
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      '      new-api:',
      '        apiKeyEnv: NEW_API_KEY',
      '        api: openai-completions',
      '        baseURL: https://new-api.example/v1',
      '        models:',
      '          - id: group/m1',
      '            name: group/m1',
      '- id: dsh-hashline-edit',
      '  name: dsh-hashline-edit',
      '  config:',
      '    read: true',
      '    applyPatch: false',
      '    edit: true',
      '    rg: true',
      '- id: compaction-spine',
      '  name: dsh-live-compact',
      '  config:',
      '    thresholdRatio: 0.68',
      '    retainTokens: 65536',
      '- id: agent-team',
      "  name: '@deepseek-ai/dsh-agent-team'",
      '  config:',
      '    maxTasks: 1024',
      '    defaultEnabled: true',
      '- id: subagent',
      "  name: '@deepseek-ai/dsh-subagent'",
      '  config:',
      '    maxDepth: 2',
      '    maxActiveSubagents: 1024',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(
    path.join(desktopDir, 'package.json'),
    JSON.stringify({
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            'dsh-hashline-edit',
            'dsh-live-compact',
            '@wxg-prc-cpg/browser-skill-dsh-plugin',
            '@anysearch/anysearch-dsh',
            '@deepseek-ai/dsh-timeline',
          ],
        },
      },
    }),
    'utf8',
  );
  await writePkg(
    'dsh-hashline-edit',
    { name: 'dsh-hashline-edit', main: './lib/index.js', exports: { '.': { default: './lib/index.js' } }, dsh: { bundle: { patch: './cordis.patch.yml' } } },
    {
      'cordis.patch.yml': "- insert:\n    - id: dsh-hashline-edit\n      name: dsh-hashline-edit\n      config:\n        read: true\n        applyPatch: true\n",
      'lib/index.js': 'export function apply() {}\n',
    },
  );
  await writePkg(
    'dsh-live-compact',
    { name: 'dsh-live-compact', main: 'shell.js', exports: { '.': './shell.js', './engine': './index.js' }, dsh: { bundle: { patch: './cordis.patch.yml' } } },
    {
      'cordis.patch.yml': "- insert:\n    - id: compaction-spine\n      name: dsh-live-compact\n      config:\n        takeoverPresets: true\n",
      'shell.js': 'export function apply() {}\n',
      'index.js': 'export const engine = true;\n',
    },
  );
  await writePkg(
    '@wxg-prc-cpg/browser-skill-dsh-plugin',
    { name: '@wxg-prc-cpg/browser-skill-dsh-plugin', main: './lib/index.mjs', exports: { '.': { default: './lib/index.mjs' } }, dsh: { bundle: { patch: './cordis.patch.yml' } } },
    {
      'cordis.patch.yml': "- insert:\n    - id: browserskill\n      name: '@wxg-prc-cpg/browser-skill-dsh-plugin'\n",
      'lib/index.mjs': 'export function apply() {}\n',
    },
  );
  await writePkg(
    '@anysearch/anysearch-dsh',
    { name: '@anysearch/anysearch-dsh', main: 'lib/index.js', exports: { '.': { default: './lib/index.js' } }, dsh: { bundle: { patch: './cordis.patch.yml' } } },
    {
      'cordis.patch.yml': "- id: web\n  config:\n    searchProvider: anysearch\n    fetchProvider: anysearch\n\n- insert:\n    - id: web-search-anysearch\n      name: '@anysearch/anysearch-dsh'\n      config:\n        apiKeyEnv: ANYSEARCH_API_KEY\n",
      'lib/index.js': 'export function apply() {}\n',
    },
  );

  const res = await buildDshLlmOverlay({ dataDir, dshHome });
  assert.ok(res.overlayPath);
  const rows = yaml.load(await readFile(res.overlayPath, 'utf8'));
  const inserted = rows
    .filter((row) => Array.isArray(row.insert))
    .flatMap((row) => row.insert);
  const insertedById = new Map(inserted.map((row) => [row.id, row]));
  const overrideById = new Map(rows.filter((row) => row.id).map((row) => [row.id, row]));

  assert.deepEqual(overrideById.get('web').config, { searchProvider: 'anysearch', fetchProvider: 'anysearch' });
  assert.equal(insertedById.get('web-search-anysearch').config.apiKeyEnv, 'ANYSEARCH_API_KEY');
  assert.ok(insertedById.get('web-search-anysearch').name.startsWith('file:'));
  assert.ok(insertedById.get('browserskill').name.endsWith('browser-skill-dsh-plugin/lib/index.mjs'));
  assert.ok(insertedById.get('dsh-hashline-edit').name.endsWith('dsh-hashline-edit/lib/index.js'));
  assert.equal(insertedById.get('dsh-hashline-edit').config.read, true);
  assert.equal(insertedById.get('dsh-hashline-edit').config.applyPatch, false);
  assert.equal(insertedById.get('dsh-hashline-edit').config.edit, true);
  assert.equal(insertedById.get('dsh-hashline-edit').config.rg, true);
  assert.ok(insertedById.get('compaction-spine').name.endsWith('dsh-live-compact/shell.js'));
  assert.equal(insertedById.get('compaction-spine').config.thresholdRatio, 0.68);
  assert.equal(insertedById.get('timeline-experimental').name, '@deepseek-ai/dsh-timeline');
  assert.equal(overrideById.get('agent-team').config.maxTasks, 1024);
  assert.equal(overrideById.get('subagent').config.maxDepth, 2);
});

test('dsh-overlay: LLM overlay returns the empty result when no sibling rows exist', async () => {
  const root = await makeTempDir('beautify-llm-overlay-empty-');
  const res = await buildDshLlmOverlay({
    dataDir: path.join(root, 'data'),
    dshHome: path.join(root, 'missing-dsh'),
  });
  assert.equal(res.hash, 'empty');
  assert.equal(res.overlayPath, undefined);
  assert.deepEqual(res.providerIds, []);
  assert.deepEqual(res.sourceProfiles, []);
});

test('dsh-overlay: sandbox overlay writes mode, workspaceRoot, and deduped canonical roots', async () => {
  const root = await makeTempDir('beautify-sandbox-overlay-');
  const dataDir = path.join(root, 'data');
  const extraA = await makeTempDir('beautify-extra-a-');
  const extraB = await makeTempDir('beautify-extra-b-');
  const workspaceRoot = await makeTempDir('beautify-workspace-');
  const expectedA = realpathSync.native(extraA);
  const expectedB = realpathSync.native(extraB);

  const res = await buildDshSandboxOverlay({
    dataDir,
    mode: 'workspace-write',
    additionalWritableRoots: [extraA, extraA + path.sep, path.join(extraA, '.'), extraB, '   '],
    workspaceRootFallback: workspaceRoot,
  });
  assert.equal(existsSync(res.overlayPath), true);
  assert.equal(path.basename(res.overlayPath).startsWith('dsh-sandbox-overlay-'), true);
  assert.deepEqual(res.roots, [expectedA, expectedB]);

  const raw = await readFile(res.overlayPath, 'utf8');
  assert.notEqual(raw.charCodeAt(0), 0xfeff);
  assert.equal(res.hash, createHash('sha256').update(raw).digest('hex'));
  const parsed = yaml.load(raw);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'sandbox-policy');
  assert.equal(parsed[0].name, '@deepseek-ai/dsh-sandbox-policy');
  assert.equal(parsed[0].config.mode, 'workspace-write');
  assert.equal(parsed[0].config.workspaceRoot, workspaceRoot);
  assert.deepEqual(parsed[0].config.additionalWritableRoots, [expectedA, expectedB]);

  const resAgain = await buildDshSandboxOverlay({
    dataDir,
    mode: 'workspace-write',
    additionalWritableRoots: [extraA, extraB],
    workspaceRootFallback: workspaceRoot,
  });
  assert.equal(resAgain.hash, res.hash);
});

// ---------------------------------------------------------------------------
// Spawn resolution helpers
// ---------------------------------------------------------------------------

test('spawn helpers: prepareSpawnInvocation flags and Windows .cmd/.bat fallback', () => {
  const win = prepareSpawnInvocation(
    { executable: 'C:\\tools\\dsh.cmd', args: ['--profile', 'acp', '--patch', 'C:\\tmp dir\\o.yml'] },
    { platform: 'win32', comSpec: 'cmd.exe', env: { DSH_PERMISSION_MODE: 'read-only' } },
  );
  assert.equal(win.shell, false);
  assert.equal(win.executable, 'cmd.exe');
  assert.equal(win.windowsVerbatimArguments, true);
  assert.deepEqual(win.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(win.args[3], /dsh\.cmd/);
  assert.equal(win.env.DSH_PERMISSION_MODE, 'read-only');

  const posix = prepareSpawnInvocation(
    { executable: '/usr/bin/dsh', args: ['--profile', 'acp'] },
    { platform: 'linux', env: { DSH_PERMISSION_MODE: 'workspace-write' } },
  );
  assert.equal(posix.shell, false);
  assert.equal(posix.executable, '/usr/bin/dsh');
  assert.deepEqual(posix.args, ['--profile', 'acp']);
  assert.equal(posix.windowsVerbatimArguments, undefined);
  assert.equal(posix.env.DSH_PERMISSION_MODE, 'workspace-write');
});

test('spawn helpers: Windows cmd shim parsing resolves node-script and executable shims', () => {
  const npmShim = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\dsh\\cli.js" %*',
  ].join('\r\n');
  const parsed = parseWindowsCmdShimContent(npmShim, 'C:\\Users\\me\\AppData\\Roaming\\npm', {
    existsSync: () => true,
    isFile: () => true,
    nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
  });
  assert.ok(parsed);
  assert.equal(parsed.kind, 'node-script');
  assert.equal(parsed.executable, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(parsed.scriptPath, 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\dsh\\cli.js');
  assert.deepEqual(parsed.prefixArgs, ['C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\dsh\\cli.js']);
  assert.deepEqual(parsed.suffixArgs, []);

  // Shape of the dsh.cmd shipped with DeepSeek Harness Desktop (executable shim).
  const desktopShim = [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'set "ELECTRON_RUN_AS_NODE=1"',
    '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js" %*',
    'exit /b %errorlevel%',
  ].join('\r\n');
  const cmdDir = 'C:\\Apps\\DeepSeek Harness\\resources\\runtime\\cli\\bin';
  const desktop = parseWindowsCmdShimContent(desktopShim, cmdDir, {
    existsSync: () => true,
    isFile: () => true,
    nodeExecutable: 'node',
  });
  assert.ok(desktop);
  assert.equal(desktop.kind, 'executable');
  assert.equal(desktop.executable, 'C:\\Apps\\DeepSeek Harness\\DeepSeek Harness.exe');
  assert.deepEqual(desktop.prefixArgs, [
    '--expose-internals',
    'C:\\Apps\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js',
  ]);
  assert.equal(desktop.env.ELECTRON_RUN_AS_NODE, '1');

  // A shim whose target executable does not exist must not be treated as resolvable.
  const missing = parseWindowsCmdShimContent(desktopShim, cmdDir, {
    existsSync: () => false,
    isFile: () => false,
  });
  assert.equal(missing, undefined);
});

test('spawn helpers: detectCommand / isDshAcpInstalled report availability', () => {
  assert.equal(findExecutableOnPath('definitely-not-a-real-command-xyz'), undefined);
  assert.deepEqual(detectCommand('definitely-not-a-real-command-xyz', []), { installed: false });

  const info = isDshAcpInstalled();
  assert.equal(typeof info.installed, 'boolean');
  if (info.installed) {
    assert.equal(typeof info.resolvedExecutable, 'string');
    assert.ok(info.resolvedExecutable.length > 0);
  }
});

test('parseAcpConfigOptions falls back to legacy session models', () => {
  const parsed = parseAcpConfigOptions(null, {
    availableModels: [{ modelId: 'm1', name: 'Model 1' }, { modelId: 'm2' }],
    currentModelId: 'm1',
  });
  assert.deepEqual(parsed.models, [
    { value: 'm1', name: 'Model 1' },
    { value: 'm2', name: 'm2' },
  ]);
  assert.equal(parsed.currentModel, 'm1');
  assert.deepEqual(parsed.reasoningOptions, []);
});

// ---------------------------------------------------------------------------
// In-memory fake DSH ACP agent
// ---------------------------------------------------------------------------

let agentSeq = 0;

function createMockDshAgent() {
  agentSeq += 1;
  const prefix = `ses${agentSeq}`;
  const modelFlash = '["deepseek-official","deepseek-flash"]';
  const modelPro = '["deepseek-official","deepseek-v4-pro"]';
  const state = {
    initializeCalls: 0,
    newSessionCalls: [],
    resumeCalls: [],
    loadCalls: [],
    closeCalls: [],
    configCalls: [],
    prompts: [],
    cancelCalls: [],
    permissionOutcomes: [],
    sessions: new Map(),
    counter: 0,
  };
  let clientCtx;

  const buildOptions = (modelValue, effortValue) => {
    const isPro = modelValue.includes('deepseek-v4-pro');
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: modelValue,
        options: [
          {
            group: 'deepseek-official',
            name: 'DeepSeek',
            options: [
              { value: modelFlash, name: 'DeepSeek-V4.1-Flash' },
              { value: modelPro, name: 'DeepSeek-V4-Pro' },
            ],
          },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: effortValue,
        options: isPro
          ? [
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ]
          : [{ value: 'medium', name: 'Medium' }],
      },
    ];
  };

  const app = createAcpAgentApp({ name: 'mock-dsh-acp' })
    .onConnect((conn) => {
      clientCtx = conn.client;
    })
    .onRequest(methods.agent.initialize, async () => {
      state.initializeCalls += 1;
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'mock-dsh', version: '0.1.0' },
        agentCapabilities: {
          mcpCapabilities: { http: true },
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: { close: {}, list: {}, resume: {} },
        },
        authMethods: [],
      };
    })
    .onRequest(methods.agent.session.new, async ({ params }) => {
      state.counter += 1;
      const sessionId = `${prefix}_${state.counter}`;
      state.sessions.set(sessionId, {
        cwd: params.cwd,
        modelValue: modelFlash,
        effortValue: 'medium',
        cancelled: false,
        additionalDirectories: params.additionalDirectories,
      });
      state.newSessionCalls.push({
        sessionId,
        cwd: params.cwd,
        additionalDirectories: params.additionalDirectories,
      });
      return { sessionId, configOptions: buildOptions(modelFlash, 'medium') };
    })
    .onRequest(methods.agent.session.resume, async ({ params }) => {
      state.resumeCalls.push({ sessionId: params.sessionId, cwd: params.cwd });
      let session = state.sessions.get(params.sessionId);
      if (!session) {
        session = { cwd: params.cwd, modelValue: modelFlash, effortValue: 'medium', cancelled: false };
        state.sessions.set(params.sessionId, session);
      }
      return { configOptions: buildOptions(session.modelValue, session.effortValue) };
    })
    .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
      const session = state.sessions.get(params.sessionId);
      if (!session) throw new Error('unknown session');
      const value = typeof params.value === 'string' ? params.value : String(params.value);
      state.configCalls.push({ sessionId: params.sessionId, configId: params.configId, value });
      if (params.configId === 'model') session.modelValue = value;
      if (params.configId === 'reasoning_effort') session.effortValue = value;
      return { configOptions: buildOptions(session.modelValue, session.effortValue) };
    })
    .onRequest(methods.agent.session.close, async ({ params }) => {
      state.closeCalls.push(params.sessionId);
      return {};
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      state.cancelCalls.push(params.sessionId);
      const session = state.sessions.get(params.sessionId);
      if (session) session.cancelled = true;
    })
    .onRequest(methods.agent.session.prompt, async ({ params }) => {
      const session = state.sessions.get(params.sessionId);
      if (!session) throw new Error('unknown session');
      session.cancelled = false;
      const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
      state.prompts.push({ sessionId: params.sessionId, text });

      if (text.includes('WAIT_CANCEL')) {
        await new Promise((resolve) => {
          const timer = setInterval(() => {
            if (session.cancelled) {
              clearInterval(timer);
              resolve();
            }
          }, 10);
        });
        return { stopReason: 'cancelled' };
      }

      const callId = `call_${state.counter}`;
      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          title: 'bash',
          kind: 'other',
          status: 'in_progress',
          rawInput: { command: 'npm test' },
        },
      });

      const perm = await clientCtx.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: callId },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      state.permissionOutcomes.push(perm.outcome);
      const allowed = perm.outcome.outcome === 'selected' && perm.outcome.optionId === 'allow-once';

      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: allowed ? 'completed' : 'failed',
          content: [{ type: 'content', content: { type: 'text', text: allowed ? 'ok' : 'denied' } }],
        },
      });
      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Checking tests...' },
        },
      });
      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: allowed ? `Done (${session.modelValue}/${session.effortValue})` : 'Permission denied',
          },
        },
      });
      await clientCtx.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'usage_update', used: 1200, size: 64000 },
      });
      return {
        stopReason: 'end_turn',
        usage: { totalTokens: 1500, inputTokens: 900, outputTokens: 600, cachedReadTokens: 100 },
      };
    });

  return { app, state, modelFlash, modelPro };
}

/** Builds an in-memory ACP transport: client <-> fake agent over NDJSON TransformStreams. */
function createInMemoryTransport() {
  const agents = [];
  const factory = async () => {
    const mock = createMockDshAgent();
    agents.push(mock);
    const clientToAgent = new TransformStream();
    const agentToClient = new TransformStream();
    const clientStream = ndJsonStream(clientToAgent.writable, agentToClient.readable);
    const agentStream = ndJsonStream(agentToClient.writable, clientToAgent.readable);
    mock.app.connect(agentStream);
    return { stream: clientStream };
  };
  return { factory, agents };
}

// ---------------------------------------------------------------------------
// runDshAcpTurn
// ---------------------------------------------------------------------------

test('runDshAcpTurn: new session, model + reasoning overrides, updates, auto-allow permission, usage merge', async () => {
  const root = await makeTempDir('beautify-turn-basic-');
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  await mkdir(cwd, { recursive: true });
  const transport = createInMemoryTransport();

  const events = {
    sessionCreated: [],
    text: [],
    thought: [],
    toolCalls: [],
    toolResults: [],
    usages: [],
  };
  const result = await runDshAcpTurn({
    cwd,
    prompt: 'hello dsh',
    permission: 'workspace-write',
    model: 'DeepSeek-V4-Pro',
    reasoningEffort: 'high',
    dataDir,
    dshHome: path.join(root, 'dsh-home'),
    transportFactory: transport.factory,
    onSessionCreated: (id) => events.sessionCreated.push(id),
    onText: (chunk) => events.text.push(chunk),
    onThought: (chunk) => events.thought.push(chunk),
    onToolCall: (info) => events.toolCalls.push(info),
    onToolResult: (callId, status, preview) => events.toolResults.push({ callId, status, preview }),
    onUsage: (usage) => events.usages.push(usage),
  });

  const mock = transport.agents[0];
  assert.ok(mock, 'transport should be used once');
  assert.equal(mock.state.initializeCalls, 1);
  assert.equal(mock.state.newSessionCalls.length, 1);
  assert.equal(mock.state.newSessionCalls[0].cwd, path.resolve(cwd));
  assert.equal(mock.state.resumeCalls.length, 0);

  // Model + reasoning applied through session/set_config_option.
  assert.deepEqual(
    mock.state.configCalls.map((c) => [c.configId, c.value]),
    [
      ['model', mock.modelPro],
      ['reasoning_effort', 'high'],
    ],
  );

  assert.equal(result.ok, true);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.sessionId, mock.state.newSessionCalls[0].sessionId);
  assert.equal(result.outputText, `Done (${mock.modelPro}/high)`);
  assert.equal(result.thoughtSummary, 'Checking tests...');
  assert.equal(result.model, mock.modelPro);
  assert.equal(result.modelSkipped, undefined);
  assert.equal(result.error, undefined);
  assert.equal(result.aborted, undefined);
  assert.equal(result.timedOut, undefined);

  // usage_update is mapped to totalTokens/contextWindow, then merged with prompt usage.
  assert.deepEqual(events.usages, [
    { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 1200, contextWindow: 64000 },
    { inputTokens: 900, outputTokens: 600, cachedInputTokens: 100, totalTokens: 1500, contextWindow: 64000 },
  ]);
  assert.deepEqual(result.usage, {
    inputTokens: 900,
    outputTokens: 600,
    cachedInputTokens: 100,
    totalTokens: 1500,
    contextWindow: 64000,
  });

  // Permission was auto-allowed (default policy picks allow_once).
  assert.deepEqual(mock.state.permissionOutcomes, [{ outcome: 'selected', optionId: 'allow-once' }]);

  assert.deepEqual(events.sessionCreated, [result.sessionId]);
  assert.deepEqual(events.text, [`Done (${mock.modelPro}/high)`]);
  assert.deepEqual(events.thought, ['Checking tests...']);
  assert.deepEqual(events.toolCalls, [
    { callId: 'call_1', title: 'bash', kind: 'other', rawInput: { command: 'npm test' } },
  ]);
  assert.deepEqual(events.toolResults, [{ callId: 'call_1', status: 'completed', preview: 'ok' }]);
});

test('runDshAcpTurn: reuses one pooled connection for multiple sessions and resumes on a fresh connection', async () => {
  const root = await makeTempDir('beautify-turn-pool-');
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  await mkdir(cwd, { recursive: true });

  const transport = createInMemoryTransport();
  const first = await runDshAcpTurn({ cwd, prompt: 'first', dataDir, transportFactory: transport.factory });
  const second = await runDshAcpTurn({ cwd, prompt: 'second', dataDir, transportFactory: transport.factory });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(transport.agents.length, 1, 'same pool key must reuse one connection');
  assert.equal(transport.agents[0].state.initializeCalls, 1);
  assert.equal(transport.agents[0].state.newSessionCalls.length, 2);
  assert.notEqual(first.sessionId, second.sessionId);

  // A different permission mode must use a separate pooled connection (separate DSH process).
  const readOnly = await runDshAcpTurn({
    cwd,
    prompt: 'read only',
    permission: 'read-only',
    dataDir,
    transportFactory: transport.factory,
  });
  assert.equal(readOnly.ok, true);
  assert.equal(transport.agents.length, 2);

  // A fresh connection has no active session -> session/resume is used.
  const freshTransport = createInMemoryTransport();
  const resumed = await runDshAcpTurn({
    cwd,
    prompt: 'resume me',
    sessionId: first.sessionId,
    dataDir,
    transportFactory: freshTransport.factory,
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.sessionId, first.sessionId);
  assert.equal(freshTransport.agents.length, 1);
  assert.equal(freshTransport.agents[0].state.resumeCalls.length, 1);
  assert.equal(freshTransport.agents[0].state.resumeCalls[0].sessionId, first.sessionId);
  assert.equal(freshTransport.agents[0].state.newSessionCalls.length, 0);
  assert.equal(freshTransport.agents[0].state.prompts[0].text, 'resume me');
});

test('runDshAcpTurn: lenient model/reasoning skips unmatched overrides, strictModel throws', async () => {
  const root = await makeTempDir('beautify-turn-lenient-');
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  await mkdir(cwd, { recursive: true });
  const transport = createInMemoryTransport();

  const lenient = await runDshAcpTurn({
    cwd,
    prompt: 'lenient',
    model: 'no-such-model-xyz',
    reasoningEffort: 'ultra',
    dataDir,
    transportFactory: transport.factory,
  });
  assert.equal(lenient.ok, true);
  assert.equal(lenient.modelSkipped, true);
  assert.equal(lenient.reasoningSkipped, true);
  assert.match(lenient.modelNote, /no-such-model-xyz/);
  assert.match(lenient.modelNote, /ultra/);
  assert.equal(lenient.model, transport.agents[0].modelFlash);
  assert.equal(transport.agents[0].state.configCalls.length, 0, 'no overrides applied');

  // provider/model shorthand resolves to the JSON-encoded DSH model value.
  const applied = await runDshAcpTurn({
    cwd,
    prompt: 'applied',
    model: 'deepseek-official/deepseek-v4-pro',
    reasoningEffort: 'high',
    dataDir,
    transportFactory: transport.factory,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.modelSkipped, undefined);
  assert.equal(applied.reasoningSkipped, undefined);
  assert.equal(applied.modelNote, undefined);
  assert.equal(applied.model, transport.agents[0].modelPro);
  assert.deepEqual(
    transport.agents[0].state.configCalls.map((c) => [c.configId, c.value]),
    [
      ['model', transport.agents[0].modelPro],
      ['reasoning_effort', 'high'],
    ],
  );

  // strictModel keeps the reference throw-on-mismatch behaviour.
  await assert.rejects(
    runDshAcpTurn({
      cwd,
      prompt: 'strict model',
      model: 'no-such-model-xyz',
      strictModel: true,
      dataDir,
      transportFactory: transport.factory,
    }),
    /Requested model "no-such-model-xyz" not found in dsh catalog/,
  );
  await assert.rejects(
    runDshAcpTurn({
      cwd,
      prompt: 'strict reasoning',
      reasoningEffort: 'ultra',
      strictModel: true,
      dataDir,
      transportFactory: transport.factory,
    }),
    /Requested reasoningEffort "ultra" is not supported by the selected model/,
  );
});

test('runDshAcpTurn: total timeout and idle watchdog send session/cancel and keep the connection alive', async () => {
  const root = await makeTempDir('beautify-turn-timeout-');
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  await mkdir(cwd, { recursive: true });
  const transport = createInMemoryTransport();

  const started = Date.now();
  const total = await runDshAcpTurn({
    cwd,
    prompt: 'WAIT_CANCEL total',
    timeoutMs: 120,
    idleTimeoutMs: 10000,
    dataDir,
    transportFactory: transport.factory,
  });
  assert.equal(total.ok, false);
  assert.equal(total.timedOut, true);
  assert.match(total.error, /timed out after 120ms/);
  assert.ok(total.sessionId.length > 0);
  assert.ok(Date.now() - started < 5000, 'timeout must not wait for the prompt to finish');
  assert.equal(transport.agents[0].state.cancelCalls.length, 1);
  assert.equal(transport.agents[0].state.cancelCalls[0], total.sessionId);

  const idle = await runDshAcpTurn({
    cwd,
    prompt: 'WAIT_CANCEL idle',
    timeoutMs: 10000,
    idleTimeoutMs: 120,
    dataDir,
    transportFactory: transport.factory,
  });
  assert.equal(idle.ok, false);
  assert.equal(idle.timedOut, true);
  assert.match(idle.error, /idle timeout/);
  assert.equal(transport.agents[0].state.cancelCalls.length, 2);

  // The pooled connection must survive the cancelled turns.
  const after = await runDshAcpTurn({ cwd, prompt: 'after timeouts', dataDir, transportFactory: transport.factory });
  assert.equal(after.ok, true);
  assert.equal(transport.agents.length, 1);
});

test('runDshAcpTurn: AbortSignal cancels the turn and returns aborted', async () => {
  const root = await makeTempDir('beautify-turn-abort-');
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  await mkdir(cwd, { recursive: true });

  // Pre-aborted signal short-circuits without touching the transport.
  const pre = createInMemoryTransport();
  const preAborted = new AbortController();
  preAborted.abort();
  const skipped = await runDshAcpTurn({
    cwd,
    prompt: 'never sent',
    signal: preAborted.signal,
    dataDir,
    transportFactory: pre.factory,
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.aborted, true);
  assert.match(skipped.error, /aborted/);
  assert.equal(pre.agents.length, 0);

  const transport = createInMemoryTransport();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60);
  try {
    const aborted = await runDshAcpTurn({
      cwd,
      prompt: 'WAIT_CANCEL abort',
      signal: controller.signal,
      dataDir,
      transportFactory: transport.factory,
    });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.aborted, true);
    assert.match(aborted.error, /aborted by caller/);
    assert.equal(transport.agents[0].state.cancelCalls.length, 1);
  } finally {
    clearTimeout(timer);
  }
});

test('runDshAcpTurn: caller onPermissionRequest can deny or cancel', async () => {
  const root = await makeTempDir('beautify-turn-perm-');
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  await mkdir(cwd, { recursive: true });
  const transport = createInMemoryTransport();
  const seen = [];

  const denied = await runDshAcpTurn({
    cwd,
    prompt: 'deny this',
    dataDir,
    transportFactory: transport.factory,
    onPermissionRequest: async (request) => {
      seen.push(request);
      return 'deny';
    },
  });
  assert.equal(denied.ok, true);
  assert.equal(denied.outputText, 'Permission denied');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].toolName, 'bash');
  assert.deepEqual(seen[0].options, [
    { optionId: 'allow-once', kind: 'allow_once' },
    { optionId: 'allow-always', kind: 'allow_always' },
    { optionId: 'reject-once', kind: 'reject_once' },
  ]);
  assert.deepEqual(transport.agents[0].state.permissionOutcomes[0], {
    outcome: 'selected',
    optionId: 'reject-once',
  });

  const cancelled = await runDshAcpTurn({
    cwd,
    prompt: 'cancel permission',
    dataDir,
    transportFactory: transport.factory,
    onPermissionRequest: async () => 'cancelled',
  });
  assert.equal(cancelled.ok, true);
  assert.deepEqual(transport.agents[0].state.permissionOutcomes[1], { outcome: 'cancelled' });
});

test('cancelDshAcpSession sends session/cancel to the owning connection', async () => {
  const root = await makeTempDir('beautify-cancel-');
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  await mkdir(cwd, { recursive: true });
  const transport = createInMemoryTransport();
  const turn = await runDshAcpTurn({ cwd, prompt: 'hello', dataDir, transportFactory: transport.factory });
  assert.equal(turn.ok, true);

  await cancelDshAcpSession(turn.sessionId);
  assert.deepEqual(transport.agents[0].state.cancelCalls, [turn.sessionId]);

  // Unknown sessions are a no-op.
  await cancelDshAcpSession('ses_does_not_exist');
  await cancelDshAcpSession('');
});

test('probeDshAcp: reads configOptions, closes the throwaway session, and caches results', async () => {
  const root = await makeTempDir('beautify-probe-');
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  await mkdir(cwd, { recursive: true });
  const transport = createInMemoryTransport();

  const first = await probeDshAcp({
    cwd,
    dataDir,
    transportFactory: transport.factory,
    force: true,
  });
  assert.equal(first.installed, true);
  assert.equal(first.connected, true);
  assert.equal(first.error, undefined);
  assert.equal(first.models.length, 2);
  assert.deepEqual(first.models.map((m) => m.provider), ['deepseek-official', 'deepseek-official']);
  assert.equal(first.currentModel, transport.agents[0].modelFlash);
  assert.deepEqual(first.reasoningOptions.map((r) => r.value), ['medium']);
  assert.equal(first.currentReasoningEffort, 'medium');
  assert.equal(typeof first.probedAt, 'number');
  assert.equal(transport.agents[0].state.newSessionCalls.length, 1);
  assert.equal(transport.agents[0].state.closeCalls.length, 1);
  assert.equal(
    transport.agents[0].state.closeCalls[0],
    transport.agents[0].state.newSessionCalls[0].sessionId,
  );

  // Cached result is served without a new session.
  const cached = await probeDshAcp({ cwd, dataDir, transportFactory: transport.factory });
  assert.equal(cached.probedAt, first.probedAt);
  assert.equal(transport.agents[0].state.newSessionCalls.length, 1);

  // force bypasses the cache.
  const refreshed = await probeDshAcp({ cwd, dataDir, transportFactory: transport.factory, force: true });
  assert.ok(refreshed.probedAt >= first.probedAt);
  assert.equal(transport.agents[0].state.newSessionCalls.length, 2);

  // A pre-aborted signal fails fast without spawning.
  const aborted = new AbortController();
  aborted.abort();
  const freshTransport = createInMemoryTransport();
  const abortedProbe = await probeDshAcp({
    cwd,
    dataDir,
    transportFactory: freshTransport.factory,
    signal: aborted.signal,
    force: true,
  });
  assert.equal(abortedProbe.installed, true);
  assert.equal(abortedProbe.connected, false);
  assert.match(abortedProbe.error, /aborted/i);
});

test('disposeDshAcp clears pooled connections and probe caches', async () => {
  const root = await makeTempDir('beautify-dispose-');
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  await mkdir(cwd, { recursive: true });
  const transport = createInMemoryTransport();

  const before = await probeDshAcp({ cwd, dataDir, transportFactory: transport.factory, force: true });
  assert.equal(before.connected, true);
  await disposeDshAcp();

  const afterDispose = await probeDshAcp({ cwd, dataDir, transportFactory: transport.factory });
  assert.equal(afterDispose.connected, true);
  assert.equal(
    transport.agents.length,
    2,
    'disposeDshAcp must drop the pooled connection and probe cache so a fresh one is created',
  );
  assert.equal(transport.agents[1].state.newSessionCalls.length, 1);
});
