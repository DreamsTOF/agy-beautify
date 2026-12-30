import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative } from "node:path";
import { resolveAntigravityExecutable } from "./proxy_bridge.mjs";
import { rawFs, withNoAsar } from "./raw_fs.mjs";
import { MODULES_CATALOG } from "./settings.mjs";
const TESTED_OFFICIAL_VERSION = "2.40.0";
const TESTED_ELECTRON_VERSION = "44.9.1";
function readPackageVersionFromAsar(asarPath) {
  if (!asarPath) return "";
  return withNoAsar(() => {
    if (!rawFs.existsSync(asarPath)) return "";
    let fd = -1;
    try {
      fd = rawFs.openSync(asarPath, "r");
      const hdr = Buffer.alloc(16);
      if (rawFs.readSync(fd, hdr, 0, 16, 0) < 16) return "";
      const headerSize = hdr.readUInt32LE(4);
      const jsonLen = hdr.readUInt32LE(12);
      if (headerSize < 8 || jsonLen < 2 || jsonLen > 16 * 1024 * 1024 || jsonLen > headerSize) return "";
      const metaBuf = Buffer.alloc(jsonLen);
      if (rawFs.readSync(fd, metaBuf, 0, jsonLen, 16) < jsonLen) return "";
      const meta = JSON.parse(metaBuf.toString("utf8"));
      const entry = meta?.files?.["package.json"];
      if (!entry || entry.unpacked || !entry.size || entry.size > 256 * 1024) return "";
      const offset = Number(entry.offset);
      if (!Number.isFinite(offset) || offset < 0) return "";
      const pkgBuf = Buffer.alloc(entry.size);
      if (rawFs.readSync(fd, pkgBuf, 0, entry.size, 8 + headerSize + offset) < entry.size) return "";
      const pkg = JSON.parse(pkgBuf.toString("utf8"));
      const ver = String(pkg?.version || "").trim();
      return /^\d+(\.\d+){1,3}/.test(ver) ? ver : "";
    } catch {
      return "";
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
function compareLooseVersion(a, b) {
  const pa = String(a || "").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || "").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
function stripCodeComments(text) {
  const src = String(text || "");
  return src.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (m, strLit) => strLit ? strLit : " "
  );
}
function resolveCandidateInstallDirs(antigravityInstallDir, antigravityExe) {
  const dirs = [];
  const pushDir = (d) => {
    if (d && !dirs.includes(d)) dirs.push(d);
  };
  if (antigravityInstallDir) pushDir(antigravityInstallDir);
  if (antigravityExe) {
    pushDir(dirname(antigravityExe));
    try {
      const real = realpathSync(antigravityExe);
      if (real && real !== antigravityExe) pushDir(dirname(real));
    } catch {
    }
    try {
      const st = statSync(antigravityExe);
      if (st.isFile() && st.size > 0 && st.size < 16384) {
        const txt = readFileSync(antigravityExe, "utf8");
        if (txt.startsWith("#!")) {
          const m = /((?:\/[a-zA-Z0-9._-]+)+\/antigravity(?:\/[a-zA-Z0-9._-]+)?)/i.exec(txt);
          if (m?.[1]) {
            const target = m[1];
            if (existsSync(target)) {
              const tSt = statSync(target);
              pushDir(tSt.isDirectory() ? target : dirname(target));
            }
          }
        }
      }
    } catch {
    }
  }
  if (dirs.some((d) => /^\/usr\/(?:local\/)?bin\/?$/.test(d.replace(/\\/g, "/")))) {
    for (const std of [
      "/usr/share/antigravity",
      "/opt/google/antigravity",
      "/opt/Antigravity",
      "/opt/antigravity",
      "/usr/lib/antigravity",
      "/usr/lib64/antigravity",
      join(homedir(), ".local", "share", "antigravity")
    ]) {
      pushDir(std);
    }
  }
  return dirs;
}
function detectOfficialAntigravityVersion({
  antigravityInstallDir = "",
  antigravityExe = "",
  lastSeenVersion = "",
  liveDomSignals = null
} = {}) {
  let exe = antigravityExe;
  if (!exe && !antigravityInstallDir) {
    try {
      exe = resolveAntigravityExecutable();
    } catch {
    }
  }
  const candidateDirs = resolveCandidateInstallDirs(antigravityInstallDir, exe);
  let installedVersion = "";
  let source = "";
  let fallbackElectronVer = "";
  for (const installDir of candidateDirs) {
    if (!installDir || !existsSync(installDir)) continue;
    const pkgCandidates = [
      join(installDir, "resources", "app", "package.json"),
      join(installDir, "Contents", "Resources", "app", "package.json"),
      join(dirname(installDir), "Resources", "app", "package.json")
    ];
    for (const pkgFile of pkgCandidates) {
      if (existsSync(pkgFile)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
          if (pkg?.version) {
            installedVersion = String(pkg.version).trim();
            source = "package.json";
            break;
          }
        } catch {
        }
      }
    }
    if (installedVersion) break;
    const asarCandidates = [
      join(installDir, "resources", "app.asar"),
      join(installDir, "Contents", "Resources", "app.asar"),
      join(dirname(installDir), "Resources", "app.asar")
    ];
    for (const asarFile of asarCandidates) {
      const asarVer = readPackageVersionFromAsar(asarFile);
      if (asarVer) {
        installedVersion = asarVer;
        source = "app.asar";
        break;
      }
    }
    if (installedVersion) break;
    const normDir = installDir.replace(/\\/g, "/");
    if (normDir.includes(".app")) {
      const plistCandidates = [
        join(installDir, "Contents", "Info.plist"),
        join(dirname(installDir), "Info.plist")
      ];
      for (const plist of plistCandidates) {
        if (existsSync(plist)) {
          try {
            const txt = readFileSync(plist, "utf8");
            const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/i.exec(txt);
            if (m?.[1]) {
              installedVersion = m[1].trim();
              source = "Info.plist";
              break;
            }
          } catch {
          }
        }
      }
      if (installedVersion) break;
    }
    if (!fallbackElectronVer) {
      const verFile = join(installDir, "version");
      if (existsSync(verFile)) {
        try {
          const raw = readFileSync(verFile, "utf8").trim().split(/\r?\n/)[0].trim();
          if (/^\d+(\.\d+){1,3}/.test(raw)) fallbackElectronVer = raw;
        } catch {
        }
      }
    }
  }
  if (!installedVersion && fallbackElectronVer) {
    installedVersion = fallbackElectronVer;
    source = "electron-version-file";
  }
  const domHealthRaw = liveDomSignals?.domHealth;
  const missingAnchors = Array.isArray(domHealthRaw?.missingAnchors) ? domHealthRaw.missingAnchors : [];
  const domChecked = Boolean(domHealthRaw && typeof domHealthRaw === "object");
  const domOk = !domChecked || missingAnchors.length === 0;
  const targetTestedVersion = source === "electron-version-file" ? TESTED_ELECTRON_VERSION : TESTED_OFFICIAL_VERSION;
  const rawPrev = String(lastSeenVersion || "").trim();
  const curMajor = Number.parseInt(installedVersion.split(".")[0], 10) || 0;
  const prevMajor = Number.parseInt(rawPrev.split(".")[0], 10) || 0;
  const isLegacyElectronPrev = Boolean(
    source !== "electron-version-file" && installedVersion && rawPrev && prevMajor >= 30 && curMajor > 0 && curMajor < 10
  );
  const prev = isLegacyElectronPrev ? "" : rawPrev;
  const changedSinceLastRun = Boolean(installedVersion && prev && installedVersion !== prev);
  const newerThanTested = Boolean(installedVersion && compareLooseVersion(installedVersion, targetTestedVersion) > 0);
  let status = "unknown";
  let label = "\u672A\u68C0\u6D4B\u5230\u5B98\u65B9\u5B89\u88C5\u7248\u672C";
  let detail = "\u672A\u80FD\u81EA\u52A8\u8BFB\u53D6 Antigravity \u5B89\u88C5\u76EE\u5F55\u7248\u672C\u53F7\uFF0C\u5982\u5B98\u65B9\u5927\u7248\u672C\u66F4\u65B0\u540E\u51FA\u73B0\u754C\u9762\u5F02\u5E38\uFF0C\u53EF\u4F7F\u7528\u4E0B\u65B9\u300C\u5B89\u5168\u6A21\u5F0F\u300D\u6216\u300C\u4E00\u952E\u5378\u8F7D\u300D\u5FEB\u901F\u6062\u590D\u3002";
  if (!domOk) {
    status = "dom-changed";
    label = `\u26A0 \u5B98\u65B9\u754C\u9762\u7ED3\u6784\u53D8\u5316${installedVersion ? ` (v${installedVersion})` : ""}`;
    detail = `\u5B9E\u65F6\u9875\u9762\u81EA\u68C0\u53D1\u73B0\u6838\u5FC3\u951A\u70B9\u7F3A\u5931\uFF08${missingAnchors.join(", ")}\uFF09\uFF0C\u53EF\u80FD\u56E0\u5B98\u65B9\u7248\u672C\u5347\u7EA7\u5BFC\u81F4\uFF0C\u5EFA\u8BAE\u5F00\u542F\u300C\u5B89\u5168\u6A21\u5F0F\u300D\u6216\u7B49\u5F85 AGY Beautify \u9002\u914D\u66F4\u65B0\u3002`;
  } else if (newerThanTested || changedSinceLastRun) {
    status = "updated";
    label = `\u26A1 \u68C0\u6D4B\u5230\u5B98\u65B9\u65B0\u7248 v${installedVersion}`;
    detail = changedSinceLastRun ? `Antigravity \u5B98\u65B9\u5BA2\u6237\u7AEF\u521A\u4ECE v${prev} \u5347\u7EA7\u81F3 v${installedVersion}\uFF08\u5F53\u524D\u63D2\u4EF6\u5DF2\u9A8C\u8BC1\u81F3 v${targetTestedVersion}\uFF09\u3002\u5982\u53D1\u73B0\u6837\u5F0F/\u6C49\u5316\u5F02\u5E38\uFF0C\u53EF\u4E00\u952E\u9759\u97F3\u6216\u5378\u8F7D\u3002` : `\u5F53\u524D Antigravity \u5B98\u65B9\u7248\u672C\u4E3A v${installedVersion}\uFF0C\u9AD8\u4E8E\u672C\u63D2\u4EF6\u6700\u540E\u9A8C\u8BC1\u7248\u672C v${targetTestedVersion}\u3002\u76EE\u524D\u9875\u9762\u6838\u5FC3\u951A\u70B9\u68C0\u6D4B\u6B63\u5E38\uFF0C\u5982\u9047\u5F02\u5E38\u53EF\u4E00\u952E\u8FDB\u5165\u5B89\u5168\u6A21\u5F0F\u6216\u5378\u8F7D\u3002`;
  } else if (installedVersion) {
    status = "verified";
    label = `\u2713 \u5B98\u65B9\u7248\u672C\u5DF2\u9002\u914D (v${installedVersion})`;
    detail = `\u5F53\u524D Antigravity \u5B98\u65B9\u5BA2\u6237\u7AEF v${installedVersion} \u4E0E\u672C\u63D2\u4EF6\u5B8C\u5168\u9002\u914D${domChecked ? "\uFF0C\u9875\u9762 DOM \u6838\u5FC3\u951A\u70B9\u81EA\u68C0\u5168\u90E8\u901A\u8FC7" : ""}\u3002`;
  }
  return {
    installedVersion,
    testedVersion: targetTestedVersion,
    previousVersion: prev,
    source,
    changedSinceLastRun,
    newerThanTested,
    domHealth: {
      checked: domChecked,
      ok: domOk,
      missingAnchors
    },
    status,
    label,
    detail
  };
}
const CODE_EXTS = /* @__PURE__ */ new Set([".mjs", ".js", ".cjs", ".ts", ".css", ".html", ".json"]);
const SKIP_DIRS = /* @__PURE__ */ new Set(["node_modules", ".git", ".venv", "venv", "__pycache__", "dist", "build", "assets", "docs", "tests", "test"]);
const MAX_FILES_PER_PLUGIN = 32;
const MAX_BYTES_PER_FILE = 96 * 1024;
const MODULE_BY_ID = new Map(MODULES_CATALOG.map((m) => [m.id, m]));
function safeReadText(filePath, maxBytes = MAX_BYTES_PER_FILE) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return "";
    const buf = readFileSync(filePath);
    return buf.subarray(0, Math.min(buf.length, maxBytes)).toString("utf8");
  } catch {
    return "";
  }
}
function safeReadJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}
function collectPluginFiles(pluginDir) {
  const results = [];
  const walk = (dir, depth) => {
    if (results.length >= MAX_FILES_PER_PLUGIN || depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= MAX_FILES_PER_PLUGIN) break;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        if (depth === 0 && ent.name === "skills") continue;
        walk(join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (!CODE_EXTS.has(ext)) continue;
        if (/\.test\.(mjs|js|ts)$/i.test(ent.name)) continue;
        const full = join(dir, ent.name);
        const rel = relative(pluginDir, full).replace(/\\/g, "/");
        if (depth === 0 && ent.name !== "plugin.json" && ent.name !== "hooks.json" && ext === ".json") continue;
        results.push({ full, rel, name: ent.name.toLowerCase(), ext });
      }
    }
  };
  walk(pluginDir, 0);
  return results;
}
function isPluginEnabledInConfig(configJson, dirName, manifestName) {
  const map = configJson?.plugins;
  if (!map || typeof map !== "object") return true;
  const entry = map[dirName] || (manifestName ? map[manifestName] : null);
  if (entry && entry.enabled === false) return false;
  return true;
}
function analyzeInstalledPlugin(pluginDir, dirName, configJson) {
  const manifest = safeReadJson(join(pluginDir, "plugin.json")) || {};
  const id = String(manifest.name || dirName).trim() || dirName;
  const displayName = String(manifest.displayName || manifest.name || dirName).trim();
  const version = String(manifest.version || "").trim();
  const description = String(manifest.description || "").trim();
  const enabled = isPluginEnabledInConfig(configJson, dirName, manifest.name);
  const sidecarsDir = join(pluginDir, "sidecars");
  const hasSidecar = existsSync(sidecarsDir);
  const files = collectPluginFiles(pluginDir);
  const fileNames = files.map((f) => f.rel.toLowerCase());
  const sidecarFiles = files.filter(
    (f) => f.ext !== ".html" && (f.rel.startsWith("sidecars/") || f.rel.startsWith("hooks/") || f.ext === ".mjs" || f.ext === ".js" || f.ext === ".css")
  );
  let usesCdp = false;
  let injectsPageDom = false;
  const codeChunks = [];
  for (const f of sidecarFiles) {
    if (f.name === "plugin.json" || f.name === "sidecar.json") continue;
    const text = safeReadText(f.full);
    if (!text) continue;
    const cleanText = stripCodeComments(text);
    codeChunks.push({ rel: f.rel, name: f.name, text, cleanText });
    if (/DevToolsActivePort|webSocketDebuggerUrl|Runtime\.evaluate|Runtime\.addBinding|Page\.getFrameTree|\/json\/list/.test(text)) {
      usesCdp = true;
    }
    if (/data-testid=["'](?:composer|conversation-view|model-selector|sidebar-split)["']|\.agy-shell\b|\.agy-inset-shell\b|setTitleBarOverlay|workbench\.desktop\.main|app\.asar/i.test(cleanText)) {
      injectsPageDom = true;
    }
  }
  const metaBlob = `${dirName} ${id} ${displayName} ${description}`.toLowerCase();
  const explicitUiPlugin = /(beautif|wallpaper|liquid.?glass|agy.?theme|agy.?capsule|agy.?reveal|antigravity.?hans|agy.?zh|antigravity.?proxy|no.?tun|effort.?bar|model.?picker|auto.?compact|office.?preview|汉化|美化|壁纸|右键定位|免\s*tun)/i.test(metaBlob);
  const uiCapable = usesCdp || injectsPageDom || explicitUiPlugin;
  const findEvidence = (re, max = 3) => {
    const hits = [];
    for (const c of codeChunks) {
      if (re.test(c.cleanText)) {
        hits.push(c.rel);
        if (hits.length >= max) break;
      }
    }
    return hits;
  };
  const detected = [];
  if (uiCapable) {
    const themeFileHits = usesCdp || injectsPageDom ? fileNames.filter((f) => /(motion_themes|theme|wallpaper|glass|beautif|skin)\.(mjs|js|css)$/.test(f)) : [];
    const themeCodeHits = findEvidence(/motion_themes|setTitleBarOverlay|wallpaperId|liquid.?glass|backdrop-filter[\s\S]{0,400}(\.agy-shell|--background|conversation-view)|(\.agy-shell|--background)[\s\S]{0,400}backdrop-filter/i);
    const themeMeta = /(beautif|wallpaper|liquid.?glass|motion.?theme|皮肤|主题美化|壁纸|液态玻璃|毛玻璃)/i.test(metaBlob);
    if (themeFileHits.length || themeCodeHits.length || themeMeta) {
      detected.push({
        moduleId: "appearance",
        severity: "high",
        reason: `\u8BE5\u63D2\u4EF6\u4F1A\u4FEE\u6539 Antigravity \u4E3B\u9898\u914D\u8272\u3001\u80CC\u666F/\u58C1\u7EB8\u6216\u73BB\u7483\u52A8\u6548\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300C\u6DB2\u6001\u73BB\u7483\u4E0E\u58C1\u7EB8\u7F8E\u5316\u300D\u4F1A\u4E89\u593A\u5168\u5C40 CSS \u53D8\u91CF\u4E0E\u6807\u9898\u680F\u6837\u5F0F`,
        evidence: [
          ...usesCdp ? ["CDP \u9875\u9762\u6CE8\u5165"] : [],
          ...themeFileHits.slice(0, 2),
          ...themeCodeHits.filter((x) => !themeFileHits.includes(x)).slice(0, 2),
          ...themeMeta && !themeFileHits.length && !themeCodeHits.length ? ["\u63D2\u4EF6\u6E05\u5355\u58F0\u660E\u4E3B\u9898/\u7F8E\u5316\u529F\u80FD"] : []
        ]
      });
    }
    const zhCodeHits = findEvidence(/(SHOW_TEXT|TreeWalker)[\s\S]{0,600}(['"](?:New Chat|Settings|Conversation)['"]\s*:|(?:nodeValue|textContent)\s*=[\s\S]{0,200}(?:汉化|新对话|设置))|antigravity[-_]?hans|zh[-_]?cn[-_]?dict|i18n[-_]?dict/i);
    const zhMeta = /(antigravity[-_ ]?hans|agy[-_ ]?(zh|i18n)|汉化|中文化|chinese.*(localiz|ui|translation))/i.test(metaBlob);
    if (zhCodeHits.length || zhMeta) {
      detected.push({
        moduleId: "chinese",
        severity: "high",
        reason: `\u8BE5\u63D2\u4EF6\u4E5F\u4F1A\u5BF9 Antigravity \u754C\u9762\u6587\u672C\u6267\u884C\u4E2D\u6587\u66FF\u6362\uFF0C\u540C\u65F6\u5F00\u542F\u53EF\u80FD\u5F15\u53D1\u6587\u672C\u8282\u70B9\u6B7B\u5FAA\u73AF\u6296\u52A8\u6216\u7FFB\u8BD1\u9519\u4E71`,
        evidence: [
          ...usesCdp ? ["CDP DOM \u6587\u672C\u6CE8\u5165"] : [],
          ...zhCodeHits.slice(0, 2),
          ...zhMeta ? ["\u63D2\u4EF6\u58F0\u660E\u754C\u9762\u6C49\u5316\u529F\u80FD"] : []
        ]
      });
    }
    const mpFileHits = fileNames.filter((f) => /(model[-_]?picker|effort[-_]?bar|effort[-_]?upstream|effort[-_]?slider)\.(mjs|js)$/.test(f));
    const mpCodeHits = findEvidence(/model[-_]?picker|effort[-_]?bar|effort[-_]?upstream|data-testid=["']model-selector["'][\s\S]{0,300}(pointerdown|click)/i);
    const mpMeta = /(model.?picker|effort.?bar|effort.?slider|推理滑条|星尘滑条)/i.test(metaBlob);
    if (mpFileHits.length || mpCodeHits.length || mpMeta) {
      detected.push({
        moduleId: "modelPicker",
        severity: "high",
        reason: `\u8BE5\u63D2\u4EF6\u540C\u6837\u63A5\u7BA1\u6A21\u578B\u9009\u62E9\u5668\u6216\u63A8\u7406\u6DF1\u5EA6\u6ED1\u6761\uFF0C\u540C\u65F6\u542F\u7528\u4F1A\u5BFC\u81F4\u70B9\u51FB\u6A21\u578B\u6309\u94AE\u65F6\u5F39\u7A97\u91CD\u53E0\u6216\u62E6\u622A\u5931\u6548`,
        evidence: [
          ...usesCdp ? ["CDP \u4E8B\u4EF6\u62E6\u622A"] : [],
          ...mpFileHits.slice(0, 2),
          ...mpCodeHits.filter((x) => !mpFileHits.includes(x)).slice(0, 2)
        ]
      });
    }
    const capFileHits = fileNames.filter((f) => /(deck[-_]?injector|agy[-_]?capsule|context[-_]?capsule|turn[-_]?ui)\.(mjs|js)$/.test(f));
    const capCodeHits = findEvidence(/agy[-_]?capsule|deck[-_]?injector|data-testid=["']composer["'][\s\S]{0,300}(capsule|contextPct|context[-_]?window)/i);
    const capMeta = /(agy[-_]?capsule|context.?capsule|底栏胶囊)/i.test(metaBlob);
    if (capFileHits.length || capCodeHits.length || capMeta) {
      detected.push({
        moduleId: "contextCapsule",
        severity: capMeta || capFileHits.length ? "high" : "medium",
        reason: `\u8BE5\u63D2\u4EF6\u4F1A\u5728\u8F93\u5165\u6846\u5E95\u680F\u6CE8\u5165\u4E0A\u4E0B\u6587/\u72B6\u6001\u80F6\u56CA\uFF0C\u4E0E\u672C\u63D2\u4EF6\u5E95\u680F\u5FEB\u6377\u80F6\u56CA\u4F4D\u7F6E\u91CD\u53E0`,
        evidence: [
          ...usesCdp ? ["CDP \u5E95\u680F\u6CE8\u5165"] : [],
          ...capFileHits.slice(0, 2),
          ...capCodeHits.filter((x) => !capFileHits.includes(x)).slice(0, 2)
        ]
      });
    }
    const dockCodeHits = findEvidence(/(sidebar[-_]?ui|sidebar[-_]?dock|quota[-_]?card)[\s\S]{0,400}(quota|resetTime|remainingFraction)/i);
    const dockFileHits = fileNames.filter((f) => /sidebar[-_]?ui\.(mjs|js)$/.test(f));
    if ((usesCdp || injectsPageDom) && (dockCodeHits.length || dockFileHits.length)) {
      detected.push({
        moduleId: "sidebarDock",
        severity: "medium",
        reason: `\u8BE5\u63D2\u4EF6\u5728\u5DE6\u4FA7\u8FB9\u680F\u533A\u57DF\u4E5F\u6E32\u67D3\u4E86\u914D\u989D\u6216\u72B6\u6001\u5361\u7247\uFF0C\u540C\u65F6\u542F\u7528\u53EF\u80FD\u9020\u6210\u5DE6\u4E0B\u89D2\u533A\u57DF\u62E5\u6324\u6216\u4FE1\u606F\u91CD\u590D`,
        evidence: [...dockFileHits.slice(0, 2), ...dockCodeHits.filter((x) => !dockFileHits.includes(x)).slice(0, 2)]
      });
    }
    const monFileHits = fileNames.filter((f) => /(usage[-_]?ui|usage[-_]?dashboard|token[-_]?meter)\.(mjs|js)$/.test(f));
    const monCodeHits = findEvidence(/usage[-_]?ui|token[-_]?meter|data-testid=["'](?:sidebar-split|settings-button)["'][\s\S]{0,400}监控台|监控台[\s\S]{0,250}(?:token|cost|usage|用量)/i);
    if ((usesCdp || injectsPageDom) && (monFileHits.length || monCodeHits.length)) {
      detected.push({
        moduleId: "sidebarMonitor",
        severity: "medium",
        reason: `\u8BE5\u63D2\u4EF6\u4E5F\u63D0\u4F9B\u4FA7\u8FB9\u680F\u7528\u91CF\u76D1\u63A7\u9762\u677F\uFF0C\u529F\u80FD\u91CD\u53E0\uFF1B\u5982\u53EA\u9700\u4FDD\u7559\u5176\u4E00\uFF0C\u53EF\u6309\u9700\u7981\u7528\u672C\u63D2\u4EF6\u76D1\u63A7\u53F0\u5165\u53E3`,
        evidence: [...monFileHits.slice(0, 2), ...monCodeHits.filter((x) => !monFileHits.includes(x)).slice(0, 2)]
      });
    }
    const cmpCodeHits = findEvidence(/(?:auto[-_]?compact[\s\S]{0,250}(?:\/compact|threshold|triggerCompact|dispatchEvent))|\/compact[\s\S]{0,250}(?:dispatchEvent|contenteditable|textarea|triggerCompact)/i);
    const cmpMeta = /(auto.?compact|自动压缩)/i.test(metaBlob);
    if (cmpCodeHits.length || cmpMeta) {
      detected.push({
        moduleId: "contextCompact",
        severity: "high",
        reason: `\u8BE5\u63D2\u4EF6\u540C\u6837\u5305\u542B\u81EA\u52A8 /compact \u538B\u7F29\u903B\u8F91\uFF0C\u540C\u65F6\u5F00\u542F\u53EF\u80FD\u5728\u8D85\u8FC7\u9608\u503C\u65F6\u8FDE\u7EED\u89E6\u53D1\u4E24\u6B21\u4E0A\u4E0B\u6587\u538B\u7F29`,
        evidence: [...cmpCodeHits.slice(0, 2), ...cmpMeta ? ["\u63D2\u4EF6\u58F0\u660E\u81EA\u52A8\u538B\u7F29\u529F\u80FD"] : []]
      });
    }
    const revFileHits = fileNames.filter((f) => /reveal[-_]?(bridge|file|injector)\.(mjs|js)$/.test(f));
    const revCodeHits = findEvidence(/addEventListener\(\s*['"]contextmenu['"][\s\S]{0,800}(reveal|explorer|open\s+-R|ShowItems|文件夹)|revealInFileManager|reveal_bridge/i);
    const revMeta = /(agy[-_]?reveal[-_]?file|reveal[-_ ]?file|文件右键定位)/i.test(metaBlob);
    if (revFileHits.length || revCodeHits.length || revMeta) {
      detected.push({
        moduleId: "revealFile",
        severity: "high",
        reason: `\u8BE5\u63D2\u4EF6\u5728\u6355\u83B7\u9636\u6BB5\u76D1\u542C\u4E86\u6587\u4EF6\u53F3\u952E\u83DC\u5355\uFF08\u6253\u5F00\u6240\u5728\u6587\u4EF6\u5939\uFF09\uFF0C\u540C\u65F6\u5F00\u542F\u4F1A\u5F39\u51FA\u53CC\u4EFD\u53F3\u952E\u83DC\u5355\u6216\u4E92\u76F8\u62E6\u622A`,
        evidence: [
          ...usesCdp ? ["CDP contextmenu \u6355\u83B7"] : [],
          ...revFileHits.slice(0, 2),
          ...revCodeHits.filter((x) => !revFileHits.includes(x)).slice(0, 2)
        ]
      });
    }
    const offFileHits = fileNames.filter((f) => /(office|docx|xlsx|pptx)[-_]?preview\.(mjs|js)$/.test(f));
    const offCodeHits = findEvidence(/office[-_]?preview|word\/document\.xml[\s\S]{0,300}side[-_]?panel/i);
    const offMeta = /(office.?preview|docx.?preview|excel.?preview)/i.test(metaBlob);
    if (offFileHits.length || offCodeHits.length || offMeta) {
      detected.push({
        moduleId: "officePreview",
        severity: "high",
        reason: `\u8BE5\u63D2\u4EF6\u4E5F\u4F1A\u63A5\u7BA1\u4FA7\u8FB9\u680F Office \u6587\u6863\u9884\u89C8\uFF0C\u540C\u65F6\u5F00\u542F\u4F1A\u5BFC\u81F4\u9884\u89C8\u5BB9\u5668\u91CD\u590D\u8986\u76D6`,
        evidence: [...offFileHits.slice(0, 2), ...offCodeHits.slice(0, 2)]
      });
    }
    const thCodeHits = findEvidence(/thought[-_]?stream|reasoning[-_]?overlay|worked-for-collapsible[\s\S]{0,300}appendChild/i);
    if ((usesCdp || injectsPageDom) && thCodeHits.length) {
      detected.push({
        moduleId: "liveThought",
        severity: "medium",
        reason: `\u8BE5\u63D2\u4EF6\u4E5F\u4F1A\u5728\u56DE\u590D\u6D41\u4E2D\u6CE8\u5165\u601D\u7EF4\u94FE\u6216\u6B65\u9AA4\u72B6\u6001\u5361\u7247\uFF0C\u53EF\u80FD\u51FA\u73B0\u91CD\u590D\u63D0\u793A\u6761`,
        evidence: thCodeHits.slice(0, 2)
      });
    }
  }
  const pxFileHits = fileNames.filter((f) => /(proxy[-_]?bridge|dll[-_]?proxy|no[-_]?tun)\.(mjs|js)$/i.test(f));
  const pxMeta = /(antigravity[-_ ]?proxy|no[-_ ]?tun|免\s*tun)/i.test(metaBlob);
  if (pxFileHits.length || pxMeta) {
    detected.push({
      moduleId: "noTunProxy",
      severity: "high",
      reason: `\u8BE5\u63D2\u4EF6\u540C\u6837\u7BA1\u7406 Antigravity \u4EE3\u7406\u542F\u52A8\u65B9\u5F0F\u6216\u73AF\u5883\u53D8\u91CF\uFF0C\u540C\u65F6\u542F\u7528\u53EF\u80FD\u5BFC\u81F4\u5FEB\u6377\u65B9\u5F0F\u4E0E\u4EE3\u7406\u914D\u7F6E\u4E92\u76F8\u8986\u76D6`,
      evidence: [...pxFileHits.slice(0, 2), ...pxMeta ? ["\u63D2\u4EF6\u58F0\u660E\u514D TUN / \u4EE3\u7406\u7BA1\u7406\u529F\u80FD"] : []]
    });
  }
  return {
    id,
    dirName,
    displayName,
    version,
    description: description.slice(0, 140),
    enabled,
    hasSidecar,
    usesCdp,
    uiCapable,
    detected
  };
}
function scanEnvironmentProxyDlls(antigravityInstallDir, { env = process.env, platform = process.platform } = {}) {
  const findings = [];
  let dir = antigravityInstallDir;
  if (!dir) {
    try {
      const exe = resolveAntigravityExecutable();
      if (exe) dir = dirname(exe);
    } catch {
    }
  }
  if (dir && existsSync(dir)) {
    for (const dll of ["version.dll", "winhttp.dll"]) {
      const p = join(dir, dll);
      if (existsSync(p)) {
        findings.push({
          sourceType: "environment",
          sourceId: `dll:${dll}`,
          sourceName: `\u5916\u90E8\u4EE3\u7406 DLL (${dll})`,
          sourceVersion: "",
          sourceEnabled: true,
          moduleId: "noTunProxy",
          severity: "high",
          reason: `\u5728 Antigravity \u5B89\u88C5\u76EE\u5F55\u68C0\u6D4B\u5230\u5916\u90E8\u4EE3\u7406\u52AB\u6301\u6587\u4EF6 ${dll}\uFF08\u5982 antigravity-proxy\uFF09\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300C\u514D TUN \u4EE3\u7406\u52A9\u624B\u300D\u53EF\u80FD\u4EA7\u751F\u4EE3\u7406\u94FE\u8DEF\u91CD\u590D\u6216\u7AEF\u53E3\u51B2\u7A81`,
          evidence: [`\u5B89\u88C5\u76EE\u5F55\u5B58\u5728 ${dll}`]
        });
      }
    }
    if (platform === "darwin") {
      for (const lib of ["libantigravity_proxy.dylib", "libproxy.dylib"]) {
        const cands = [join(dir, lib), join(dirname(dir), "Frameworks", lib)];
        if (cands.some((p) => existsSync(p))) {
          findings.push({
            sourceType: "environment",
            sourceId: `dylib:${lib}`,
            sourceName: `\u5916\u90E8\u4EE3\u7406\u52A8\u6001\u5E93 (${lib})`,
            sourceVersion: "",
            sourceEnabled: true,
            moduleId: "noTunProxy",
            severity: "high",
            reason: `\u5728 macOS Antigravity.app \u5185\u90E8\u68C0\u6D4B\u5230\u5916\u90E8\u4EE3\u7406\u6CE8\u5165\u52A8\u6001\u5E93 ${lib}\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300C\u514D TUN \u4EE3\u7406\u52A9\u624B\u300D\u53EF\u80FD\u53D1\u751F\u94FE\u8DEF\u51B2\u7A81`,
            evidence: [`App \u5305\u5185\u5B58\u5728 ${lib}`]
          });
        }
      }
    }
  }
  const dyld = String(env?.DYLD_INSERT_LIBRARIES || "").trim();
  if (dyld && /(proxy|proxychains|antigravity[-_]?proxy|clash|v2ray|tun)/i.test(dyld)) {
    findings.push({
      sourceType: "environment",
      sourceId: "env:dyld-proxy",
      sourceName: "\u5916\u90E8 macOS DYLD \u4EE3\u7406\u6CE8\u5165",
      sourceVersion: "",
      sourceEnabled: true,
      moduleId: "noTunProxy",
      severity: "high",
      reason: "\u68C0\u6D4B\u5230\u8FDB\u7A0B\u542F\u7528\u4E86 DYLD_INSERT_LIBRARIES \u4EE3\u7406\u6CE8\u5165\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300C\u514D TUN \u4EE3\u7406\u52A9\u624B\u300D\u53EF\u80FD\u4EA7\u751F\u53CC\u91CD\u4EE3\u7406\u51B2\u7A81",
      evidence: [`DYLD_INSERT_LIBRARIES=${basename(dyld.split(":")[0])}`]
    });
  }
  const ldPreload = String(env?.LD_PRELOAD || "").trim();
  if (ldPreload && /(proxychains|proxy|tsocks|antigravity[-_]?proxy)/i.test(ldPreload)) {
    findings.push({
      sourceType: "environment",
      sourceId: "env:ld-preload-proxy",
      sourceName: "\u5916\u90E8 Linux LD_PRELOAD \u4EE3\u7406\u6CE8\u5165",
      sourceVersion: "",
      sourceEnabled: true,
      moduleId: "noTunProxy",
      severity: "high",
      reason: "\u68C0\u6D4B\u5230\u8FDB\u7A0B\u542F\u7528\u4E86 LD_PRELOAD \u4EE3\u7406\u52AB\u6301\u5E93\uFF08\u5982 proxychains\uFF09\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300C\u514D TUN \u4EE3\u7406\u52A9\u624B\u300D\u53EF\u80FD\u4EA7\u751F\u53CC\u91CD\u4EE3\u7406\u51B2\u7A81",
      evidence: [`LD_PRELOAD=${basename(ldPreload.split(/[:\s]/)[0])}`]
    });
  }
  return findings;
}
function normalizeLiveDomSignals(liveDomSignals) {
  const out = [];
  if (!liveDomSignals || typeof liveDomSignals !== "object") return out;
  const foreignStyles = Array.isArray(liveDomSignals.foreignThemeStyles) ? liveDomSignals.foreignThemeStyles : [];
  if (foreignStyles.length > 0) {
    out.push({
      sourceType: "live-dom",
      sourceId: "dom:foreign-theme-style",
      sourceName: "\u9875\u9762\u5916\u90E8\u4E3B\u9898/\u7F8E\u5316\u6837\u5F0F\u6CE8\u5165",
      sourceVersion: "",
      sourceEnabled: true,
      moduleId: "appearance",
      cleanupTarget: "theme",
      severity: "high",
      reason: `\u5B9E\u65F6\u9875\u9762\u63A2\u9488\u68C0\u6D4B\u5230\u5176\u4ED6\u63D2\u4EF6\u6216\u81EA\u5B9A\u4E49\u6837\u5F0F\u6CE8\u5165\u4E86\u5168\u5C40\u4E3B\u9898/\u58C1\u7EB8/\u6BDB\u73BB\u7483 CSS\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300C\u5916\u89C2\u7F8E\u5316\u300D\u6A21\u5757\u53EF\u80FD\u4E92\u76F8\u8986\u76D6\u5BFC\u81F4\u6837\u5F0F\u5F02\u5E38`,
      evidence: foreignStyles.slice(0, 3).map((s) => `\u5916\u90E8\u6837\u5F0F: ${String(s).slice(0, 48)}`)
    });
  }
  const foreignGlobals = Array.isArray(liveDomSignals.foreignGlobals) ? liveDomSignals.foreignGlobals : [];
  const foreignNodes = Array.isArray(liveDomSignals.foreignWidgets) ? liveDomSignals.foreignWidgets : [];
  const combinedDom = [...foreignGlobals, ...foreignNodes].map((x) => String(x || ""));
  const revealRe = /^(?:#)?(?:__)?(?:agy|antigravity)[-_]?reveal/i;
  const revealDom = combinedDom.filter((x) => revealRe.test(x));
  if (revealDom.length > 0) {
    out.push({
      sourceType: "live-dom",
      sourceId: "dom:foreign-reveal",
      sourceName: "\u9875\u9762\u5916\u90E8\u6587\u4EF6\u53F3\u952E\u5B9A\u4F4D\u8FD0\u884C\u65F6",
      sourceVersion: "",
      sourceEnabled: true,
      moduleId: "revealFile",
      cleanupTarget: "reveal",
      severity: "high",
      reason: `\u5B9E\u65F6\u9875\u9762\u68C0\u6D4B\u5230\u5DF2\u6302\u8F7D\u5176\u4ED6\u53F3\u952E\u5B9A\u4F4D\u63D2\u4EF6\u8FD0\u884C\u65F6\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300C\u6587\u4EF6\u53F3\u952E\u5B9A\u4F4D\u300D\u540C\u65F6\u5F00\u542F\u4F1A\u89E6\u53D1\u91CD\u590D\u53F3\u952E\u83DC\u5355`,
      evidence: revealDom.slice(0, 3)
    });
  }
  const capsuleRe = /^(?:#)?(?:__)?(?:agy|antigravity)[-_]?(?:context[-_]?)?capsule/i;
  const capsuleDom = combinedDom.filter((x) => capsuleRe.test(x));
  if (capsuleDom.length > 0) {
    out.push({
      sourceType: "live-dom",
      sourceId: "dom:foreign-capsule",
      sourceName: "\u9875\u9762\u5916\u90E8\u5E95\u680F\u80F6\u56CA\u7EC4\u4EF6",
      sourceVersion: "",
      sourceEnabled: true,
      moduleId: "contextCapsule",
      cleanupTarget: "capsule",
      severity: "high",
      reason: `\u5B9E\u65F6\u9875\u9762\u68C0\u6D4B\u5230\u5176\u4ED6\u63D2\u4EF6\u5DF2\u6CE8\u5165\u5E95\u680F\u80F6\u56CA\u7EC4\u4EF6\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300C\u5E95\u680F\u5FEB\u6377\u80F6\u56CA\u300D\u53EF\u80FD\u4F4D\u7F6E\u51B2\u7A81`,
      evidence: capsuleDom.slice(0, 3)
    });
  }
  const effortRe = /^(?:#)?(?:__)?(?:agy|antigravity)[-_]?(?:effort|model[-_]?picker|picker)/i;
  const effortDom = combinedDom.filter((x) => effortRe.test(x));
  if (effortDom.length > 0) {
    out.push({
      sourceType: "live-dom",
      sourceId: "dom:foreign-model-picker",
      sourceName: "\u9875\u9762\u5916\u90E8\u6A21\u578B/\u63A8\u7406\u6ED1\u6761\u7EC4\u4EF6",
      sourceVersion: "",
      sourceEnabled: true,
      moduleId: "modelPicker",
      cleanupTarget: "effort",
      severity: "high",
      reason: `\u5B9E\u65F6\u9875\u9762\u68C0\u6D4B\u5230\u5176\u4ED6\u6A21\u578B/\u63A8\u7406\u6ED1\u6761\u6CE8\u5165\u8282\u70B9\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300CGemini \u661F\u5C18\u6A21\u578B\u6ED1\u6761\u300D\u4F1A\u4EA7\u751F\u4EA4\u4E92\u51B2\u7A81`,
      evidence: effortDom.slice(0, 3)
    });
  }
  const hansRe = /^(?:#)?(?:__)?(?:agy|antigravity)[-_]?(?:hans|i18n|zh[-_]?cn)/i;
  const hansDom = combinedDom.filter((x) => hansRe.test(x));
  if (hansDom.length > 0) {
    out.push({
      sourceType: "live-dom",
      sourceId: "dom:foreign-i18n",
      sourceName: "\u9875\u9762\u5916\u90E8\u6C49\u5316\u6CE8\u5165\u5668",
      sourceVersion: "",
      sourceEnabled: true,
      moduleId: "chinese",
      cleanupTarget: "i18n",
      severity: "high",
      reason: `\u5B9E\u65F6\u9875\u9762\u68C0\u6D4B\u5230\u5176\u4ED6\u754C\u9762\u6C49\u5316\u8FD0\u884C\u65F6\uFF0C\u4E0E\u672C\u63D2\u4EF6\u300C\u5168\u754C\u9762\u81EA\u52A8\u6C49\u5316\u300D\u540C\u65F6\u542F\u7528\u53EF\u80FD\u53CD\u590D\u8986\u5199\u6587\u672C\u8282\u70B9`,
      evidence: hansDom.slice(0, 3)
    });
  }
  return out;
}
function scanPluginConflicts({
  pluginsDir = join(homedir(), ".gemini", "config", "plugins"),
  configPath = join(homedir(), ".gemini", "config", "config.json"),
  selfPluginId = "agy-beautify",
  settings = {},
  liveDomSignals = null,
  antigravityInstallDir = "",
  skipEnvDllScan = false,
  env = process.env,
  platform = process.platform
} = {}) {
  const configJson = existsSync(configPath) ? safeReadJson(configPath) : null;
  const plugins = [];
  const rawConflicts = [];
  if (existsSync(pluginsDir)) {
    let entries = [];
    try {
      entries = readdirSync(pluginsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name === selfPluginId || ent.name.startsWith(".")) continue;
      const pDir = join(pluginsDir, ent.name);
      const info = analyzeInstalledPlugin(pDir, ent.name, configJson);
      if (info.id === selfPluginId) continue;
      const capIds = [...new Set(info.detected.map((d) => d.moduleId))];
      let activeForPlugin = 0;
      for (const hit of info.detected) {
        const mod = MODULE_BY_ID.get(hit.moduleId);
        if (!mod) continue;
        const moduleEnabled = settings[mod.settingKey] !== false;
        const active = info.enabled && moduleEnabled;
        if (active) activeForPlugin++;
        rawConflicts.push({
          id: `${mod.id}::plugin:${info.id}`,
          moduleId: mod.id,
          moduleName: mod.name,
          moduleShortName: mod.shortName,
          moduleIcon: mod.icon,
          settingKey: mod.settingKey,
          moduleEnabled,
          sourceType: "plugin",
          sourceId: info.id,
          sourceName: info.displayName,
          sourceVersion: info.version,
          sourceEnabled: info.enabled,
          severity: hit.severity,
          active,
          avoided: info.enabled && !moduleEnabled,
          reason: hit.reason,
          evidence: hit.evidence.length ? hit.evidence : ["\u529F\u80FD\u7279\u5F81\u5339\u914D"],
          recommendation: info.enabled ? `\u5EFA\u8BAE\u7981\u7528\u672C\u63D2\u4EF6\u300C${mod.shortName}\u300D\u6A21\u5757\uFF0C\u6216\u5728 Antigravity \u63D2\u4EF6\u7BA1\u7406\u4E2D\u505C\u7528\u300C${info.displayName}\u300D` : `\u300C${info.displayName}\u300D\u5F53\u524D\u5DF2\u505C\u7528\uFF0C\u6682\u65E0\u51B2\u7A81\uFF1B\u82E5\u65E5\u540E\u91CD\u65B0\u542F\u7528\u8BE5\u63D2\u4EF6\uFF0C\u5EFA\u8BAE\u5173\u95ED\u672C\u63D2\u4EF6\u300C${mod.shortName}\u300D\u6A21\u5757`
        });
      }
      plugins.push({
        id: info.id,
        dirName: info.dirName,
        displayName: info.displayName,
        version: info.version,
        description: info.description,
        enabled: info.enabled,
        hasSidecar: info.hasSidecar,
        usesCdp: info.usesCdp,
        uiCapable: info.uiCapable,
        detectedCapabilities: capIds,
        conflictCount: info.detected.length,
        activeConflictCount: activeForPlugin
      });
    }
  }
  if (!skipEnvDllScan) {
    for (const envHit of scanEnvironmentProxyDlls(antigravityInstallDir, { env, platform })) {
      const mod = MODULE_BY_ID.get(envHit.moduleId);
      if (!mod) continue;
      const moduleEnabled = settings[mod.settingKey] !== false;
      rawConflicts.push({
        id: `${mod.id}::${envHit.sourceId}`,
        moduleId: mod.id,
        moduleName: mod.name,
        moduleShortName: mod.shortName,
        moduleIcon: mod.icon,
        settingKey: mod.settingKey,
        moduleEnabled,
        sourceType: envHit.sourceType,
        sourceId: envHit.sourceId,
        sourceName: envHit.sourceName,
        sourceVersion: "",
        sourceEnabled: true,
        severity: envHit.severity,
        active: moduleEnabled,
        avoided: !moduleEnabled,
        reason: envHit.reason,
        evidence: envHit.evidence,
        recommendation: `\u68C0\u6D4B\u5230\u5DF2\u6709\u5E95\u5C42 DLL \u4EE3\u7406\uFF0C\u5EFA\u8BAE\u7981\u7528\u672C\u63D2\u4EF6\u300C${mod.shortName}\u300D\u6A21\u5757\uFF0C\u6216\u5378\u8F7D\u8BE5\u4EE3\u7406 DLL \u540E\u518D\u4F7F\u7528\u672C\u63D2\u4EF6\u514D TUN`
      });
    }
  }
  const activePluginModules = new Set(
    rawConflicts.filter((c) => c.sourceType === "plugin" && c.sourceEnabled).map((c) => c.moduleId)
  );
  const disabledPluginModules = new Set(
    rawConflicts.filter((c) => c.sourceType === "plugin" && !c.sourceEnabled).map((c) => c.moduleId)
  );
  for (const domHit of normalizeLiveDomSignals(liveDomSignals)) {
    if (activePluginModules.has(domHit.moduleId)) continue;
    const mod = MODULE_BY_ID.get(domHit.moduleId);
    if (!mod) continue;
    const moduleEnabled = settings[mod.settingKey] !== false;
    const hasPluginRuntimeSig = domHit.cleanupTarget !== "theme" || (domHit.evidence || []).some((e) => /(agy-|antigravity-|capsule)/i.test(String(e)));
    const isOrphanResidue = disabledPluginModules.has(domHit.moduleId) || hasPluginRuntimeSig;
    rawConflicts.push({
      id: `${mod.id}::${domHit.sourceId}`,
      moduleId: mod.id,
      moduleName: mod.name,
      moduleShortName: mod.shortName,
      moduleIcon: mod.icon,
      settingKey: mod.settingKey,
      moduleEnabled,
      sourceType: "live-dom",
      sourceId: domHit.sourceId,
      sourceName: isOrphanResidue ? `${domHit.sourceName}\uFF08\u5DF2\u79FB\u9664/\u505C\u7528\u6B8B\u7559\uFF09` : domHit.sourceName,
      sourceVersion: "",
      sourceEnabled: true,
      severity: domHit.severity,
      active: moduleEnabled,
      avoided: !moduleEnabled,
      isOrphanResidue,
      canCleanupResidue: Boolean(domHit.cleanupTarget),
      cleanupTarget: domHit.cleanupTarget || "",
      reason: isOrphanResidue ? `\u539F\u51B2\u7A81\u63D2\u4EF6\u5DF2\u5378\u8F7D\u6216\u505C\u7528\uFF0C\u4F46\u5F53\u524D Antigravity \u7A97\u53E3\u5C1A\u672A\u91CD\u8F7D\uFF0C\u5176\u9875\u9762\u8FD0\u884C\u65F6\u4E0E DOM \u8282\u70B9\u4ECD\u6B8B\u7559\u5728\u5185\u5B58\u4E2D\uFF1B\u70B9\u51FB\u300C\u4E00\u952E\u6E05\u7406\u6B8B\u7559\u300D\u53EF\u7ACB\u5373\u91CA\u653E\uFF08\u6216\u6309 Ctrl+R / \u2318R \u91CD\u8F7D\u7A97\u53E3\uFF09\uFF0C\u65E0\u9700\u7981\u7528\u300C${mod.shortName}\u300D\u3002` : domHit.reason,
      evidence: domHit.evidence,
      recommendation: isOrphanResidue ? `\u70B9\u51FB\u300C\u4E00\u952E\u6E05\u7406\u6B8B\u7559\u300D\u7ACB\u5373\u91CA\u653E\u65E7\u63D2\u4EF6\u6B8B\u7559\uFF0C\u6216\u91CD\u8F7D Antigravity \u7A97\u53E3` : `\u5EFA\u8BAE\u5173\u95ED\u672C\u63D2\u4EF6\u300C${mod.shortName}\u300D\u6A21\u5757\u4EE5\u907F\u514D\u9875\u9762\u5B9E\u65F6\u6837\u5F0F\u6216\u811A\u672C\u51B2\u7A81`
    });
  }
  const sevRank = { high: 0, medium: 1, low: 2 };
  rawConflicts.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.sourceEnabled !== b.sourceEnabled) return a.sourceEnabled ? -1 : 1;
    if (sevRank[a.severity] !== sevRank[b.severity]) return sevRank[a.severity] - sevRank[b.severity];
    return a.moduleId.localeCompare(b.moduleId);
  });
  const byModule = {};
  for (const mod of MODULES_CATALOG) byModule[mod.id] = [];
  for (const c of rawConflicts) {
    if (!byModule[c.moduleId]) byModule[c.moduleId] = [];
    byModule[c.moduleId].push(c);
  }
  const activeConflicts = rawConflicts.filter((c) => c.active);
  const activeHighConflicts = activeConflicts.filter((c) => c.severity === "high");
  const avoidedCount = rawConflicts.filter((c) => c.avoided).length;
  const inactiveConflicts = rawConflicts.length - activeConflicts.length;
  const recommendedDisablePatch = {};
  for (const c of activeConflicts) {
    if (c.severity === "high" || c.severity === "medium") {
      recommendedDisablePatch[c.settingKey] = false;
    }
  }
  const status = activeHighConflicts.length > 0 ? "conflict" : activeConflicts.length > 0 ? "warn" : avoidedCount > 0 ? "avoided" : "clean";
  plugins.sort((a, b) => {
    if (a.activeConflictCount !== b.activeConflictCount) return b.activeConflictCount - a.activeConflictCount;
    if (a.conflictCount !== b.conflictCount) return b.conflictCount - a.conflictCount;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });
  const officialStatus = detectOfficialAntigravityVersion({
    antigravityInstallDir,
    lastSeenVersion: settings?.lastSeenOfficialVersion || "",
    liveDomSignals
  });
  return {
    scannedAt: Date.now(),
    officialStatus,
    summary: {
      scannedPlugins: plugins.length,
      enabledPlugins: plugins.filter((p) => p.enabled).length,
      uiInjectingPlugins: plugins.filter((p) => p.uiCapable).length,
      totalConflicts: rawConflicts.length,
      activeConflicts: activeConflicts.length,
      activeHighConflicts: activeHighConflicts.length,
      inactiveConflicts,
      avoidedCount,
      status,
      hasLiveDomProbe: Boolean(liveDomSignals)
    },
    conflicts: rawConflicts,
    byModule,
    plugins,
    recommendedDisablePatch
  };
}
export {
  TESTED_OFFICIAL_VERSION,
  detectOfficialAntigravityVersion,
  readPackageVersionFromAsar,
  scanPluginConflicts
};
