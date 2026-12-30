// @ts-nocheck
// 1:1 migration from sidecars/beautify_hub/injector.mjs (host-side CDP injector); remove incrementally
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { INJECT_BUNDLE, INJECT_BUNDLE_HASH } from './inject-bundle.mjs';
import { ensureLoopbackNoProxy, loopbackFetch } from './loopback_fetch.mjs';

// Page runtime + shared pure helpers are authored in src/inject/*.ts and bundled into
// sidecars/beautify_hub/inject-bundle.mjs by scripts/build-inject.mjs.
export {
  computeChatPopoverLayout,
  computeSubagentSidebarLayout,
  evaluateAutoCompactGuard,
  inspectQueuedItemIsCompact,
  isForeignThemeStyle,
} from './inject-bundle.mjs';
const execFileAsync = promisify(execFile);
const INSTANCE_TS = Date.now();
const INTERVAL_MS = 1500;
const BINDING_NAME = '__agyBeautifyInvoke';

export function parseWindowsTasklistPids(stdout = '') {
  const pids = new Set();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^"[^"]+","(\d+)"/.exec(line.trim());
    if (m) pids.add(m[1]);
  }
  return pids;
}

export function parseWindowsListeningPortsForPids(netstatStdout = '', pids = new Set()) {
  const pidSet = pids instanceof Set ? pids : new Set((Array.isArray(pids) ? pids : []).map(String));
  const ports = [];
  const seen = new Set();
  for (const line of String(netstatStdout || '').split(/\r?\n/)) {
    const m = /^\s*TCP\s+(?:127\.0\.0\.1|\[::1\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!m) continue;
    const port = m[1];
    const pid = m[2];
    const n = Number.parseInt(port, 10);
    if (!pidSet.has(pid) || !Number.isInteger(n) || n < 1024 || n > 65535 || seen.has(port)) continue;
    seen.add(port);
    ports.push(port);
  }
  return ports;
}

export function parseLsofListeningPorts(lsofStdout = '') {
  const ports = [];
  const seen = new Set();
  for (const line of String(lsofStdout || '').split(/\r?\n/)) {
    const m = /(?:127\.0\.0\.1|\[::1\]|localhost|\*):(\d+)\s+\(LISTEN\)/i.exec(line);
    if (!m) continue;
    const port = m[1];
    const n = Number.parseInt(port, 10);
    if (!Number.isInteger(n) || n < 1024 || n > 65535 || seen.has(port)) continue;
    seen.add(port);
    ports.push(port);
  }
  return ports;
}

export async function discoverHostAntigravityCdpPorts({
  platform = process.platform,
  execFileImpl = execFileAsync,
  excludePids = new Set([String(process.pid)]),
} = {}) {
  try {
    if (platform === 'win32') {
      const [{ stdout: tlOut }, { stdout: nsOut }] = await Promise.all([
        execFileImpl('tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'], { timeout: 2500, windowsHide: true }),
        execFileImpl('netstat', ['-ano', '-p', 'tcp'], { timeout: 2500, windowsHide: true }),
      ]);
      const pids = parseWindowsTasklistPids(tlOut);
      for (const ex of excludePids) pids.delete(String(ex));
      return parseWindowsListeningPortsForPids(nsOut, pids);
    }
    if (platform === 'darwin') {
      const { stdout } = await execFileImpl('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-c', 'Antigravity'], { timeout: 2500 });
      return parseLsofListeningPorts(stdout);
    }
  } catch {}
  return [];
}

export function discoverLinuxProcCdpHints({ procDir = '/proc' } = {}) {
  const userDataDirs = [];
  const directPorts = [];
  const seenDirs = new Set();
  const seenPorts = new Set();
  const addDir = d => {
    const clean = String(d || '').trim().replace(/^["']|["']$/g, '');
    if (clean && !seenDirs.has(clean)) {
      seenDirs.add(clean);
      userDataDirs.push(clean);
    }
  };
  const addPort = p => {
    const n = Number.parseInt(String(p || '').trim(), 10);
    if (Number.isInteger(n) && n > 0 && n <= 65535 && !seenPorts.has(n)) {
      seenPorts.add(n);
      directPorts.push(String(n));
    }
  };
  let entries;
  try { entries = readdirSync(procDir); } catch { return { userDataDirs, directPorts }; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let raw;
    try { raw = readFileSync(join(procDir, name, 'cmdline'), 'utf8'); } catch { continue; }
    if (!raw || !/antigravity/i.test(raw)) continue;
    const args = raw.split('\0').filter(Boolean);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a.startsWith('--user-data-dir=')) {
        addDir(a.slice('--user-data-dir='.length));
      } else if (a === '--user-data-dir' && args[i + 1]) {
        addDir(args[++i]);
      } else if (a.startsWith('--remote-debugging-port=')) {
        addPort(a.slice('--remote-debugging-port='.length));
      } else if (a === '--remote-debugging-port' && args[i + 1]) {
        addPort(args[++i]);
      }
    }
  }
  return { userDataDirs, directPorts };
}

