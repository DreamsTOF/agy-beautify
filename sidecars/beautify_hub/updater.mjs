import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { inflateRawSync } from "node:zlib";
import { readOsSystemProxy } from "./proxy_bridge.mjs";
const execFileAsync = promisify(execFile);
async function buildCurlProxyArgs() {
  try {
    const osProxy = await readOsSystemProxy();
    if (osProxy?.enabled && osProxy?.url) {
      return ["--proxy", osProxy.url];
    }
  } catch {
  }
  return [];
}
const DEFAULT_REPO_OWNER = "hongyanmo";
const DEFAULT_REPO_NAME = "agy-beautify";
const MAX_ZIP_BYTES = 25 * 1024 * 1024;
const PAYLOAD_ITEMS = ["plugin.json", "hooks.json", "hooks", "mcp_config.json", "mcp", "README.md", "README_EN.md", "LICENSE", "assets", "skills", "sidecars", "package.json", "package-lock.json", "scripts", "src"];
function normalizeVersion(raw) {
  return String(raw || "").trim().replace(/^v/i, "").replace(/\s+/g, "");
}
function compareSemver(a, b) {
  const parse = (v) => {
    const clean = normalizeVersion(v);
    const [core, pre = ""] = clean.split("-", 2);
    const parts = core.split(".").map((x) => {
      const n = Number.parseInt(x, 10);
      return Number.isFinite(n) ? n : 0;
    });
    while (parts.length < 3) parts.push(0);
    return { parts: parts.slice(0, 3), pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.parts[i] !== pb.parts[i]) return pa.parts[i] > pb.parts[i] ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}
function readInstalledVersion(pluginDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8"));
    return normalizeVersion(manifest?.version || "0.0.0");
  } catch {
    return "0.0.0";
  }
}
function pickReleaseZipAsset(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const preferred = assets.find((a) => /agy-beautify.*\.zip$/i.test(String(a?.name || "")) && a?.browser_download_url) || assets.find((a) => /\.zip$/i.test(String(a?.name || "")) && a?.browser_download_url);
  if (preferred) {
    const digest = typeof preferred.digest === "string" && preferred.digest.startsWith("sha256:") ? preferred.digest.slice("sha256:".length).trim().toLowerCase() : "";
    return {
      name: String(preferred.name),
      url: String(preferred.browser_download_url),
      size: Number(preferred.size) || 0,
      sha256: /^[0-9a-f]{64}$/.test(digest) ? digest : ""
    };
  }
  if (release?.zipball_url) {
    return {
      name: `agy-beautify-${release.tag_name || "latest"}.zip`,
      url: String(release.zipball_url),
      size: 0,
      sha256: ""
    };
  }
  return null;
}
async function fetchJsonWithProxyFallback(url, timeoutMs = 1e4) {
  const headers = {
    "User-Agent": "agy-beautify-updater",
    Accept: "application/vnd.github+json"
  };
  try {
    const res = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return await res.json();
    if (res.status === 404) throw new Error("HTTP_404");
    if (res.status === 403 || res.status === 429) throw new Error("HTTP_RATE_LIMIT");
    throw new Error(`HTTP_${res.status}`);
  } catch (fetchErr) {
    if (String(fetchErr?.message || "").startsWith("HTTP_")) throw fetchErr;
    if (process.platform === "win32") {
      const { stdout: stdout2 } = await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          '$ProgressPreference="SilentlyContinue"; $r = Invoke-WebRequest -UseBasicParsing -Uri $env:AGY_URL -Headers @{"User-Agent"="agy-beautify-updater";"Accept"="application/vnd.github+json"} -TimeoutSec 12; Write-Output $r.Content'
        ],
        {
          env: { ...process.env, AGY_URL: url },
          maxBuffer: 4 * 1024 * 1024,
          timeout: timeoutMs + 4e3,
          windowsHide: true
        }
      );
      return JSON.parse(stdout2);
    }
    const proxyArgs = await buildCurlProxyArgs();
    const { stdout } = await execFileAsync(
      "curl",
      ["-fsSL", "--max-time", "12", ...proxyArgs, "-H", "User-Agent: agy-beautify-updater", "-H", "Accept: application/vnd.github+json", url],
      { maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs + 4e3 }
    );
    return JSON.parse(stdout);
  }
}
async function resolveLatestViaRedirect(owner, repo, timeoutMs = 1e4) {
  const latestWebUrl = `https://github.com/${owner}/${repo}/releases/latest`;
  let finalUrl = "";
  try {
    const res = await fetch(latestWebUrl, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": "agy-beautify-updater" },
      signal: AbortSignal.timeout(timeoutMs)
    });
    finalUrl = res.url || "";
    await res.body?.cancel();
  } catch {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          '$ProgressPreference="SilentlyContinue"; $r = Invoke-WebRequest -UseBasicParsing -MaximumRedirection 5 -Uri $env:AGY_URL -TimeoutSec 12; Write-Output $r.BaseResponse.ResponseUri.AbsoluteUri'
        ],
        { env: { ...process.env, AGY_URL: latestWebUrl }, timeout: timeoutMs + 4e3, windowsHide: true }
      );
      finalUrl = stdout.trim();
    } else {
      const proxyArgs = await buildCurlProxyArgs();
      const { stdout } = await execFileAsync(
        "curl",
        ["-fsSL", "-o", "/dev/null", "-w", "%{url_effective}", "--max-time", "12", ...proxyArgs, "-H", "User-Agent: agy-beautify-updater", latestWebUrl],
        { timeout: timeoutMs + 4e3 }
      );
      finalUrl = stdout.trim();
    }
  }
  const m = /\/releases\/tag\/([^/?#]+)/i.exec(finalUrl);
  if (!m) throw new Error("\u65E0\u6CD5\u89E3\u6790 GitHub \u6700\u65B0\u7248\u672C\u6807\u7B7E");
  const tag = decodeURIComponent(m[1]);
  return {
    tag_name: tag,
    name: `AGY Beautify ${tag}`,
    html_url: `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tag)}`,
    published_at: "",
    body: "",
    assets: [
      {
        name: `agy-beautify-${tag}.zip`,
        browser_download_url: `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/agy-beautify-${encodeURIComponent(tag)}.zip`,
        size: 0
      }
    ]
  };
}
async function downloadFileWithProxyFallback(url, destPath, timeoutMs = 45e3) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "agy-beautify-updater" },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) throw new Error(`\u4E0B\u8F7D\u5931\u8D25 (HTTP ${res.status})`);
    const ab = await res.arrayBuffer();
    if (ab.byteLength === 0 || ab.byteLength > MAX_ZIP_BYTES) {
      throw new Error("\u66F4\u65B0\u5305\u4F53\u79EF\u5F02\u5E38");
    }
    writeFileSync(destPath, Buffer.from(ab));
    return destPath;
  } catch (fetchErr) {
    if (String(fetchErr?.message || "").startsWith("\u4E0B\u8F7D\u5931\u8D25") || String(fetchErr?.message || "").includes("\u4F53\u79EF\u5F02\u5E38")) {
      throw fetchErr;
    }
    if (process.platform === "win32") {
      await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          '$ProgressPreference="SilentlyContinue"; Invoke-WebRequest -UseBasicParsing -Uri $env:AGY_URL -Headers @{"User-Agent"="agy-beautify-updater"} -OutFile $env:AGY_OUT -TimeoutSec 45'
        ],
        {
          env: { ...process.env, AGY_URL: url, AGY_OUT: destPath },
          timeout: timeoutMs + 5e3,
          windowsHide: true
        }
      );
      return destPath;
    }
    const proxyArgs = await buildCurlProxyArgs();
    try {
      await execFileAsync(
        "curl",
        ["-fsSL", "--max-time", "45", ...proxyArgs, "-H", "User-Agent: agy-beautify-updater", "-o", destPath, url],
        { timeout: timeoutMs + 5e3 }
      );
      return destPath;
    } catch (curlErr) {
      const proxyUrl = proxyArgs.length === 2 ? proxyArgs[1] : "";
      const wgetEnv = proxyUrl ? { ...process.env, http_proxy: proxyUrl, https_proxy: proxyUrl } : process.env;
      try {
        await execFileAsync(
          "wget",
          ["-q", "--timeout=45", "--user-agent=agy-beautify-updater", "-O", destPath, url],
          { env: wgetEnv, timeout: timeoutMs + 5e3 }
        );
        return destPath;
      } catch {
        throw curlErr;
      }
    }
  }
}
function extractZipPureNode(zipPath, destDir) {
  const buf = readFileSync(zipPath);
  if (buf.length < 22) throw new Error("\u65E0\u6548\u7684 ZIP \u6587\u4EF6");
  const minPos = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 101010256) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) throw new Error("ZIP \u6587\u4EF6\u7F3A\u5C11\u76EE\u5F55\u5C3E (EOCD)");
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  const rootDest = resolve(destDir);
  mkdirSync(rootDest, { recursive: true });
  let pos = cdOffset;
  const cdEnd = Math.min(buf.length, cdOffset + cdSize);
  for (let n = 0; n < totalEntries && pos + 46 <= cdEnd; n++) {
    if (buf.readUInt32LE(pos) !== 33639248) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8").replace(/\\/g, "/");
    pos += 46 + nameLen + extraLen + commentLen;
    if (!rawName || rawName.startsWith("/") || rawName.includes("\0")) continue;
    const targetPath = resolve(rootDest, rawName);
    if (targetPath !== rootDest && !targetPath.startsWith(rootDest + "/") && !targetPath.startsWith(rootDest + "\\")) {
      throw new Error(`\u62D2\u7EDD\u89E3\u538B\u975E\u6CD5\u8DEF\u5F84\u6761\u76EE: ${rawName}`);
    }
    if (rawName.endsWith("/")) {
      mkdirSync(targetPath, { recursive: true });
      continue;
    }
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 67324752) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const compBuf = buf.subarray(dataStart, dataStart + compSize);
    let outBuf;
    if (method === 0) outBuf = compBuf;
    else if (method === 8) outBuf = inflateRawSync(compBuf);
    else throw new Error(`\u4E0D\u652F\u6301\u7684 ZIP \u538B\u7F29\u65B9\u5F0F: ${method}`);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, outBuf);
  }
}
async function extractZipArchive(zipPath, destDir) {
  mkdirSync(destDir, { recursive: true });
  if (process.platform === "win32") {
    try {
      await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          '$ProgressPreference="SilentlyContinue"; Expand-Archive -LiteralPath $env:AGY_ZIP -DestinationPath $env:AGY_DEST -Force'
        ],
        {
          env: { ...process.env, AGY_ZIP: zipPath, AGY_DEST: destDir },
          timeout: 3e4,
          windowsHide: true
        }
      );
      return;
    } catch {
      extractZipPureNode(zipPath, destDir);
      return;
    }
  }
  const attempts = process.platform === "darwin" ? [
    ["unzip", ["-oq", zipPath, "-d", destDir]],
    ["ditto", ["-xk", zipPath, destDir]],
    ["python3", ["-m", "zipfile", "-e", zipPath, destDir]]
  ] : [
    ["unzip", ["-oq", zipPath, "-d", destDir]],
    ["bsdtar", ["-xf", zipPath, "-C", destDir]],
    ["python3", ["-m", "zipfile", "-e", zipPath, destDir]]
  ];
  let lastErr = null;
  for (const [cmd, args] of attempts) {
    try {
      await execFileAsync(cmd, args, { timeout: 3e4 });
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  try {
    extractZipPureNode(zipPath, destDir);
    return;
  } catch (nodeErr) {
    throw lastErr || nodeErr || new Error("\u65E0\u6CD5\u89E3\u538B ZIP \u66F4\u65B0\u5305");
  }
}
function locateExtractedPluginRoot(extractDir) {
  const isPluginRoot = (dir) => existsSync(join(dir, "plugin.json")) && existsSync(join(dir, "sidecars", "beautify_hub", "server.mjs"));
  if (isPluginRoot(extractDir)) return extractDir;
  for (const name of readdirSync(extractDir)) {
    const child = join(extractDir, name);
    try {
      if (statSync(child).isDirectory() && isPluginRoot(child)) return child;
    } catch {
    }
  }
  return null;
}
async function applyUpdateFromZip({
  zipPath,
  pluginDir,
  expectedSha256 = "",
  expectedPluginName = "agy-beautify"
}) {
  const targetDir = resolve(pluginDir);
  if (!existsSync(zipPath)) throw new Error("\u66F4\u65B0\u538B\u7F29\u5305\u4E0D\u5B58\u5728");
  const buf = readFileSync(zipPath);
  if (buf.length < 22 || buf.length > MAX_ZIP_BYTES) throw new Error("\u66F4\u65B0\u538B\u7F29\u5305\u5927\u5C0F\u65E0\u6548");
  if (buf[0] !== 80 || buf[1] !== 75) throw new Error("\u4E0B\u8F7D\u7684\u6587\u4EF6\u4E0D\u662F\u6709\u6548\u7684 ZIP \u538B\u7F29\u5305");
  if (expectedSha256) {
    const actual = createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (actual !== expectedSha256.toLowerCase()) {
      throw new Error("\u66F4\u65B0\u5305 SHA-256 \u6821\u9A8C\u5931\u8D25\uFF0C\u5DF2\u4E2D\u6B62\u66F4\u65B0");
    }
  }
  const stageDir = mkdtempSync(join(tmpdir(), "agy-beautify-upd-"));
  const extractDir = join(stageDir, "extracted");
  const backupDir = join(stageDir, "backup");
  const lockFile = join(targetDir, ".update-in-progress");
  let lockCreated = false;
  try {
    await extractZipArchive(zipPath, extractDir);
    const pkgRoot = locateExtractedPluginRoot(extractDir);
    if (!pkgRoot) throw new Error("\u66F4\u65B0\u5305\u7F3A\u5C11\u6709\u6548\u7684 plugin.json \u6216 sidecars/beautify_hub/server.mjs");
    const nextManifest = JSON.parse(readFileSync(join(pkgRoot, "plugin.json"), "utf8"));
    if (expectedPluginName && nextManifest?.name !== expectedPluginName) {
      throw new Error(`\u63D2\u4EF6\u540D\u79F0\u4E0D\u5339\u914D (${nextManifest?.name || "unknown"})`);
    }
    const nextVersion = normalizeVersion(nextManifest?.version || "");
    if (!nextVersion) throw new Error("\u66F4\u65B0\u5305\u7248\u672C\u53F7\u65E0\u6548");
    mkdirSync(backupDir, { recursive: true });
    for (const item of PAYLOAD_ITEMS) {
      const existing = join(targetDir, item);
      if (existsSync(existing)) {
        cpSync(existing, join(backupDir, item), { recursive: true, force: true });
      }
    }
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(lockFile, String(Date.now()), "utf8");
    lockCreated = true;
    try {
      for (const item of PAYLOAD_ITEMS) {
        const srcItem = join(pkgRoot, item);
        if (!existsSync(srcItem)) continue;
        cpSync(srcItem, join(targetDir, item), { recursive: true, force: true });
      }
    } catch (copyErr) {
      for (const item of PAYLOAD_ITEMS) {
        const bakItem = join(backupDir, item);
        if (existsSync(bakItem)) {
          try {
            cpSync(bakItem, join(targetDir, item), { recursive: true, force: true });
          } catch {
          }
        }
      }
      throw new Error("\u5199\u5165\u66F4\u65B0\u6587\u4EF6\u5931\u8D25\uFF0C\u5DF2\u81EA\u52A8\u56DE\u6EDA\u539F\u7248\u672C\uFF1A" + copyErr.message);
    }
    return {
      ok: true,
      version: nextVersion,
      pluginDir: targetDir,
      appliedItems: PAYLOAD_ITEMS.filter((i) => existsSync(join(pkgRoot, i)))
    };
  } finally {
    if (lockCreated) {
      try {
        unlinkSync(lockFile);
      } catch {
      }
    }
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch {
    }
  }
}
function createPluginUpdater({
  pluginDir,
  owner = DEFAULT_REPO_OWNER,
  repo = DEFAULT_REPO_NAME,
  onUpdated
} = {}) {
  let state = {
    status: "idle",
    // 'idle' | 'checking' | 'available' | 'up-to-date' | 'updating' | 'updated' | 'error'
    currentVersion: readInstalledVersion(pluginDir),
    latestVersion: "",
    hasUpdate: false,
    releaseTitle: "",
    releaseNotes: "",
    releaseUrl: `https://github.com/${owner}/${repo}/releases`,
    downloadUrl: "",
    assetName: "",
    assetSize: 0,
    assetSha256: "",
    publishedAt: "",
    checkedAt: 0,
    error: ""
  };
  let inflightCheck = null;
  let inflightUpdate = null;
  const getState = () => ({ ...state, currentVersion: readInstalledVersion(pluginDir) });
  const checkForUpdate = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && state.checkedAt > 0 && now - state.checkedAt < 6 * 36e5 && state.status !== "error") {
      return getState();
    }
    if (inflightCheck) return inflightCheck;
    const currentVersion = readInstalledVersion(pluginDir);
    state = { ...state, status: "checking", currentVersion, error: "" };
    inflightCheck = (async () => {
      try {
        const apiUrl = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
        let release;
        try {
          release = await fetchJsonWithProxyFallback(apiUrl, 1e4);
        } catch (err) {
          if (String(err?.message || "") === "HTTP_RATE_LIMIT") {
            release = await resolveLatestViaRedirect(owner, repo, 1e4);
          } else {
            throw err;
          }
        }
        const latestVersion = normalizeVersion(release?.tag_name || release?.name || "");
        if (!latestVersion) throw new Error("\u672A\u627E\u5230\u6B63\u5F0F Release \u7248\u672C");
        const asset = pickReleaseZipAsset(release);
        const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
        const notes = String(release?.body || "").trim().slice(0, 1400);
        state = {
          status: hasUpdate ? "available" : "up-to-date",
          currentVersion,
          latestVersion,
          hasUpdate,
          releaseTitle: String(release?.name || `v${latestVersion}`),
          releaseNotes: notes,
          releaseUrl: String(release?.html_url || `https://github.com/${owner}/${repo}/releases/tag/v${latestVersion}`),
          downloadUrl: asset?.url || "",
          assetName: asset?.name || "",
          assetSize: asset?.size || 0,
          assetSha256: asset?.sha256 || "",
          publishedAt: String(release?.published_at || ""),
          checkedAt: Date.now(),
          error: ""
        };
        return getState();
      } catch (err) {
        const msg = String(err?.message || "\u68C0\u67E5\u66F4\u65B0\u5931\u8D25");
        const friendly = msg === "HTTP_404" ? "\u5C1A\u672A\u53D1\u5E03\u6B63\u5F0F Release" : msg.includes("abort") || msg.includes("timeout") ? "\u8FDE\u63A5 GitHub \u8D85\u65F6\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u4EE3\u7406" : msg;
        state = {
          ...state,
          status: "error",
          currentVersion,
          checkedAt: Date.now(),
          error: friendly
        };
        return getState();
      } finally {
        inflightCheck = null;
      }
    })();
    return inflightCheck;
  };
  const installUpdate = async () => {
    if (inflightUpdate) return inflightUpdate;
    inflightUpdate = (async () => {
      try {
        if (!state.downloadUrl || !state.hasUpdate) {
          const fresh = await checkForUpdate({ force: true });
          if (fresh.status === "error") {
            return { ok: false, message: `\u68C0\u67E5\u66F4\u65B0\u5931\u8D25\uFF1A${fresh.error}`, state: getState() };
          }
          if (!fresh.hasUpdate) {
            return { ok: true, alreadyLatest: true, message: `\u5F53\u524D\u5DF2\u662F\u6700\u65B0\u7248\u672C v${fresh.currentVersion}`, state: getState() };
          }
        }
        if (!state.downloadUrl) {
          throw new Error("\u6700\u65B0 Release \u672A\u5305\u542B\u53EF\u4E0B\u8F7D\u7684\u538B\u7F29\u5305");
        }
        state = { ...state, status: "updating", error: "" };
        const dlDir = mkdtempSync(join(tmpdir(), "agy-beautify-dl-"));
        const zipPath = join(dlDir, basename(state.assetName || "update.zip"));
        try {
          await downloadFileWithProxyFallback(state.downloadUrl, zipPath, 45e3);
          const applied = await applyUpdateFromZip({
            zipPath,
            pluginDir,
            expectedSha256: state.assetSha256,
            expectedPluginName: "agy-beautify"
          });
          state = {
            ...state,
            status: "updated",
            currentVersion: applied.version,
            hasUpdate: false,
            error: ""
          };
          onUpdated?.(applied);
          return {
            ok: true,
            version: applied.version,
            message: `\u5DF2\u66F4\u65B0\u81F3 v${applied.version}\uFF0C\u6B63\u5728\u81EA\u52A8\u70ED\u91CD\u8F7D\u751F\u6548...`,
            state: getState()
          };
        } finally {
          try {
            rmSync(dlDir, { recursive: true, force: true });
          } catch {
          }
        }
      } catch (err) {
        state = {
          ...state,
          status: "error",
          error: err.message || "\u66F4\u65B0\u5931\u8D25"
        };
        return { ok: false, message: `\u66F4\u65B0\u5931\u8D25\uFF1A${state.error}`, state: getState() };
      } finally {
        inflightUpdate = null;
      }
    })();
    return inflightUpdate;
  };
  return { getState, checkForUpdate, installUpdate };
}
export {
  DEFAULT_REPO_NAME,
  DEFAULT_REPO_OWNER,
  applyUpdateFromZip,
  compareSemver,
  createPluginUpdater,
  extractZipArchive,
  extractZipPureNode,
  normalizeVersion,
  pickReleaseZipAsset,
  readInstalledVersion
};