export function resolveDevToolsPortCandidates({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  existsImpl = existsSync,
  statImpl = statSync,
  procDir = '/proc',
} = {}) {
  const rawFiles = [];
  const pushFile = p => {
    if (p && !rawFiles.includes(p)) rawFiles.push(p);
  };
  let directPorts = [];

  if (platform === 'darwin') {
    for (const p of [
      join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
      join(home, 'Library', 'Application Support', 'Antigravity - Insiders', 'DevToolsActivePort'),
      join(home, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort'),
      join(home, 'Library', 'Application Support', 'Google', 'Antigravity', 'DevToolsActivePort'),
    ]) pushFile(p);
  } else if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    for (const p of [
      join(appData, 'Antigravity', 'DevToolsActivePort'),
      join(appData, 'Antigravity - Insiders', 'DevToolsActivePort'),
      join(appData, 'Antigravity IDE', 'DevToolsActivePort'),
    ]) pushFile(p);
  } else {
    const hints = discoverLinuxProcCdpHints({ procDir });
    for (const ud of hints.userDataDirs) pushFile(join(ud, 'DevToolsActivePort'));
    directPorts = hints.directPorts;
    const xdg = env.XDG_CONFIG_HOME || join(home, '.config');
    for (const p of [
      join(xdg, 'Antigravity', 'DevToolsActivePort'),
      join(xdg, 'antigravity', 'DevToolsActivePort'),
      join(xdg, 'Antigravity - Insiders', 'DevToolsActivePort'),
      join(xdg, 'Antigravity IDE', 'DevToolsActivePort'),
      join(xdg, 'Google', 'Antigravity', 'DevToolsActivePort'),
      join(xdg, 'google-antigravity', 'DevToolsActivePort'),
      join(home, '.config', 'Antigravity', 'DevToolsActivePort'),
      join(home, '.config', 'antigravity', 'DevToolsActivePort'),
      join(home, '.gemini', 'antigravity', 'DevToolsActivePort'),
      join(home, 'snap', 'antigravity', 'current', '.config', 'Antigravity', 'DevToolsActivePort'),
      join(home, 'snap', 'antigravity', 'common', '.config', 'Antigravity', 'DevToolsActivePort'),
      join(home, '.var', 'app', 'com.google.antigravity', 'config', 'Antigravity', 'DevToolsActivePort'),
      join(home, '.var', 'app', 'com.google.Antigravity', 'config', 'Antigravity', 'DevToolsActivePort'),
    ]) pushFile(p);
    if (env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
      pushFile(join(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'DevToolsActivePort'));
    }
  }
  if (env.AGY_BROWSER_ACTIVE_PORT_FILE) {
    pushFile(env.AGY_BROWSER_ACTIVE_PORT_FILE);
  }

  const existing = rawFiles
    .filter(p => {
      try { return Boolean(existsImpl(p)); } catch { return false; }
    })
    .map(p => {
      let mtimeMs = 0;
      try { mtimeMs = Number(statImpl(p)?.mtimeMs) || 0; } catch {}
      return { path: p, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .map(x => x.path);

  return { files: existing, fallbackFile: rawFiles[0] || '', directPorts };
}

export function resolveDevToolsPortFile(opts = {}) {
  const { files, fallbackFile } = resolveDevToolsPortCandidates(opts);
  return files[0] || fallbackFile;
}

export function createComposerOriginResolver(productRoots = [], env = process.env, now = Date.now) {
  let session = null;
  return async function composerOrigin() {
    const address = env.ANTIGRAVITY_LS_ADDRESS;
    const token = env.ANTIGRAVITY_CSRF_TOKEN;
    const match = /^(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/.exec(address || '');
    if (!match || +match[2] > 65535 || !token) {
      session = null;
      return null;
    }
    for (const root of productRoots) {
      let hub;
      try {
        hub = JSON.parse(readFileSync(join(root, 'daemon', 'hub_' + match[2] + '.json'), 'utf8'));
      } catch {
        continue;
      }
      if (hub?.httpPort !== +match[2]) continue;
      // Antigravity v2.40.0+ serves the main hub page over http://127.0.0.1:<httpPort>,
      // while v2.39.0 and earlier served it over https://127.0.0.1:<httpsPort>. Accept both!
      const origins = [new URL('http://127.0.0.1:' + hub.httpPort).origin];
      if (Number.isInteger(hub.httpsPort) && hub.httpsPort >= 1 && hub.httpsPort <= 65535) {
        origins.push(new URL('https://127.0.0.1:' + hub.httpsPort).origin);
      }
      const sig = origins.join('|');
      if (!session || session.address !== address || session.token !== token || session.sig !== sig || session.pid !== hub.pid) {
        session = { address, token, origins, sig, pid: hub.pid, verified: false, retryAt: 0, delay: 3000 };
      }
      if (session.verified) return session.origins;
      if (now() < session.retryAt) return null;
      try {
        const res = await loopbackFetch(`http://${match[1]}:${match[2]}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': token },
          body: '{}',
          redirect: 'error',
          signal: AbortSignal.timeout(3000),
        });
        await res.body?.cancel();
        if (res.ok) {
          session.verified = true;
          return session.origins;
        }
      } catch {}
      session.retryAt = now() + session.delay;
      session.delay = Math.min(30_000, session.delay * 2);
      return null;
    }
    return null;
  };
}
export function buildRuntimeBundle(owner, initialSettings) {
  const hash = INJECT_BUNDLE_HASH;
  const code = '(()=>{' + INJECT_BUNDLE + '\nreturn __agyBeautifyInject.installBeautifyRuntime(' + Number(owner) + ',' + JSON.stringify(hash) + ',' + JSON.stringify(BINDING_NAME) + ',' + JSON.stringify(initialSettings) + ');})()';
  return { code, hash };
}

export function startBeautifyInjector({
  productRoots = [],
  portCacheFile = join(homedir(), '.gemini', 'config', 'agy-beautify', 'cdp-port-cache.json'),
  discoverHostPorts = discoverHostAntigravityCdpPorts,
  getSettings,
  getSettingsMeta,
  getWallpaperDataUri,
  getWallpaperCatalog,
  getPresets,
  getModulesMeta,
  isFreshInstall,
  getTelemetry,
  onInvoke,
  onStatus,
} = {}) {
  const owner = INSTANCE_TS;
  ensureLoopbackNoProxy();
  const sockets = new Map();
  const composerOrigin = createComposerOriginResolver(productRoots);
  let cachedPages = [];
  let lastListAt = 0;
  let lastErr = '';
  let cdpState = 'unknown';
  let stopped = false;
  let busy = false;
  let tickQueued = false;
  let lastWorkingPort = '';
  let lastWrittenCachedPort = '';
  let lastProcessScanAt = 0;
  let processScanPorts = [];

  const readPersistedPort = () => {
    if (!portCacheFile) return '';
    try {
      const obj = JSON.parse(readFileSync(portCacheFile, 'utf8'));
      const p = String(obj?.port || '').trim();
      return /^\d{1,5}$/.test(p) ? p : '';
    } catch {
      return '';
    }
  };

  const writePersistedPort = port => {
    const p = String(port || '').trim();
    if (!portCacheFile || !p || p === lastWrittenCachedPort) return;
    try {
      mkdirSync(dirname(portCacheFile), { recursive: true });
      writeFileSync(portCacheFile, JSON.stringify({ port: p, updatedAt: Date.now() }), 'utf8');
      lastWrittenCachedPort = p;
    } catch {}
  };

  const logOnce = msg => {
    if (lastErr !== msg) { lastErr = msg; console.error('[agy-beautify]', msg); }
  };

  const retire = (entry, id) => {
    if (entry.closed) return;
    entry.closed = true;
    for (const cb of entry.pending.values()) cb(undefined);
    entry.pending.clear();
    try { entry.ws.close(); } catch {}
    if (sockets.get(id) === entry) sockets.delete(id);
  };

  const command = (entry, method, params, timeoutMs = 6000) => new Promise(resolve => {
    if (entry.ws.readyState !== 1) return resolve(undefined);
    const id = entry.nextId++;
    const timer = setTimeout(() => { entry.pending.delete(id); resolve(undefined); }, timeoutMs);
    entry.pending.set(id, msg => { clearTimeout(timer); resolve(msg?.result); });
    try { entry.ws.send(JSON.stringify({ id, method, params })); }
    catch { clearTimeout(timer); entry.pending.delete(id); resolve(undefined); }
  });

  const evaluate = async (entry, context, expression, timeoutMs = 6000, { awaitPromise = false } = {}) => {
    if (!context || context !== entry.context) return undefined;
    const res = await command(entry, 'Runtime.evaluate', {
      uniqueContextId: context,
      expression,
      returnByValue: true,
      ...(awaitPromise ? { awaitPromise: true } : {}),
    }, timeoutMs);
    return res?.result?.value;
  };

  const connect = async target => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    const entry = {
      ws, pending: new Map(), nextId: 1, context: null, frameId: null,
      lastSettingsJson: '', lastWallpaperKey: '', lastCatalogJson: '', lastTelemetryJson: '',
      convId: '', activeModel: '', pageTitle: String(target.title || ''), lastActiveAt: Date.now(),
      origin: new URL(target.url).origin, closed: false,
    };
    await new Promise((resolve, reject) => {
      const fail = m => { clearTimeout(timer); retire(entry, target.id); reject(new Error(m)); };
      const timer = setTimeout(() => fail('ws timeout'), 3000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => fail('ws error');
    });
    if (stopped) { retire(entry, target.id); throw new Error('stopped'); }
    ws.onmessage = event => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.method === 'Runtime.executionContextCreated') {
          const ctx = msg.params.context;
          if (ctx.auxData?.isDefault && ctx.auxData.frameId === entry.frameId) {
            entry.context = ctx.origin === entry.origin ? ctx.uniqueId : null;
            entry.lastSettingsJson = '';
            entry.lastWallpaperKey = '';
            entry.lastCatalogJson = '';
            entry.lastTelemetryJson = '';
          }
        } else if (
          msg.method === 'Runtime.executionContextsCleared'
          || (msg.method === 'Runtime.executionContextDestroyed' && msg.params.executionContextUniqueId === entry.context)
        ) {
          entry.context = null;
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
          Promise.resolve()
            .then(() => onInvoke?.(JSON.parse(msg.params.payload)))
            .then(fb => {
              if (fb?.replyId && entry.context) {
                void evaluate(
                  entry,
                  entry.context,
                  `globalThis.__agyBeautifyRuntime?.resolveInvoke(${JSON.stringify(fb.replyId)},${JSON.stringify(fb.data ?? null)})`,
                  12000,
                );
              }
              if (fb?.message && !fb?.silent && entry.context) {
                void evaluate(entry, entry.context, `globalThis.__agyBeautifyRuntime?.notify(${JSON.stringify(fb.message)},${Boolean(fb.isError)})`);
              }
            })
            .catch(() => {});
        }
        const cb = entry.pending.get(msg.id);
        if (cb) { entry.pending.delete(msg.id); cb(msg); }
      } catch {}
    };
    ws.onerror = ws.onclose = () => retire(entry, target.id);
    sockets.set(target.id, entry);
    const tree = await command(entry, 'Page.getFrameTree', {});
    entry.frameId = tree?.frameTree?.frame?.id;
    if (!entry.frameId || !(await command(entry, 'Runtime.enable', {}))) {
      retire(entry, target.id);
      throw new Error('could not attach Runtime');
    }
    await command(entry, 'Runtime.addBinding', { name: BINDING_NAME });
    return entry;
  };

  const isSameLoopbackOrigin = (targetUrl, expectedOrigins) => {
    const list = Array.isArray(expectedOrigins) ? expectedOrigins : (expectedOrigins ? [expectedOrigins] : []);
    if (!list.length) return false;
    try {
      const tu = new URL(targetUrl);
      const loopHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
      if (!loopHosts.has(tu.hostname.toLowerCase())) return false;
      for (const exp of list) {
        try {
          const eu = new URL(exp);
          if (tu.protocol === eu.protocol && tu.port === eu.port && loopHosts.has(eu.hostname.toLowerCase())) {
            return true;
          }
        } catch {}
      }
      return false;
    } catch {
      return false;
    }
  };

  const listPages = async () => {
    let lastFetchErr = null;
    const now = Date.now();
    if (lastListAt && now - lastListAt < 4000) return cachedPages;
    const { files, directPorts } = resolveDevToolsPortCandidates();
    const portCandidates = [];
    const seenPorts = new Set();
    const addPort = p => {
      const s = String(p || '').trim();
      if (/^\d{1,5}$/.test(s) && Number(s) >= 1 && Number(s) <= 65535 && !seenPorts.has(s)) {
        seenPorts.add(s);
        portCandidates.push(s);
      }
    };
    for (const file of files) {
      try {
        addPort(readFileSync(file, 'utf8').split(/\r?\n/)[0].trim());
      } catch {}
    }
    for (const dp of directPorts) addPort(dp);
    // Recover from Antigravity deleting DevToolsActivePort when a second instance launches without --remote-debugging-port:
    // keep probing live connected WebSocket ports, cached target ports, and persisted fallback port.
    for (const entry of sockets.values()) {
      try {
        if (!entry.closed && entry.ws?.url) addPort(new URL(entry.ws.url).port);
      } catch {}
    }
    for (const t of cachedPages) {
      try {
        if (t?.webSocketDebuggerUrl) addPort(new URL(t.webSocketDebuggerUrl).port);
      } catch {}
    }
    if (lastWorkingPort) addPort(lastWorkingPort);
    const persistedPort = readPersistedPort();
    if (persistedPort) addPort(persistedPort);

    let hadRealCdpEndpoint = false;
    const probePort = async port => {
      const res = await loopbackFetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(900), redirect: 'error' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const targets = await res.json();
      if (!Array.isArray(targets)) throw new Error('invalid /json/list');
      hadRealCdpEndpoint = true;
      const origin = await composerOrigin();
      const loopHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
      const matched = targets.filter(t => {
        if (!origin || t?.type !== 'page' || typeof t.id !== 'string' || !t.id || !URL.canParse(t.url) || !isSameLoopbackOrigin(t.url, origin) || !URL.canParse(t.webSocketDebuggerUrl)) return false;
        const ws = new URL(t.webSocketDebuggerUrl);
        return ws.protocol === 'ws:'
          && Number(ws.port) === Number(port)
          && loopHosts.has(ws.hostname.toLowerCase())
          && ws.pathname === '/devtools/page/' + t.id
          && !ws.username
          && !ws.password;
      });
      if (origin && matched.length === 0 && targets.some(t => t?.type === 'page')) {
        // Not the active Antigravity renderer window (e.g. a different process or non-target port)
        return null;
      }
      cachedPages = matched;
      lastListAt = now;
      cdpState = origin ? 'ok' : 'unverified';
      if (matched.length > 0) {
        lastWorkingPort = String(port);
        writePersistedPort(port);
      }
      const ids = new Set(cachedPages.map(t => t.id));
      for (const [id, entry] of sockets) if (!ids.has(id) || !isSameLoopbackOrigin(entry.origin, origin)) retire(entry, id);
      return cachedPages;
    };

    const probeList = async ports => {
      let lastErr = null;
      let matchedAny = null;
      await Promise.all(ports.map(async port => {
        try {
          const res = await probePort(port);
          if (res !== null && matchedAny === null) matchedAny = res;
        } catch (err) {
          lastErr = err;
          if (String(port) === lastWorkingPort) lastWorkingPort = '';
        }
      }));
      if (matchedAny !== null) return matchedAny;
      throw lastErr || new Error('no reachable CDP port');
    };
    try {
      const r = await probeList(portCandidates);
      return r;
    } catch (err) {
      lastFetchErr = err;
    }

    // Throttled host process fallback when DevToolsActivePort was deleted before sidecar started
    if (now - lastProcessScanAt >= 15_000) {
      lastProcessScanAt = now;
      processScanPorts = await discoverHostPorts();
    }
    const extraPorts = processScanPorts.filter(p => !seenPorts.has(String(p)));
    for (const p of extraPorts) addPort(p);
    if (extraPorts.length > 0) {
      try {
        return await probeList(extraPorts);
      } catch (err) {
        lastFetchErr = err;
      }
    }
    const probedExtra = extraPorts.length > 0;
    const hasExplicitCdpSource = files.length > 0 || directPorts.length > 0 || hadRealCdpEndpoint;
    if (!hasExplicitCdpSource || (portCandidates.length === 0 && !probedExtra)) {
      cdpState = 'missing';
      logOnce('DevToolsActivePort not found');
      return [];
    }
    cdpState = 'unreachable';
    logOnce('CDP list failed: ' + (lastFetchErr?.message || 'unreachable'));
    return [];
  };

  const tick = async () => {
    if (stopped) return;
    if (busy) { tickQueued = true; return; }
    busy = true;
    try {
      const pages = await listPages();
      const rawSettings = getSettings ? getSettings() : {};
      const { recentReveals: _omit, ...basePageSettings } = rawSettings;
      const freshHold = Boolean(isFreshInstall && isFreshInstall() && !basePageSettings.onboardingCompleted);
      const pageSettings = freshHold ? { ...basePageSettings, _freshInstallHold: true } : basePageSettings;
      const revMeta = getSettingsMeta ? getSettingsMeta() : { ackClientRev: 0, sidecarRev: 0 };
      const settingsJson = JSON.stringify(pageSettings);
      const settingsSyncKey = settingsJson + ':' + revMeta.ackClientRev + ':' + revMeta.sidecarRev;
      const bundle = buildRuntimeBundle(owner, pageSettings);
      const wpId = pageSettings.wallpaperId || 'none';
      const wpDataUri = getWallpaperDataUri ? getWallpaperDataUri(wpId) : '';
      const wpKey = wpId + ':' + wpDataUri.length;
      const wpCatalog = getWallpaperCatalog ? getWallpaperCatalog() : [];
      const presets = getPresets ? getPresets() : [];
      const modulesMeta = getModulesMeta ? getModulesMeta() : null;
      const catalogJson = JSON.stringify([wpCatalog, presets, modulesMeta]);
      let okPages = 0;

      for (const target of pages) {
        if (stopped) break;
        try {
          const entry = sockets.get(target.id) || (await connect(target));
          const ctx = entry.context;
          if (!ctx) continue;
          const status = await evaluate(entry, ctx, `globalThis.__agyBeautifyRuntime ? { owner: globalThis.__agyBeautifyRuntime.owner, hash: globalThis.__agyBeautifyRuntime.hash, convId: globalThis.__agyBeautifyRuntime.readConversationId(), activeModel: globalThis.__agyBeautifyRuntime.readActiveModelLabel?.() || '' } : null`);
          if (status === undefined || stopped) continue;
          if (status?.owner > owner) { await stop(); return; }

          let convId = status?.convId || '';
          let activeModel = status?.activeModel || '';
          if (!status || status.owner !== owner || status.hash !== bundle.hash) {
            const installed = await evaluate(entry, ctx, bundle.code);
            if (installed === 'superseded') { await stop(); return; }
            if (!installed) continue;
            entry.lastSettingsJson = settingsSyncKey;
            entry.lastWallpaperKey = '';
            entry.lastCatalogJson = '';
            entry.lastTelemetryJson = '';
            convId = (await evaluate(entry, ctx, `globalThis.__agyBeautifyRuntime?.readConversationId() || ''`)) || '';
            activeModel = (await evaluate(entry, ctx, `globalThis.__agyBeautifyRuntime?.readActiveModelLabel?.() || ''`)) || '';
          } else if (entry.lastSettingsJson !== settingsSyncKey) {
            await evaluate(entry, ctx, `globalThis.__agyBeautifyRuntime?.updateSettings(${settingsJson},${JSON.stringify(revMeta)})`);
            entry.lastSettingsJson = settingsSyncKey;
          }

          if (entry.lastCatalogJson !== catalogJson) {
            await evaluate(entry, ctx, `globalThis.__agyBeautifyRuntime?.setCatalogs(${JSON.stringify(wpCatalog)},${JSON.stringify(presets)},${JSON.stringify(modulesMeta)})`);
            entry.lastCatalogJson = catalogJson;
          }

          if (entry.lastWallpaperKey !== wpKey) {
            await evaluate(entry, ctx, `globalThis.__agyBeautifyRuntime?.setWallpaperDataUri(${JSON.stringify(wpDataUri)},${JSON.stringify(wpId)})`);
            entry.lastWallpaperKey = wpKey;
          }

          if (getTelemetry) {
            const tele = await getTelemetry(convId);
            const teleJson = JSON.stringify(tele);
            if (entry.lastTelemetryJson !== teleJson) {
              await evaluate(entry, ctx, `globalThis.__agyBeautifyRuntime?.updateTelemetry(${teleJson})`);
              entry.lastTelemetryJson = teleJson;
            }
          }
          if (convId && convId !== entry.convId) entry.lastActiveAt = Date.now();
          entry.convId = convId || '';
          entry.activeModel = activeModel || '';
          if (target.title) entry.pageTitle = String(target.title);
          okPages++;
          lastErr = '';
        } catch (err) {
          const entry = sockets.get(target.id);
          if (entry) retire(entry, target.id);
          logOnce('page ' + target.id + ': ' + err.message);
        }
      }
      onStatus?.({ cdpState, pageCount: pages.length, attachedCount: okPages });
    } finally {
      busy = false;
      if (tickQueued && !stopped) {
        tickQueued = false;
        void tick();
      }
    }
  };

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    await Promise.all([...sockets].map(async ([id, entry]) => {
      try { await evaluate(entry, entry.context, `globalThis.__agyBeautifyRuntime?.owner===${owner}&&globalThis.__agyBeautifyRuntime.dispose()`); }
      finally { retire(entry, id); }
    }));
  };

  const pickRemoteEntries = async (preferredConvId = '') => {
    const active = [...sockets.values()].filter(e => e.context && !e.closed);
    if (active.length <= 1) return active;
    const pref = String(preferredConvId || '').trim();
    const scored = [];
    for (const entry of active) {
      let focused = false;
      try {
        focused = Boolean(await evaluate(entry, entry.context, `document.hasFocus()`, 1200));
      } catch {}
      const score = (pref && entry.convId === pref ? 1000 : 0)
        + (focused ? 100 : 0)
        + (entry.convId ? 10 : 0);
      scored.push({ entry, score, at: entry.lastActiveAt || 0 });
    }
    scored.sort((a, b) => (b.score - a.score) || (b.at - a.at));
    return scored.map(x => x.entry);
  };

  const getActiveTarget = () => {
    const active = [...sockets.values()].filter(e => e.context && !e.closed);
    if (!active.length) return { convId: '', pageTitle: '', pageCount: 0 };
    const sorted = [...active].sort((a, b) => ((b.convId ? 1 : 0) - (a.convId ? 1 : 0)) || ((b.lastActiveAt || 0) - (a.lastActiveAt || 0)));
    const top = sorted[0];
    return {
      convId: top.convId || '',
      activeModel: top.activeModel || '',
      pageTitle: String(top.pageTitle || '').replace(/\s*[-–—]\s*Antigravity\s*$/i, '').trim(),
      pageCount: active.length,
    };
  };

  const triggerCompact = async () => {
    for (const entry of await pickRemoteEntries()) {
      const ok = await evaluate(entry, entry.context, `globalThis.__agyBeautifyRuntime?.triggerCompact({ auto: false })`, 10000, { awaitPromise: true });
      if (ok !== undefined) return Boolean(ok);
    }
    return false;
  };

  const openWizard = async (step = 1) => {
    for (const entry of sockets.values()) {
      if (!entry.context) continue;
      const ok = await evaluate(entry, entry.context, `globalThis.__agyBeautifyRuntime?.openWizard(${Number(step) || 1})`);
      if (ok !== undefined) return Boolean(ok);
    }
    return false;
  };

  const probeLiveDom = async () => {
    for (const entry of sockets.values()) {
      if (!entry.context) continue;
      const res = await evaluate(entry, entry.context, `globalThis.__agyBeautifyRuntime?.probeLiveDom()`);
      if (res && typeof res === 'object') return res;
    }
    return null;
  };

  const cleanupOrphanedResidue = async (targets = ['all']) => {
    const arr = Array.isArray(targets) ? targets : [String(targets || 'all')];
    for (const entry of sockets.values()) {
      if (!entry.context) continue;
      const res = await evaluate(entry, entry.context, `globalThis.__agyBeautifyRuntime?.cleanupOrphanedResidue(${JSON.stringify(arr)})`);
      if (res && typeof res === 'object') return res;
    }
    return { ok: false, cleanedGlobals: [], cleanedNodes: [], probe: null };
  };

  const sendRemotePrompt = async (text, opts = { submit: true }) => {
    const ordered = await pickRemoteEntries(opts?.preferredConvId || '');
    for (const entry of ordered) {
      const res = await evaluate(
        entry,
        entry.context,
        `globalThis.__agyBeautifyRuntime?.remoteSendPrompt(${JSON.stringify(String(text || ''))},${JSON.stringify(opts || { submit: true })})`,
        12000,
        { awaitPromise: true },
      );
      if (res && typeof res === 'object' && ('ok' in res)) {
        if (res.convId) entry.convId = res.convId;
        entry.lastActiveAt = Date.now();
        return res;
      }
    }
    return { ok: false, error: '未连接到 Antigravity 调试页面' };
  };

  const switchRemoteConversation = async convId => {
    const ordered = await pickRemoteEntries(convId);
    for (const entry of ordered) {
      const res = await evaluate(
        entry,
        entry.context,
        `globalThis.__agyBeautifyRuntime?.remoteSwitchConversation(${JSON.stringify(String(convId || ''))})`,
        12000,
        { awaitPromise: true },
      );
      if (res && typeof res === 'object' && ('ok' in res)) {
        if (res.convId) entry.convId = res.convId;
        entry.lastActiveAt = Date.now();
        return res;
      }
    }
    return { ok: false, error: '未连接到 Antigravity 调试页面' };
  };

  const createRemoteConversation = async (initialPrompt = '') => {
    const ordered = await pickRemoteEntries();
    for (const entry of ordered) {
      const res = await evaluate(
        entry,
        entry.context,
        `globalThis.__agyBeautifyRuntime?.remoteNewConversation(${JSON.stringify(String(initialPrompt || ''))})`,
        15000,
        { awaitPromise: true },
      );
      if (res && typeof res === 'object' && ('ok' in res)) {
        if (res.convId) entry.convId = res.convId;
        entry.lastActiveAt = Date.now();
        return res;
      }
    }
    return { ok: false, error: '未连接到 Antigravity 调试页面' };
  };

  const triggerRemoteAction = async kind => {
    const ordered = await pickRemoteEntries();
    for (const entry of ordered) {
      const res = await evaluate(
        entry,
        entry.context,
        `globalThis.__agyBeautifyRuntime?.remoteTriggerAction(${JSON.stringify(String(kind || ''))})`,
        12000,
        { awaitPromise: true },
      );
      if (res && typeof res === 'object' && ('ok' in res)) return res;
    }
    return { ok: false, error: '未连接到 Antigravity 调试页面' };
  };

  const readRemoteSnapshot = async () => {
    const ordered = await pickRemoteEntries();
    for (const entry of ordered) {
      const res = await evaluate(entry, entry.context, `globalThis.__agyBeautifyRuntime?.readRemoteSnapshot()`, 8000);
      if (res && typeof res === 'object') {
        if (res.convId) entry.convId = res.convId;
        return res;
      }
    }
    return null;
  };

  const captureRemoteScreenshot = async ({ mode = 'viewport', maxTiles = 10 } = {}) => {
    const ordered = await pickRemoteEntries();
    for (const entry of ordered) {
      try {
        if (mode !== 'full') {
          const res = await command(entry, 'Page.captureScreenshot', { format: 'jpeg', quality: 76 });
          if (res?.data) return { ok: true, buffer: Buffer.from(res.data, 'base64'), mode: 'viewport', tiles: 1 };
          continue;
        }
        // Full-conversation stitched long screenshot: crop cleanly to the message column
        // (excluding floating Overview panel & bottom composer), scroll step by step, restore scrollTop in finally.
        const layout = await evaluate(entry, entry.context, `(() => {
          const conv = document.querySelector('[data-testid="conversation-view"]');
          let scroller = conv?.querySelector('[data-testid="autoscroll-viewport"]') || null;
          if (!scroller && conv) {
            let best = null;
            let bestH = 0;
            for (const el of [conv, ...conv.querySelectorAll('*')]) {
              const cs = getComputedStyle(el);
              if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20 && el.clientHeight > bestH) {
                best = el;
                bestH = el.clientHeight;
              }
            }
            scroller = best;
          }
          if (!scroller) return null;
          const r = scroller.getBoundingClientRect();
          if (r.width < 120 || r.height < 120) return null;
          // Measure centered message column so floating Overview panel & side rails never duplicate across tiles
          let minX = Infinity;
          let maxX = 0;
          for (const m of scroller.querySelectorAll('[data-testid="agent-response"], [data-testid="user-message"]')) {
            const mr = m.getBoundingClientRect();
            if (mr.width > 40) {
              minX = Math.min(minX, mr.left);
              maxX = Math.max(maxX, mr.right);
            }
          }
          const clipX = Number.isFinite(minX) && maxX > minX
            ? Math.max(Math.round(r.left), Math.round(minX) - 24)
            : Math.max(0, Math.round(r.left));
          const clipRight = Number.isFinite(minX) && maxX > minX
            ? Math.min(Math.round(r.right), Math.round(maxX) + 24)
            : Math.round(r.right);
          const composer = document.querySelector('[data-testid="agent-input-box"]');
          const compRect = composer ? composer.getBoundingClientRect() : null;
          const clipY = Math.max(0, Math.round(r.top));
          const clipBottom = (compRect && compRect.top > clipY + 140 && compRect.top < r.bottom)
            ? Math.round(compRect.top) - 10
            : Math.round(r.bottom);
          const clipW = Math.max(200, clipRight - clipX);
          const clipH = Math.max(160, clipBottom - clipY);
          const loadOlderBtn = scroller.querySelector('[data-testid="load-older-messages-button"]');
          const minTop = loadOlderBtn ? Math.min(120, Math.max(48, Math.round(loadOlderBtn.offsetTop + loadOlderBtn.offsetHeight + 12))) : 0;
          return {
            x: clipX,
            y: clipY,
            w: clipW,
            h: clipH,
            minTop,
            scrollHeight: Math.round(scroller.scrollHeight),
            clientHeight: Math.round(scroller.clientHeight),
            origScrollTop: Math.round(scroller.scrollTop),
          };
        })()`, 6000);

        if (!layout || layout.scrollHeight <= layout.clientHeight + 40) {
          const clip = layout ? { x: layout.x, y: layout.y, width: layout.w, height: layout.h, scale: 1 } : undefined;
          const res = await command(entry, 'Page.captureScreenshot', { format: 'jpeg', quality: 82, ...(clip ? { clip } : {}) });
          if (res?.data) return { ok: true, buffer: Buffer.from(res.data, 'base64'), mode: 'full', tiles: 1, totalHeight: layout?.h || 0, truncatedTop: false };
          continue;
        }

        const capTiles = Math.max(2, Math.min(12, Number(maxTiles) || 10));
        // Step by visible clip height minus 24px safety margin so every line is covered cleanly
        const stepH = Math.max(160, layout.h - 24);
        const maxCaptureHeight = stepH * capTiles;
        const maxScrollTop = Math.max(0, layout.scrollHeight - layout.clientHeight);
        const safeFloor = Math.min(maxScrollTop, Number(layout.minTop) || 0);
        const startTop = layout.scrollHeight > maxCaptureHeight
          ? Math.max(safeFloor, layout.scrollHeight - maxCaptureHeight)
          : safeFloor;
        const truncatedTop = startTop > safeFloor;
        const stops = [];
        for (let pos = startTop; pos < maxScrollTop; pos += stepH) {
          stops.push(Math.round(pos));
          if (stops.length >= capTiles - 1) break;
        }
        if (stops.length === 0 || stops[stops.length - 1] !== maxScrollTop) {
          stops.push(maxScrollTop);
        }

        const capturedTiles = [];
        try {
          // Disengage auto-scroll latch cleanly and temporarily hide floating scroll-to-bottom pill
          await evaluate(entry, entry.context, `(() => {
            const conv = document.querySelector('[data-testid="conversation-view"]');
            const sc = conv?.querySelector('[data-testid="autoscroll-viewport"]');
            if (!sc) return;
            sc.dataset.agyPrevScrollBeh = sc.style.scrollBehavior || '';
            sc.style.scrollBehavior = 'auto';
            try { sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true })); } catch {}
            for (const b of document.querySelectorAll('button[aria-label*="Scroll to Bottom" i], button[aria-label*="滚动到底部"]')) {
              b.dataset.agyPrevVis = b.style.visibility || '';
              b.style.visibility = 'hidden';
            }
          })()`, 4000);

          for (let i = 0; i < stops.length; i++) {
            const targetTop = stops[i];
            const actualTop = await evaluate(entry, entry.context, `(async () => {
              const conv = document.querySelector('[data-testid="conversation-view"]');
              const sc = conv?.querySelector('[data-testid="autoscroll-viewport"]') || [...(conv?.querySelectorAll('*') || [])].find(el => {
                const cs = getComputedStyle(el);
                return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20;
              });
              if (!sc) return -1;
              sc.scrollTo({ top: ${targetTop}, behavior: 'instant' });
              await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
              if (Math.abs(sc.scrollTop - ${targetTop}) > 40) {
                sc.scrollTo({ top: ${targetTop}, behavior: 'instant' });
                await new Promise(r => requestAnimationFrame(r));
              }
              return Math.round(sc.scrollTop);
            })()`, 5000, { awaitPromise: true });
            const resolvedTop = actualTop >= 0 ? actualTop : targetTop;
            if (capturedTiles.length && Math.abs(resolvedTop - capturedTiles[capturedTiles.length - 1].top) < 16) {
              continue;
            }
            const shotRes = await command(entry, 'Page.captureScreenshot', {
              format: 'jpeg',
              quality: 80,
              clip: { x: layout.x, y: layout.y, width: layout.w, height: layout.h, scale: 1 },
            });
            if (shotRes?.data) {
              capturedTiles.push({ top: resolvedTop, b64: shotRes.data });
            }
          }
        } finally {
          await evaluate(entry, entry.context, `(() => {
            const conv = document.querySelector('[data-testid="conversation-view"]');
            const sc = conv?.querySelector('[data-testid="autoscroll-viewport"]') || [...(conv?.querySelectorAll('*') || [])].find(el => {
              const cs = getComputedStyle(el);
              return (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20;
            });
            if (sc) {
              sc.scrollTo({ top: ${layout.origScrollTop}, behavior: 'instant' });
              sc.style.scrollBehavior = sc.dataset.agyPrevScrollBeh || '';
              delete sc.dataset.agyPrevScrollBeh;
            }
            for (const b of document.querySelectorAll('button[data-agy-prev-vis]')) {
              b.style.visibility = b.dataset.agyPrevVis || '';
              delete b.dataset.agyPrevVis;
            }
          })()`, 4000).catch(() => {});
        }

        if (!capturedTiles.length) continue;
        if (capturedTiles.length === 1) {
          return { ok: true, buffer: Buffer.from(capturedTiles[0].b64, 'base64'), mode: 'full', tiles: 1, totalHeight: layout.h, truncatedTop };
        }

        // Stitch vertically inside the page's offscreen canvas ordered by ascending scrollTop
        const stitched = await evaluate(entry, entry.context, `(async () => {
          const tiles = ${JSON.stringify(capturedTiles)}.sort((a, b) => a.top - b.top);
          const viewH = ${layout.h};
          const viewW = ${layout.w};
          const baseTop = tiles[0].top;
          const totalH = Math.max(viewH, (tiles[tiles.length - 1].top - baseTop) + viewH);
          const scale = viewW > 1100 ? (1100 / viewW) : 1;
          const outW = Math.max(1, Math.round(viewW * scale));
          const outH = Math.min(14000, Math.max(1, Math.round(totalH * scale)));
          const canvas = document.createElement('canvas');
          canvas.width = outW;
          canvas.height = outH;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#0f172a';
          ctx.fillRect(0, 0, outW, outH);
          for (const t of tiles) {
            const img = new Image();
            await new Promise((res, rej) => {
              img.onload = res;
              img.onerror = rej;
              img.src = 'data:image/jpeg;base64,' + t.b64;
            });
            const dy = Math.round((t.top - baseTop) * scale);
            const dh = Math.round(viewH * scale);
            ctx.drawImage(img, 0, dy, outW, dh);
          }
          const dataUrl = canvas.toDataURL('image/jpeg', 0.80);
          return { b64: dataUrl.split(',')[1] || '', width: outW, height: outH };
        })()`, 15000, { awaitPromise: true });

        if (stitched?.b64) {
          return {
            ok: true,
            buffer: Buffer.from(stitched.b64, 'base64'),
            mode: 'full',
            tiles: capturedTiles.length,
            totalHeight: stitched.height || 0,
            truncatedTop,
          };
        }
      } catch (err) {
        return { ok: false, error: err?.message || '截屏失败' };
      }
    }
    return { ok: false, error: '未连接到 Antigravity 调试页面' };
  };

  // Fast lightweight interval for thought card DOM updates; tick handles heavy telemetry sync
  const timer = setInterval(tick, INTERVAL_MS);
  void tick();
  return {
    stop, tick, triggerCompact, openWizard, probeLiveDom, cleanupOrphanedResidue,
    sendRemotePrompt, switchRemoteConversation, createRemoteConversation,
    triggerRemoteAction, readRemoteSnapshot, captureRemoteScreenshot, getActiveTarget,
    status: () => cdpState, lastError: () => lastErr, attachedPages: () => sockets.size,
  };
}
