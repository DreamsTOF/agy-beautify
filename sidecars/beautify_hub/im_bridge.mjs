import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { platform as osPlatform } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { renderQrSvg } from "./qr_svg.mjs";
const WECOM_DEFAULT_WS_URL = "wss://openws.work.weixin.qq.com";
const WECOM_QR_GENERATE_BASE = "https://work.weixin.qq.com/ai/qc/generate";
const WECOM_QR_QUERY_BASE = "https://work.weixin.qq.com/ai/qc/query_result";
const WECOM_QR_PAGE_BASE = "https://work.weixin.qq.com/ai/qc/gen";
const FEISHU_DOMAINS = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com"
};
const FEISHU_ACCOUNTS_DOMAINS = {
  feishu: "https://accounts.feishu.cn",
  lark: "https://accounts.larksuite.com"
};
const DOMESTIC_DIRECT_HOSTS = /* @__PURE__ */ new Set([
  "accounts.feishu.cn",
  "open.feishu.cn",
  "work.weixin.qq.com",
  "openws.work.weixin.qq.com",
  "qyapi.weixin.qq.com",
  "oapi.dingtalk.com"
]);
const MAX_LOG_ENTRIES = 60;
const DEDUP_MAX = 600;
const PAIR_TTL_MS = 10 * 6e4;
const WECOM_AUTO_CLAIM_TTL_MS = 5 * 6e4;
const directHttpsAgent = new https.Agent({ keepAlive: false, proxyEnv: {} });
function shouldBypassProxyForHost(host) {
  const h = String(host || "").toLowerCase();
  return DOMESTIC_DIRECT_HOSTS.has(h) || h.endsWith(".feishu.cn") || h.endsWith(".work.weixin.qq.com");
}
function createDomesticFetch(fallbackFetch = fetch) {
  return async function domesticFetch(url, opts = {}) {
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      return await fallbackFetch(url, opts);
    }
    if (parsed.protocol !== "https:" || !shouldBypassProxyForHost(parsed.hostname)) {
      return await fallbackFetch(url, opts);
    }
    return await new Promise((resolve, reject) => {
      const headers = { ...opts.headers || {} };
      let bodyBuf = null;
      if (opts.body !== void 0 && opts.body !== null) {
        bodyBuf = Buffer.isBuffer(opts.body) ? opts.body : opts.body instanceof Uint8Array ? Buffer.from(opts.body) : Buffer.from(String(opts.body), "utf8");
        if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
          headers["content-length"] = String(bodyBuf.length);
        }
      }
      const req = https.request(parsed, {
        method: opts.method || "GET",
        headers,
        agent: directHttpsAgent,
        timeout: 15e3
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: res.headers,
            text: async () => buf.toString("utf8"),
            json: async () => JSON.parse(buf.toString("utf8")),
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
          });
        });
      });
      const onAbort = () => {
        req.destroy(new Error("Request aborted"));
      };
      if (opts.signal) {
        if (opts.signal.aborted) {
          req.destroy(new Error("Request aborted"));
          return;
        }
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      req.on("timeout", () => req.destroy(new Error("Request timeout")));
      req.on("error", (err) => {
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        reject(err);
      });
      req.on("close", () => {
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };
}
class DirectWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url) {
    this.url = String(url);
    this.readyState = DirectWebSocket.CONNECTING;
    this.binaryType = "arraybuffer";
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._socket = null;
    this._upgraded = false;
    this._recvBuf = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];
    this._closedNotified = false;
    this._connect();
  }
  _connect() {
    let parsed;
    try {
      parsed = new URL(this.url);
    } catch (err) {
      queueMicrotask(() => this._fail(err));
      return;
    }
    const isSecure = parsed.protocol === "wss:";
    const host = parsed.hostname;
    const port = Number(parsed.port) || (isSecure ? 443 : 80);
    const pathAndQuery = (parsed.pathname || "/") + (parsed.search || "");
    const wsKey = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1").update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    const sock = isSecure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    this._socket = sock;
    sock.setNoDelay?.(true);
    const handshakeTimer = setTimeout(() => {
      if (!this._upgraded) this._fail(new Error("WebSocket handshake timeout"));
    }, 15e3);
    handshakeTimer.unref?.();
    const onConnected = () => {
      const hostHeader = parsed.port ? `${host}:${parsed.port}` : host;
      sock.write(
        `GET ${pathAndQuery} HTTP/1.1\r
Host: ${hostHeader}\r
Upgrade: websocket\r
Connection: Upgrade\r
Sec-WebSocket-Key: ${wsKey}\r
Sec-WebSocket-Version: 13\r
User-Agent: AGY-Beautify/2.2\r
\r
`
      );
    };
    if (isSecure) sock.once("secureConnect", onConnected);
    else sock.once("connect", onConnected);
    sock.on("data", (chunk) => {
      this._recvBuf = this._recvBuf.length ? Buffer.concat([this._recvBuf, chunk]) : Buffer.from(chunk);
      if (!this._upgraded) {
        const sep = this._recvBuf.indexOf("\r\n\r\n");
        if (sep === -1) {
          if (this._recvBuf.length > 16384) this._fail(new Error("WebSocket handshake header too large"));
          return;
        }
        clearTimeout(handshakeTimer);
        const hdrText = this._recvBuf.subarray(0, sep).toString("utf8");
        this._recvBuf = this._recvBuf.subarray(sep + 4);
        const lines = hdrText.split("\r\n");
        const statusLine = lines[0] || "";
        if (!/^HTTP\/1\.[01]\s+101\b/i.test(statusLine)) {
          this._fail(new Error(`WebSocket upgrade failed: ${statusLine}`));
          return;
        }
        const acceptLine = lines.find((l) => /^sec-websocket-accept\s*:/i.test(l));
        const acceptVal = acceptLine ? acceptLine.split(":").slice(1).join(":").trim() : "";
        if (acceptVal && acceptVal !== expectedAccept) {
          this._fail(new Error("WebSocket accept key mismatch"));
          return;
        }
        this._upgraded = true;
        this.readyState = DirectWebSocket.OPEN;
        try {
          this.onopen?.({});
        } catch {
        }
      }
      this._drainFrames();
    });
    sock.on("error", (err) => {
      clearTimeout(handshakeTimer);
      this._fail(err);
    });
    sock.on("close", () => {
      clearTimeout(handshakeTimer);
      this._notifyClose(1006, "");
    });
  }
  _fail(err) {
    try {
      this.onerror?.({ error: err, message: err?.message || "WebSocket error" });
    } catch {
    }
    try {
      this._socket?.destroy();
    } catch {
    }
    this._notifyClose(1006, err?.message || "");
  }
  _notifyClose(code = 1e3, reason = "") {
    if (this._closedNotified) return;
    this._closedNotified = true;
    this.readyState = DirectWebSocket.CLOSED;
    try {
      this.onclose?.({ code, reason });
    } catch {
    }
  }
  _writeFrame(opcode, payloadBuf) {
    if (!this._socket || this.readyState !== DirectWebSocket.OPEN) return;
    const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || "");
    const len = payload.length;
    const mask = randomBytes(4);
    let hdr;
    if (len < 126) {
      hdr = Buffer.alloc(6);
      hdr[0] = 128 | opcode & 15;
      hdr[1] = 128 | len;
      mask.copy(hdr, 2);
    } else if (len < 65536) {
      hdr = Buffer.alloc(8);
      hdr[0] = 128 | opcode & 15;
      hdr[1] = 128 | 126;
      hdr.writeUInt16BE(len, 2);
      mask.copy(hdr, 4);
    } else {
      hdr = Buffer.alloc(14);
      hdr[0] = 128 | opcode & 15;
      hdr[1] = 128 | 127;
      hdr.writeBigUInt64BE(BigInt(len), 2);
      mask.copy(hdr, 10);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
    try {
      this._socket.write(Buffer.concat([hdr, masked]));
    } catch {
    }
  }
  _drainFrames() {
    while (this._recvBuf.length >= 2) {
      const b0 = this._recvBuf[0];
      const b1 = this._recvBuf[1];
      const fin = (b0 & 128) !== 0;
      const opcode = b0 & 15;
      const isMasked = (b1 & 128) !== 0;
      let payloadLen = b1 & 127;
      let offset = 2;
      if (payloadLen === 126) {
        if (this._recvBuf.length < offset + 2) return;
        payloadLen = this._recvBuf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this._recvBuf.length < offset + 8) return;
        const bigLen = this._recvBuf.readBigUInt64BE(offset);
        if (bigLen > 32000000n) {
          this._fail(new Error("WebSocket frame too large"));
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }
      let maskKey = null;
      if (isMasked) {
        if (this._recvBuf.length < offset + 4) return;
        maskKey = this._recvBuf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this._recvBuf.length < offset + payloadLen) return;
      let payload = Buffer.from(this._recvBuf.subarray(offset, offset + payloadLen));
      this._recvBuf = this._recvBuf.subarray(offset + payloadLen);
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }
      if (opcode === 8) {
        const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1e3;
        const closeReason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        try {
          this._writeFrame(8, Buffer.alloc(0));
        } catch {
        }
        try {
          this._socket?.end();
        } catch {
        }
        this._notifyClose(closeCode, closeReason);
        return;
      }
      if (opcode === 9) {
        this._writeFrame(10, payload);
        continue;
      }
      if (opcode === 10) continue;
      if (opcode === 1 || opcode === 2) {
        if (fin) {
          this._emitData(opcode, payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
        }
      } else if (opcode === 0 && this._fragOpcode) {
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          const op = this._fragOpcode;
          this._fragOpcode = 0;
          this._fragChunks = [];
          this._emitData(op, full);
        }
      }
    }
  }
  _emitData(opcode, payload) {
    try {
      if (opcode === 1) {
        this.onmessage?.({ data: payload.toString("utf8") });
      } else {
        const ab = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
        this.onmessage?.({ data: ab });
      }
    } catch {
    }
  }
  send(data) {
    if (this.readyState !== DirectWebSocket.OPEN) return;
    if (typeof data === "string") {
      this._writeFrame(1, Buffer.from(data, "utf8"));
    } else if (Buffer.isBuffer(data)) {
      this._writeFrame(2, data);
    } else if (data instanceof Uint8Array) {
      this._writeFrame(2, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    } else if (data instanceof ArrayBuffer) {
      this._writeFrame(2, Buffer.from(data));
    }
  }
  close(code = 1e3, reason = "") {
    if (this.readyState === DirectWebSocket.CLOSED || this.readyState === DirectWebSocket.CLOSING) return;
    if (this.readyState === DirectWebSocket.OPEN) {
      const rBuf = Buffer.from(String(reason || ""), "utf8");
      const body = Buffer.alloc(2 + rBuf.length);
      body.writeUInt16BE(code, 0);
      rBuf.copy(body, 2);
      this._writeFrame(8, body);
    }
    this.readyState = DirectWebSocket.CLOSING;
    try {
      this._socket?.end();
    } catch {
    }
    setTimeout(() => {
      try {
        this._socket?.destroy();
      } catch {
      }
    }, 500).unref?.();
    this._notifyClose(code, reason);
  }
}
function encodeVarint(val) {
  let n = typeof val === "bigint" ? val : BigInt(Math.trunc(Number(val) || 0));
  if (n < 0n) n = BigInt.asUintN(64, n);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 128;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}
function decodeVarint(buf, offset = 0) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= BigInt(b & 127) << shift;
    if ((b & 128) === 0) return { value: result, next: pos };
    shift += 7n;
    if (shift > 70n) throw new Error("Malformed varint");
  }
  throw new Error("Unexpected EOF reading varint");
}
function writeFieldBytes(tagByte, payloadBuf) {
  return Buffer.concat([encodeVarint(tagByte), encodeVarint(payloadBuf.length), payloadBuf]);
}
function writeFieldString(tagByte, str) {
  const b = Buffer.from(String(str ?? ""), "utf8");
  return writeFieldBytes(tagByte, b);
}
function encodePbbp2Header(header) {
  const parts = [];
  parts.push(writeFieldString(10, header?.key ?? ""));
  parts.push(writeFieldString(18, header?.value ?? ""));
  return Buffer.concat(parts);
}
function decodePbbp2Header(buf) {
  let key = "";
  let value = "";
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarint(buf, pos);
    pos = tagRes.next;
    const tag = Number(tagRes.value);
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 2) {
      const lenRes = decodeVarint(buf, pos);
      pos = lenRes.next;
      const len = Number(lenRes.value);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (fieldNo === 1) key = slice.toString("utf8");
      else if (fieldNo === 2) value = slice.toString("utf8");
    } else if (wireType === 0) {
      pos = decodeVarint(buf, pos).next;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return { key, value };
}
function encodePbbp2Frame(frame) {
  const parts = [];
  parts.push(Buffer.from([8]), encodeVarint(frame.SeqID ?? 0n));
  parts.push(Buffer.from([16]), encodeVarint(frame.LogID ?? 0n));
  parts.push(Buffer.from([24]), encodeVarint(frame.service ?? 0));
  parts.push(Buffer.from([32]), encodeVarint(frame.method ?? 0));
  if (Array.isArray(frame.headers)) {
    for (const h of frame.headers) {
      parts.push(writeFieldBytes(42, encodePbbp2Header(h)));
    }
  }
  if (frame.payloadEncoding !== void 0 && frame.payloadEncoding !== null) {
    parts.push(writeFieldString(50, frame.payloadEncoding));
  }
  if (frame.payloadType !== void 0 && frame.payloadType !== null) {
    parts.push(writeFieldString(58, frame.payloadType));
  }
  if (frame.payload !== void 0 && frame.payload !== null) {
    const pBuf = Buffer.isBuffer(frame.payload) ? frame.payload : frame.payload instanceof Uint8Array ? Buffer.from(frame.payload) : Buffer.from(String(frame.payload), "utf8");
    parts.push(writeFieldBytes(66, pBuf));
  }
  if (frame.LogIDNew !== void 0 && frame.LogIDNew !== null) {
    parts.push(writeFieldString(74, frame.LogIDNew));
  }
  return Buffer.concat(parts);
}
function decodePbbp2Frame(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const frame = {
    SeqID: 0n,
    LogID: 0n,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: void 0,
    payloadType: void 0,
    payload: void 0,
    LogIDNew: void 0
  };
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarint(buf, pos);
    pos = tagRes.next;
    const tag = Number(tagRes.value);
    const fieldNo = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 0) {
      const vRes = decodeVarint(buf, pos);
      pos = vRes.next;
      if (fieldNo === 1) frame.SeqID = vRes.value;
      else if (fieldNo === 2) frame.LogID = vRes.value;
      else if (fieldNo === 3) frame.service = Number(BigInt.asIntN(32, vRes.value));
      else if (fieldNo === 4) frame.method = Number(BigInt.asIntN(32, vRes.value));
    } else if (wireType === 2) {
      const lenRes = decodeVarint(buf, pos);
      pos = lenRes.next;
      const len = Number(lenRes.value);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (fieldNo === 5) frame.headers.push(decodePbbp2Header(slice));
      else if (fieldNo === 6) frame.payloadEncoding = slice.toString("utf8");
      else if (fieldNo === 7) frame.payloadType = slice.toString("utf8");
      else if (fieldNo === 8) frame.payload = Buffer.from(slice);
      else if (fieldNo === 9) frame.LogIDNew = slice.toString("utf8");
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return frame;
}
class FeishuFragmentAssembler {
  constructor(ttlMs = 6e4) {
    this.ttlMs = ttlMs;
    this.buckets = /* @__PURE__ */ new Map();
  }
  merge({ messageId, sum, seq, data }) {
    const total = Number(sum) || 1;
    const idx = Number(seq) || 0;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || "");
    if (total <= 1 || !messageId) return buf;
    this.prune();
    let entry = this.buckets.get(messageId);
    if (!entry) {
      entry = { parts: new Array(total).fill(null), received: 0, at: Date.now() };
      this.buckets.set(messageId, entry);
    }
    if (idx >= 0 && idx < total && entry.parts[idx] === null) {
      entry.parts[idx] = buf;
      entry.received++;
      entry.at = Date.now();
    }
    if (entry.received >= total) {
      this.buckets.delete(messageId);
      return Buffer.concat(entry.parts.filter(Boolean));
    }
    return null;
  }
  prune() {
    const now = Date.now();
    for (const [k, v] of this.buckets) {
      if (now - v.at > this.ttlMs) this.buckets.delete(k);
    }
  }
}
function createDedupSet(maxSize = DEDUP_MAX) {
  const seen = /* @__PURE__ */ new Set();
  return {
    hasOrAdd(key) {
      if (!key) return false;
      if (seen.has(key)) return true;
      seen.add(key);
      if (seen.size > maxSize) {
        const first = seen.values().next().value;
        if (first !== void 0) seen.delete(first);
      }
      return false;
    }
  };
}
function stripMentions(text) {
  return String(text || "").replace(/@_user_\d+\s*/g, "").replace(/^@[^\s@]+\s+/g, "").trim();
}
function maskSecret(secret) {
  const s = String(secret || "").trim();
  if (!s) return "";
  if (s.length <= 6) return "\u2022\u2022\u2022\u2022\u2022\u2022";
  return `${s.slice(0, 2)}\u2022\u2022\u2022\u2022\u2022\u2022${s.slice(-4)}`;
}
function md5Hex(buf) {
  return createHash("md5").update(buf).digest("hex");
}
function makeReqId(prefix = "agy") {
  return `${prefix}_${Date.now()}_${randomBytes(4).toString("hex")}`;
}
function detectWebhookKind(url) {
  const u = String(url || "").trim();
  if (!u) return "none";
  if (/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\//i.test(u)) return "feishu";
  if (/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send/i.test(u)) return "wecom";
  if (/oapi\.dingtalk\.com\/robot\/send/i.test(u)) return "dingtalk";
  return "generic";
}
function buildWebhookPayload(url, title, markdown) {
  const kind = detectWebhookKind(url);
  const fullText = title ? `**${title}**
${markdown}` : markdown;
  if (kind === "feishu") {
    return {
      msg_type: "interactive",
      card: {
        header: {
          title: { tag: "plain_text", content: title || "AGY Beautify \u901A\u77E5" },
          template: /告警|审批|错误|异常|告急/.test(title) ? "orange" : "indigo"
        },
        elements: [{ tag: "markdown", content: markdown }]
      }
    };
  }
  if (kind === "wecom") {
    return {
      msgtype: "markdown",
      markdown: { content: title ? `### ${title}
${markdown}` : markdown }
    };
  }
  if (kind === "dingtalk") {
    return {
      msgtype: "markdown",
      markdown: { title: title || "AGY Beautify \u901A\u77E5", text: title ? `### ${title}
${markdown}` : markdown }
    };
  }
  return { title, text: fullText, content: fullText };
}
async function sendGroupWebhook(url, title, markdown, fetchImpl = fetch) {
  const target = String(url || "").trim();
  if (!target) return { ok: false, error: "\u672A\u914D\u7F6E\u7FA4\u673A\u5668\u4EBA Webhook URL" };
  const body = buildWebhookPayload(target, title, markdown);
  const res = await fetchImpl(target, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12e3)
  });
  const text = await res.text().catch(() => "");
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
  }
  const apiErr = parsed?.errcode && parsed.errcode !== 0 || parsed?.code && parsed.code !== 0 || parsed?.StatusCode && parsed.StatusCode !== 0;
  if (!res.ok || apiErr) {
    return { ok: false, error: parsed?.errmsg || parsed?.msg || parsed?.StatusMessage || `HTTP ${res.status}` };
  }
  return { ok: true, kind: detectWebhookKind(target) };
}
function stripMarkdownPlain(md, maxLen = 150) {
  return String(md || "").replace(/```[\s\S]*?```/g, " ").replace(/[*_`#>]/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\s+/g, " ").trim().slice(0, maxLen);
}
function buildFeishuInteractiveCard({ title = "AGY Beautify", markdown = "", buttons = [] } = {}) {
  const cleanTitle = String(title || "AGY Beautify").slice(0, 80);
  const elements = [{ tag: "markdown", content: String(markdown || "").slice(0, 11e3) }];
  const validBtns = (Array.isArray(buttons) ? buttons : []).filter((b) => b && b.label && b.value);
  if (validBtns.length) {
    elements.push({ tag: "hr" });
    for (let i = 0; i < validBtns.length; i += 3) {
      const chunk = validBtns.slice(i, i + 3);
      elements.push({
        tag: "action",
        actions: chunk.map((b) => ({
          tag: "button",
          text: { tag: "plain_text", content: String(b.label).slice(0, 22) },
          type: b.kind === "primary" ? "primary" : b.kind === "danger" ? "danger" : "default",
          value: b.value
        }))
      });
    }
  }
  const template = /审批|告警|异常|中止|失败/.test(cleanTitle) ? "orange" : /已后台|已锁定|完成|放行|已切换|已恢复/.test(cleanTitle) ? "green" : "indigo";
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: cleanTitle },
      template
    },
    elements
  };
}
function encodeWecomActionKey(value = {}) {
  const act = String(value?.act || "").trim();
  if (!act) return "noop";
  if (act === "pick_project") return `pp:${String(value.pid || "").slice(0, 48)}`;
  if (act === "pick_conv") return `pc:${String(value.cid || "").slice(0, 48)}`;
  if (act === "new_in_project") return `np:${String(value.pid || "").slice(0, 48)}`;
  return `a:${act.slice(0, 48)}`;
}
function decodeWecomActionKey(rawKey = "") {
  const k = String(rawKey || "").trim();
  if (k.startsWith("pp:")) return { act: "pick_project", pid: k.slice(3) };
  if (k.startsWith("pc:")) return { act: "pick_conv", cid: k.slice(3) };
  if (k.startsWith("np:")) return { act: "new_in_project", pid: k.slice(3) };
  if (k.startsWith("a:")) return { act: k.slice(2) };
  return { act: k };
}
function buildWecomButtonCard({ title = "AGY Beautify", desc = "", markdown = "", buttons = [], taskId = "" } = {}) {
  const validBtns = (Array.isArray(buttons) ? buttons : []).filter((b) => b && b.label && (b.key || b.value)).slice(0, 6);
  const sub = stripMarkdownPlain(markdown, 160);
  return {
    card_type: "button_interaction",
    main_title: {
      title: String(title || "AGY Beautify").slice(0, 36),
      desc: String(desc || "AGY Beautify \u540E\u53F0\u9759\u9ED8\u9065\u63A7").slice(0, 44)
    },
    ...sub ? { sub_title_text: sub } : {},
    task_id: String(taskId || makeReqId("agy_card")).slice(0, 120),
    button_list: validBtns.map((b) => ({
      text: String(b.label).slice(0, 18),
      style: b.kind === "primary" ? 1 : b.kind === "danger" ? 3 : 2,
      key: String(b.key || encodeWecomActionKey(b.value)).slice(0, 64)
    }))
  };
}
class FeishuWsBridge {
  constructor({ onInbound, onCardAction, onStateChange, log, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket }) {
    this.onInbound = onInbound;
    this.onCardAction = onCardAction;
    this.onStateChange = onStateChange;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.appId = "";
    this.appSecret = "";
    this.domainKey = "feishu";
    this.state = "disconnected";
    this.lastError = "";
    this.connectedAt = 0;
    this.lastPongAt = 0;
    this.serviceId = 0;
    this.pingIntervalMs = 12e4;
    this.ws = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.closed = true;
    this.assembler = new FeishuFragmentAssembler();
    this.dedup = createDedupSet();
    this.tenantToken = "";
    this.tenantTokenExpAt = 0;
  }
  get baseUrl() {
    return FEISHU_DOMAINS[this.domainKey] || FEISHU_DOMAINS.feishu;
  }
  setState(state, err = "") {
    this.state = state;
    this.lastError = err || "";
    if (state === "connected") this.connectedAt = Date.now();
    this.onStateChange?.();
  }
  getStatus() {
    return {
      state: this.state,
      domain: this.domainKey,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      lastPongAt: this.lastPongAt
    };
  }
  start({ appId, appSecret, domain = "feishu" }) {
    this.stop();
    this.appId = String(appId || "").trim();
    this.appSecret = String(appSecret || "").trim();
    this.domainKey = domain === "lark" ? "lark" : "feishu";
    if (!this.appId || !this.appSecret) {
      this.setState("disconnected", "\u8BF7\u5148\u586B\u5199\u98DE\u4E66 App ID \u4E0E App Secret");
      return;
    }
    this.closed = false;
    this.reconnectAttempt = 0;
    void this.connectOnce();
  }
  stop() {
    this.closed = true;
    clearTimeout(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    this.pingTimer = null;
    this.reconnectTimer = null;
    if (this.ws) {
      try {
        this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null;
        this.ws.close();
      } catch {
      }
      this.ws = null;
    }
    this.setState("disconnected", "");
  }
  async connectOnce() {
    if (this.closed) return;
    this.setState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting", "");
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/callback/ws/endpoint`, {
        method: "POST",
        headers: { "content-type": "application/json", locale: "zh" },
        body: JSON.stringify({ AppID: this.appId, AppSecret: this.appSecret }),
        signal: AbortSignal.timeout(15e3)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.code !== 0 || !data?.data?.URL) {
        throw new Error(data?.msg || `\u62C9\u53D6\u957F\u8FDE\u63A5\u5730\u5740\u5931\u8D25 (code=${data?.code ?? res.status})`);
      }
      const wsUrl = data.data.URL;
      const cfg = data.data.ClientConfig || {};
      this.pingIntervalMs = Math.max(15, Number(cfg.PingInterval) || 120) * 1e3;
      try {
        const u = new URL(wsUrl);
        this.serviceId = Number(u.searchParams.get("service_id") || 0);
      } catch {
        this.serviceId = 0;
      }
      if (this.closed) return;
      const ws = new this.WebSocketImpl(wsUrl);
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      ws.onopen = () => {
        if (this.closed || this.ws !== ws) return;
        this.reconnectAttempt = 0;
        this.lastPongAt = Date.now();
        this.setState("connected", "");
        this.log("feishu", `\u957F\u8FDE\u63A5\u5DF2\u5EFA\u7ACB (service=${this.serviceId}, ping=${Math.round(this.pingIntervalMs / 1e3)}s)`);
        this.schedulePing();
      };
      ws.onmessage = (ev) => {
        if (this.closed || this.ws !== ws) return;
        void this.handleBinaryMessage(ev.data);
      };
      ws.onerror = () => {
        if (this.closed || this.ws !== ws) return;
        this.lastError = "\u98DE\u4E66 WebSocket \u4F20\u8F93\u5F02\u5E38";
      };
      ws.onclose = (ev) => {
        if (this.closed || this.ws !== ws) return;
        clearTimeout(this.pingTimer);
        this.ws = null;
        const reason = ev?.reason || `code=${ev?.code ?? "unknown"}`;
        this.log("feishu", `\u957F\u8FDE\u63A5\u65AD\u5F00 (${reason})\uFF0C\u51C6\u5907\u91CD\u8FDE`);
        this.scheduleReconnect(`\u8FDE\u63A5\u65AD\u5F00 (${reason})`);
      };
    } catch (err) {
      const msg = err?.message || String(err);
      this.log("feishu", `\u8FDE\u63A5\u5931\u8D25: ${msg}`);
      if (/514|403|AppID|Secret|auth/i.test(msg)) {
        this.setState("error", msg);
      } else {
        this.scheduleReconnect(msg);
      }
    }
  }
  schedulePing() {
    clearTimeout(this.pingTimer);
    if (this.closed) return;
    this.pingTimer = setTimeout(() => {
      if (this.closed || !this.ws || this.ws.readyState !== 1) return;
      try {
        const bin = encodePbbp2Frame({
          SeqID: 0n,
          LogID: 0n,
          service: this.serviceId,
          method: 0,
          headers: [{ key: "type", value: "ping" }]
        });
        this.ws.send(bin);
      } catch {
      }
      this.schedulePing();
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }
  scheduleReconnect(reason) {
    if (this.closed) return;
    this.reconnectAttempt++;
    const delayMs = Math.min(3e4, 3e3 * Math.pow(1.6, Math.min(this.reconnectAttempt - 1, 6)));
    this.setState("reconnecting", `${reason} \xB7 ${Math.round(delayMs / 1e3)}s \u540E\u91CD\u8FDE`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      void this.connectOnce();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }
  async handleBinaryMessage(rawData) {
    let buf;
    try {
      if (Buffer.isBuffer(rawData)) buf = rawData;
      else if (rawData instanceof ArrayBuffer) buf = Buffer.from(rawData);
      else if (ArrayBuffer.isView(rawData)) buf = Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength);
      else if (rawData && typeof rawData.arrayBuffer === "function") buf = Buffer.from(await rawData.arrayBuffer());
      else return;
    } catch {
      return;
    }
    let frame;
    try {
      frame = decodePbbp2Frame(buf);
    } catch (err) {
      this.log("feishu", `\u89E3\u7801\u5E27\u5931\u8D25: ${err.message}`);
      return;
    }
    const hMap = Object.fromEntries((frame.headers || []).map((h) => [h.key, h.value]));
    if (frame.method === 0) {
      if (hMap.type === "pong") {
        this.lastPongAt = Date.now();
        if (frame.payload?.length) {
          try {
            const cfg = JSON.parse(frame.payload.toString("utf8"));
            if (cfg.PingInterval) this.pingIntervalMs = Math.max(15, Number(cfg.PingInterval)) * 1e3;
          } catch {
          }
        }
      }
      return;
    }
    if (frame.method !== 1 || hMap.type !== "event" && hMap.type !== "card") return;
    const merged = this.assembler.merge({
      messageId: hMap.message_id,
      sum: hMap.sum,
      seq: hMap.seq,
      data: frame.payload
    });
    if (!merged) return;
    const t0 = Date.now();
    const sendFrameAck = (ackPayloadObj) => {
      try {
        if (this.ws && this.ws.readyState === 1) {
          const ackBin = encodePbbp2Frame({
            ...frame,
            headers: [...frame.headers || [], { key: "biz_rt", value: String(Date.now() - t0) }],
            payload: Buffer.from(JSON.stringify(ackPayloadObj || { code: 200 }), "utf8")
          });
          this.ws.send(ackBin);
        }
      } catch {
      }
    };
    let evt;
    try {
      evt = JSON.parse(merged.toString("utf8"));
    } catch {
      sendFrameAck({ code: 200 });
      return;
    }
    const eventType = evt?.header?.event_type || "";
    const isCardCallback = hMap.type === "card" || eventType === "card.action.trigger";
    if (isCardCallback) {
      const cbId = evt?.header?.event_id || evt?.token || hMap.message_id || "";
      if (cbId && this.dedup.hasOrAdd(`card:${cbId}`)) {
        sendFrameAck({ code: 200 });
        return;
      }
      const userId2 = evt?.event?.operator?.open_id || evt?.event?.operator?.user_id || evt?.open_id || "";
      const chatId2 = evt?.event?.context?.open_chat_id || evt?.open_chat_id || "";
      const actionValue = evt?.event?.action?.value || evt?.action?.value || {};
      let cardRes = null;
      try {
        const handlerPromise = Promise.resolve(this.onCardAction?.({
          platform: "feishu",
          eventId: cbId,
          userId: userId2,
          chatId: chatId2,
          actionValue
        }));
        cardRes = await Promise.race([
          handlerPromise,
          new Promise((r) => setTimeout(() => r({ toast: { type: "info", content: "\u6B63\u5728\u5904\u7406\uFF0C\u8BF7\u7A0D\u5019\u2026" } }), 2400))
        ]);
      } catch (err) {
        this.log?.("feishu", `\u5904\u7406\u98DE\u4E66\u5361\u7247\u70B9\u51FB\u5F02\u5E38: ${err?.message || err}`);
        cardRes = { toast: { type: "error", content: "\u5904\u7406\u5361\u7247\u64CD\u4F5C\u5931\u8D25" } };
      }
      const cbBody = {};
      if (cardRes?.toast) cbBody.toast = cardRes.toast;
      if (cardRes?.feishuCard) cbBody.card = { type: "raw", data: cardRes.feishuCard };
      const ackObj = Object.keys(cbBody).length ? { code: 200, headers: {}, data: Buffer.from(JSON.stringify(cbBody), "utf8").toString("base64") } : { code: 200 };
      sendFrameAck(ackObj);
      const targetChat = chatId2 || cardRes?.fallbackChatId || "";
      if (cardRes?.imageJpeg && targetChat) {
        void this.sendImage(targetChat, cardRes.imageJpeg, "chat_id").catch(() => {
        });
      }
      return;
    }
    sendFrameAck({ code: 200 });
    if (eventType !== "im.message.receive_v1") return;
    const msg = evt?.event?.message;
    const sender = evt?.event?.sender;
    if (!msg || sender?.sender_type === "app") return;
    const msgId = msg.message_id || evt?.header?.event_id;
    if (this.dedup.hasOrAdd(msgId)) return;
    const userId = sender?.sender_id?.open_id || sender?.sender_id?.user_id || "";
    const chatId = msg.chat_id || "";
    const chatType = msg.chat_type === "p2p" ? "single" : "group";
    let text = "";
    try {
      const contentObj = JSON.parse(msg.content || "{}");
      if (msg.message_type === "text") {
        text = stripMentions(contentObj.text || "");
      } else if (msg.message_type === "post") {
        const blocks = contentObj.content || contentObj.zh_cn?.content || [];
        text = stripMentions(blocks.flat().map((n) => n?.text || "").join(" "));
      }
    } catch {
      text = stripMentions(msg.content || "");
    }
    if (!text) return;
    try {
      await this.onInbound?.({
        platform: "feishu",
        msgId,
        userId,
        chatId,
        chatType,
        text,
        reply: async (replyText, { title = "", imageJpeg = null, buttons = [] } = {}) => {
          if (replyText) await this.sendMarkdown(chatId, replyText, { title, receiveIdType: "chat_id", buttons });
          if (imageJpeg) await this.sendImage(chatId, imageJpeg, "chat_id");
        }
      });
    } catch (err) {
      this.log?.("feishu", `\u5904\u7406\u98DE\u4E66\u6D88\u606F\u5F02\u5E38: ${err?.message || err}`);
    }
  }
  async getTenantAccessToken() {
    if (this.tenantToken && Date.now() < this.tenantTokenExpAt) return this.tenantToken;
    const res = await this.fetchImpl(`${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
      signal: AbortSignal.timeout(12e3)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
      throw new Error(data?.msg || `\u83B7\u53D6\u98DE\u4E66 tenant_access_token \u5931\u8D25 (${res.status})`);
    }
    this.tenantToken = data.tenant_access_token;
    const expireSec = Math.max(60, Number(data.expire) || 7200);
    this.tenantTokenExpAt = Date.now() + (expireSec - 300) * 1e3;
    return this.tenantToken;
  }
  async sendMarkdown(receiveId, markdown, { title = "AGY Beautify", receiveIdType = "", buttons = [] } = {}) {
    if (!receiveId || !this.appId || !this.appSecret) return { ok: false, error: "\u672A\u914D\u7F6E\u98DE\u4E66\u4F1A\u8BDD\u6216\u51ED\u636E" };
    const effectiveIdType = receiveIdType || (String(receiveId).startsWith("ou_") ? "open_id" : "chat_id");
    const token = await this.getTenantAccessToken();
    const cardObj = buildFeishuInteractiveCard({ title, markdown, buttons });
    const res = await this.fetchImpl(
      `${this.baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(effectiveIdType)}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: "interactive",
          content: JSON.stringify(cardObj)
        }),
        signal: AbortSignal.timeout(12e3)
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.code !== 0) {
      const fb = await this.fetchImpl(
        `${this.baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(effectiveIdType)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({
            receive_id: receiveId,
            msg_type: "text",
            content: JSON.stringify({ text: `${title ? `[${title}]
` : ""}${markdown}`.slice(0, 4e3) })
          }),
          signal: AbortSignal.timeout(12e3)
        }
      );
      const fbData = await fb.json().catch(() => ({}));
      if (!fb.ok || fbData.code !== 0) {
        return { ok: false, error: fbData?.msg || data?.msg || `HTTP ${res.status}` };
      }
    }
    return { ok: true };
  }
  async sendImage(receiveId, imageBuf, receiveIdType = "") {
    if (!receiveId || !imageBuf?.length) return { ok: false, error: "\u65E0\u56FE\u7247\u6570\u636E" };
    const effectiveIdType = receiveIdType || (String(receiveId).startsWith("ou_") ? "open_id" : "chat_id");
    const token = await this.getTenantAccessToken();
    const boundary = `----AgyBeautify${randomBytes(8).toString("hex")}`;
    const head1 = Buffer.from(
      `--${boundary}\r
Content-Disposition: form-data; name="image_type"\r
\r
message\r
--${boundary}\r
Content-Disposition: form-data; name="image"; filename="antigravity.jpg"\r
Content-Type: image/jpeg\r
\r
`,
      "utf8"
    );
    const tail = Buffer.from(`\r
--${boundary}--\r
`, "utf8");
    const multipartBody = Buffer.concat([head1, imageBuf, tail]);
    const up = await this.fetchImpl(`${this.baseUrl}/open-apis/im/v1/images`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`
      },
      body: multipartBody,
      signal: AbortSignal.timeout(2e4)
    });
    const upData = await up.json().catch(() => ({}));
    const imageKey = upData?.data?.image_key;
    if (!up.ok || upData.code !== 0 || !imageKey) {
      return { ok: false, error: upData?.msg || `\u56FE\u7247\u4E0A\u4F20\u5931\u8D25 (${up.status})` };
    }
    const res = await this.fetchImpl(
      `${this.baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(effectiveIdType)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          receive_id: receiveId,
          msg_type: "image",
          content: JSON.stringify({ image_key: imageKey })
        }),
        signal: AbortSignal.timeout(12e3)
      }
    );
    const d = await res.json().catch(() => ({}));
    return { ok: res.ok && d.code === 0, error: d?.msg || "" };
  }
}
class WeComAiBotBridge {
  constructor({ onInbound, onCardAction, onStateChange, log, WebSocketImpl = globalThis.WebSocket }) {
    this.onInbound = onInbound;
    this.onCardAction = onCardAction;
    this.onStateChange = onStateChange;
    this.log = log;
    this.WebSocketImpl = WebSocketImpl;
    this.botId = "";
    this.secret = "";
    this.wsUrl = WECOM_DEFAULT_WS_URL;
    this.state = "disconnected";
    this.lastError = "";
    this.connectedAt = 0;
    this.lastPongAt = 0;
    this.ws = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.closed = true;
    this.subReqId = "";
    this.dedup = createDedupSet();
    this.pendingAcks = /* @__PURE__ */ new Map();
  }
  setState(state, err = "") {
    this.state = state;
    this.lastError = err || "";
    if (state === "connected") this.connectedAt = Date.now();
    this.onStateChange?.();
  }
  getStatus() {
    return {
      state: this.state,
      wsUrl: this.wsUrl,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      lastPongAt: this.lastPongAt
    };
  }
  start({ botId, secret, wsUrl = WECOM_DEFAULT_WS_URL }) {
    this.stop();
    this.botId = String(botId || "").trim();
    this.secret = String(secret || "").trim();
    this.wsUrl = String(wsUrl || WECOM_DEFAULT_WS_URL).trim() || WECOM_DEFAULT_WS_URL;
    if (!this.botId || !this.secret) {
      this.setState("disconnected", "\u8BF7\u5148\u586B\u5199\u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA Bot ID \u4E0E Secret");
      return;
    }
    this.closed = false;
    this.reconnectAttempt = 0;
    this.connectOnce();
  }
  stop() {
    this.closed = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    this.pingTimer = null;
    this.reconnectTimer = null;
    for (const [, p] of this.pendingAcks) {
      clearTimeout(p.timer);
      p.resolve({ errcode: -1, errmsg: "closed" });
    }
    this.pendingAcks.clear();
    if (this.ws) {
      try {
        this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null;
        this.ws.close();
      } catch {
      }
      this.ws = null;
    }
    this.setState("disconnected", "");
  }
  connectOnce() {
    if (this.closed) return;
    this.setState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting", "");
    try {
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;
      ws.onopen = () => {
        if (this.closed || this.ws !== ws) return;
        this.subReqId = makeReqId("aibot_subscribe");
        this.sendRaw({
          cmd: "aibot_subscribe",
          headers: { req_id: this.subReqId },
          body: { bot_id: this.botId, secret: this.secret }
        });
      };
      ws.onmessage = (ev) => {
        if (this.closed || this.ws !== ws) return;
        const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
        void this.handleJsonFrame(text);
      };
      ws.onerror = () => {
        if (this.closed || this.ws !== ws) return;
        this.lastError = "\u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA WebSocket \u4F20\u8F93\u5F02\u5E38";
      };
      ws.onclose = (ev) => {
        if (this.closed || this.ws !== ws) return;
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        this.ws = null;
        const reason = ev?.reason || `code=${ev?.code ?? "unknown"}`;
        this.log("wecom", `\u957F\u8FDE\u63A5\u65AD\u5F00 (${reason})`);
        if (this.state !== "error") {
          this.scheduleReconnect(`\u8FDE\u63A5\u65AD\u5F00 (${reason})`);
        }
      };
    } catch (err) {
      this.scheduleReconnect(err?.message || String(err));
    }
  }
  sendRaw(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }
  sendWithAck(frame, timeoutMs = 1e4) {
    return new Promise((resolve) => {
      const reqId = frame?.headers?.req_id;
      if (!this.sendRaw(frame)) {
        resolve({ errcode: -1, errmsg: "WebSocket \u672A\u8FDE\u63A5" });
        return;
      }
      if (!reqId) {
        resolve({ errcode: 0, errmsg: "ok" });
        return;
      }
      const timer = setTimeout(() => {
        this.pendingAcks.delete(reqId);
        resolve({ errcode: -2, errmsg: "\u56DE\u6267\u8D85\u65F6" });
      }, timeoutMs);
      timer.unref?.();
      this.pendingAcks.set(reqId, { resolve, timer });
    });
  }
  startHeartbeat() {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.closed || !this.ws || this.ws.readyState !== 1) return;
      this.sendRaw({ cmd: "ping", headers: { req_id: makeReqId("ping") } });
    }, 3e4);
    this.pingTimer.unref?.();
  }
  scheduleReconnect(reason) {
    if (this.closed) return;
    this.reconnectAttempt++;
    const delayMs = Math.min(3e4, 3e3 * Math.pow(1.6, Math.min(this.reconnectAttempt - 1, 6)));
    this.setState("reconnecting", `${reason} \xB7 ${Math.round(delayMs / 1e3)}s \u540E\u91CD\u8FDE`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.connectOnce();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }
  async handleJsonFrame(rawText) {
    let frame;
    try {
      frame = JSON.parse(rawText);
    } catch {
      return;
    }
    const reqId = frame?.headers?.req_id || "";
    if (reqId && reqId === this.subReqId) {
      if (Number(frame.errcode) === 0) {
        this.reconnectAttempt = 0;
        this.lastPongAt = Date.now();
        this.setState("connected", "");
        this.log("wecom", "\u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA\u9274\u6743\u8BA2\u9605\u6210\u529F");
        this.startHeartbeat();
      } else {
        const err = `\u8BA4\u8BC1\u5931\u8D25 (errcode=${frame.errcode}: ${frame.errmsg || "\u8BF7\u68C0\u67E5 Bot ID / Secret"})`;
        this.log("wecom", err);
        this.setState("error", err);
        try {
          this.ws?.close();
        } catch {
        }
      }
      return;
    }
    if (!frame.cmd && reqId.startsWith("ping_")) {
      this.lastPongAt = Date.now();
      return;
    }
    if (!frame.cmd && reqId && this.pendingAcks.has(reqId)) {
      const p = this.pendingAcks.get(reqId);
      this.pendingAcks.delete(reqId);
      clearTimeout(p.timer);
      p.resolve(frame);
      return;
    }
    if (frame.cmd === "aibot_event_callback") {
      const evType = frame?.body?.event?.eventtype || frame?.body?.event_type || "";
      if (evType === "disconnected_event") {
        this.log("wecom", "\u68C0\u6D4B\u5230\u540C Bot ID \u5728\u5176\u4ED6\u7AEF\u4E0A\u7EBF\uFF0C\u5F53\u524D\u8FDE\u63A5\u88AB\u670D\u52A1\u7AEF\u65AD\u5F00");
        this.setState("error", "\u540C Bot ID \u5DF2\u5728\u53E6\u4E00\u5904\u5EFA\u7ACB\u8FDE\u63A5\uFF08\u4F01\u5FAE\u667A\u80FD\u673A\u5668\u4EBA\u4EC5\u5141\u8BB8\u5355\u8FDE\u63A5\uFF09");
        this.closed = true;
      } else if (evType === "enter_chat" && reqId) {
        this.sendRaw({
          cmd: "aibot_respond_welcome_msg",
          headers: { req_id: reqId },
          body: {
            msgtype: "text",
            text: { content: "\u4F60\u597D\uFF01\u5DF2\u8FDE\u63A5 AGY Beautify \u8FDC\u7A0B\u6865\u63A5\u3002\u53D1\u9001\u300C\u9879\u76EE\u300D\u6216\u300C\u5BF9\u8BDD\u300D\u6253\u5F00\u4EA4\u4E92\u5361\u7247\u70B9\u9009\u5207\u6362\uFF0C\u53D1\u9001 /help \u67E5\u770B\u5168\u90E8\u6307\u4EE4\u3002" }
          }
        });
      } else if (evType === "template_card_event") {
        const body2 = frame.body || {};
        const evId = body2.eventid || body2.msgid || reqId;
        if (evId && this.dedup.hasOrAdd(`wcard:${evId}`)) return;
        const userId2 = body2.from?.userid || "";
        const chatType2 = body2.chattype === "group" ? "group" : "single";
        const chatId2 = chatType2 === "group" ? body2.chatid || userId2 : userId2;
        const tce = body2.event?.template_card_event || {};
        const eventKey = String(tce.event_key || "").trim();
        const taskId = String(tce.task_id || "").trim();
        const actionValue = decodeWecomActionKey(eventKey);
        try {
          const cardRes = await this.onCardAction?.({
            platform: "wecom",
            eventId: evId,
            userId: userId2,
            chatId: chatId2,
            actionValue,
            eventKey,
            taskId
          });
          if (cardRes?.wecomCard && reqId) {
            const upd = await this.sendWithAck({
              cmd: "aibot_respond_update_msg",
              headers: { req_id: reqId },
              body: {
                response_type: "update_template_card",
                template_card: { ...cardRes.wecomCard, ...taskId ? { task_id: taskId } : {} }
              }
            });
            if (upd && Number(upd.errcode) !== 0 && chatId2 && cardRes.markdown) {
              await this.sendProactive(chatId2, cardRes.markdown, cardRes.title || "");
            }
          } else if (chatId2 && cardRes?.markdown) {
            await this.sendProactive(chatId2, cardRes.markdown, cardRes.title || "", { buttons: cardRes.buttons || [] });
          }
        } catch (err) {
          this.log?.("wecom", `\u5904\u7406\u4F01\u5FAE\u5361\u7247\u70B9\u51FB\u5F02\u5E38: ${err?.message || err}`);
        }
      }
      return;
    }
    if (frame.cmd !== "aibot_msg_callback") return;
    const body = frame.body || {};
    const msgId = body.msgid || reqId;
    if (this.dedup.hasOrAdd(msgId)) return;
    const userId = body.from?.userid || "";
    const chatType = body.chattype === "group" ? "group" : "single";
    const chatId = chatType === "group" ? body.chatid || userId : userId;
    let text = "";
    if (body.msgtype === "text") {
      text = stripMentions(body.text?.content || "");
    } else if (body.msgtype === "voice") {
      text = stripMentions(body.voice?.content || "");
    } else if (body.msgtype === "mixed" && Array.isArray(body.mixed?.msg_item)) {
      text = stripMentions(body.mixed.msg_item.filter((x) => x?.msgtype === "text").map((x) => x.text?.content || "").join(" "));
    }
    if (!text) return;
    const streamId = makeReqId("stream");
    try {
      await this.onInbound?.({
        platform: "wecom",
        msgId,
        userId,
        chatId,
        chatType,
        text,
        reply: async (replyText, { title = "", imageJpeg = null, buttons = [] } = {}) => {
          const md = title ? `### ${title}
${replyText}` : replyText;
          if (Array.isArray(buttons) && buttons.length > 0 && !imageJpeg?.length) {
            const tc = buildWecomButtonCard({ title: title || "AGY Beautify", markdown: replyText, buttons });
            const cardAck = await this.sendWithAck({
              cmd: "aibot_respond_msg",
              headers: { req_id: reqId },
              body: { msgtype: "template_card", template_card: tc }
            });
            if (cardAck && Number(cardAck.errcode) === 0) return;
          }
          const streamBody = {
            id: streamId,
            finish: true,
            content: String(md || "").slice(0, 18e3)
          };
          if (imageJpeg?.length) {
            streamBody.msg_item = [{
              msgtype: "image",
              image: {
                base64: imageJpeg.toString("base64"),
                md5: md5Hex(imageJpeg)
              }
            }];
          }
          const ack = await this.sendWithAck({
            cmd: "aibot_respond_msg",
            headers: { req_id: reqId },
            body: { msgtype: "stream", stream: streamBody }
          });
          if (ack && Number(ack.errcode) !== 0 && chatId) {
            await this.sendProactive(chatId, md);
          }
        }
      });
    } catch (err) {
      this.log?.("wecom", `\u5904\u7406\u4F01\u5FAE\u6D88\u606F\u5F02\u5E38: ${err?.message || err}`);
    }
  }
  async sendProactive(chatid, markdown, title = "", { buttons = [] } = {}) {
    if (!chatid) return { ok: false, error: "\u672A\u7ED1\u5B9A\u4F01\u4E1A\u5FAE\u4FE1\u63A5\u6536\u4F1A\u8BDD\uFF08\u8BF7\u5148\u53D1\u914D\u5BF9\u7801\uFF09" };
    if (this.state !== "connected") return { ok: false, error: "\u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA\u672A\u5728\u7EBF" };
    if (Array.isArray(buttons) && buttons.length > 0) {
      const tc = buildWecomButtonCard({ title: title || "AGY Beautify", markdown, buttons });
      const cardAck = await this.sendWithAck({
        cmd: "aibot_send_msg",
        headers: { req_id: makeReqId("aibot_send_msg") },
        body: {
          chatid,
          msgtype: "template_card",
          template_card: tc
        }
      });
      if (cardAck && Number(cardAck.errcode) === 0) return { ok: true, error: "" };
    }
    const content = (title ? `### ${title}
${markdown}` : markdown).slice(0, 18e3);
    const ack = await this.sendWithAck({
      cmd: "aibot_send_msg",
      headers: { req_id: makeReqId("aibot_send_msg") },
      body: {
        chatid,
        msgtype: "markdown",
        markdown: { content }
      }
    });
    return { ok: Number(ack?.errcode) === 0, error: ack?.errmsg || "" };
  }
}
function createImBridgeManager({
  configDir,
  getSettings,
  updateSettings,
  getActiveTarget,
  getRemoteRuntime,
  onChanged,
  fetchImpl = createDomesticFetch(),
  WebSocketImpl = DirectWebSocket
} = {}) {
  const secretsFile = join(configDir, "im-secrets.json");
  const bindingsFile = join(configDir, "im-bindings.json");
  let secrets = { feishuAppSecret: "", wecomBotSecret: "", webhookUrl: "" };
  let bindings = {
    feishu: { allowedUserIds: [], pushChatId: "", pinnedConvId: "" },
    wecom: { allowedUserIds: [], pushChatId: "", pinnedConvId: "" }
  };
  let pairCode = "";
  let pairExpiresAt = 0;
  let autoClaimUntil = { feishu: 0, wecom: 0 };
  let qrSession = null;
  let qrPollTimer = null;
  let qrSeq = 0;
  let cachedChatQrAppId = "";
  let cachedChatQrSvg = "";
  const lastListedConvs = /* @__PURE__ */ new Map();
  const lastListedProjects = /* @__PURE__ */ new Map();
  const activePickMenu = /* @__PURE__ */ new Map();
  const pendingNewConv = /* @__PURE__ */ new Map();
  const recentTurnNotified = /* @__PURE__ */ new Map();
  let logs = [];
  let lastApprovalNotifiedAt = 0;
  let configSig = "";
  const formatConvBadge = ({ convId = "", title = "", workspace = "" } = {}) => {
    const t = String(title || "").trim() || (convId ? `\u4F1A\u8BDD ${String(convId).slice(0, 8)}` : "\u5F53\u524D\u5BF9\u8BDD");
    const ws = String(workspace || "").trim();
    const sid = convId ? String(convId).slice(0, 8) : "";
    const extra = [ws, sid ? `\`${sid}\`` : ""].filter(Boolean).join(" \xB7 ");
    return extra ? `**${t}**\uFF08${extra}\uFF09` : `**${t}**`;
  };
  const addLog = (source, text) => {
    logs.unshift({ at: Date.now(), source, text: String(text || "").slice(0, 260) });
    if (logs.length > MAX_LOG_ENTRIES) logs = logs.slice(0, MAX_LOG_ENTRIES);
    onChanged?.();
  };
  const loadFiles = () => {
    try {
      if (existsSync(secretsFile)) {
        const s = JSON.parse(readFileSync(secretsFile, "utf8"));
        secrets = {
          feishuAppSecret: String(s?.feishuAppSecret || "").trim(),
          wecomBotSecret: String(s?.wecomBotSecret || "").trim(),
          webhookUrl: String(s?.webhookUrl || "").trim()
        };
      }
    } catch {
    }
    try {
      if (existsSync(bindingsFile)) {
        const b = JSON.parse(readFileSync(bindingsFile, "utf8"));
        bindings = {
          feishu: {
            allowedUserIds: Array.isArray(b?.feishu?.allowedUserIds) ? b.feishu.allowedUserIds.filter(Boolean) : [],
            pushChatId: String(b?.feishu?.pushChatId || "").trim(),
            pinnedConvId: String(b?.feishu?.pinnedConvId || "").trim()
          },
          wecom: {
            allowedUserIds: Array.isArray(b?.wecom?.allowedUserIds) ? b.wecom.allowedUserIds.filter(Boolean) : [],
            pushChatId: String(b?.wecom?.pushChatId || "").trim(),
            pinnedConvId: String(b?.wecom?.pinnedConvId || "").trim()
          }
        };
      }
    } catch {
    }
  };
  const saveSecrets = () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(secretsFile, JSON.stringify(secrets, null, 2), { encoding: "utf8", mode: 384 });
  };
  const saveBindings = () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(bindingsFile, JSON.stringify(bindings, null, 2), { encoding: "utf8", mode: 384 });
  };
  loadFiles();
  const feishu = new FeishuWsBridge({
    onInbound: (msg) => handleInboundMessage(msg),
    onCardAction: (ev) => handleCardAction(ev),
    onStateChange: () => onChanged?.(),
    log: addLog,
    fetchImpl,
    WebSocketImpl
  });
  const wecom = new WeComAiBotBridge({
    onInbound: (msg) => handleInboundMessage(msg),
    onCardAction: (ev) => handleCardAction(ev),
    onStateChange: () => onChanged?.(),
    log: addLog,
    WebSocketImpl
  });
  function generatePairingCode() {
    pairCode = String(1e5 + randomBytes(4).readUInt32BE(0) % 9e5);
    pairExpiresAt = Date.now() + PAIR_TTL_MS;
    addLog("pair", `\u5DF2\u751F\u6210 6 \u4F4D\u914D\u5BF9\u7801 (${pairCode})\uFF0C10 \u5206\u949F\u5185\u6709\u6548`);
    onChanged?.();
    return { code: pairCode, expiresAt: pairExpiresAt };
  }
  function buildFeishuBotAppLink(appId, domain = "feishu") {
    const clean = String(appId || "").trim();
    if (!clean) return { chatUrl: "", chatQrSvg: "" };
    const host = domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
    const chatUrl = `https://${host}/client/bot/open?appId=${encodeURIComponent(clean)}`;
    const cacheKey = `${host}:${clean}`;
    if (cachedChatQrAppId !== cacheKey) {
      cachedChatQrAppId = cacheKey;
      try {
        cachedChatQrSvg = renderQrSvg(chatUrl, { pxSize: 164, quietZone: 3 });
      } catch {
        cachedChatQrSvg = "";
      }
    }
    return { chatUrl, chatQrSvg: cachedChatQrSvg };
  }
  function cancelQrOnboarding({ keepState = false } = {}) {
    qrSeq++;
    if (qrPollTimer) {
      clearTimeout(qrPollTimer);
      qrPollTimer = null;
    }
    if (!keepState) {
      qrSession = null;
      onChanged?.();
    }
  }
  async function startQrOnboarding(platform, { domain = "feishu", pollIntervalMs = 0 } = {}) {
    const plat = platform === "wecom" ? "wecom" : "feishu";
    cancelQrOnboarding({ keepState: true });
    const mySeq = ++qrSeq;
    if (plat === "feishu") {
      let currentDomain = domain === "lark" ? "lark" : "feishu";
      let baseUrl = FEISHU_ACCOUNTS_DOMAINS[currentDomain] || FEISHU_ACCOUNTS_DOMAINS.feishu;
      qrSession = {
        id: mySeq,
        platform: "feishu",
        status: "loading",
        qrUrl: "",
        qrSvg: "",
        qrPageUrl: "",
        userCode: "",
        chatUrl: "",
        chatQrSvg: "",
        message: "\u6B63\u5728\u5411\u98DE\u4E66\u5F00\u653E\u5E73\u53F0\u7533\u8BF7\u626B\u7801\u6388\u6743\u4E8C\u7EF4\u7801...",
        startedAt: Date.now(),
        expiresAt: Date.now() + 3e5
      };
      onChanged?.();
      try {
        const initRes = await fetchImpl(`${baseUrl}/oauth/v1/app/registration`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ action: "init" }).toString(),
          signal: AbortSignal.timeout(12e3)
        });
        const initData = await initRes.json().catch(() => ({}));
        if (!initRes.ok || !Array.isArray(initData?.supported_auth_methods) || !initData.supported_auth_methods.includes("client_secret")) {
          throw new Error(initData?.error_description || initData?.msg || "\u98DE\u4E66\u626B\u7801\u6CE8\u518C\u63A5\u53E3\u6682\u4E0D\u53EF\u7528");
        }
        const beginRes = await fetchImpl(`${baseUrl}/oauth/v1/app/registration`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            action: "begin",
            archetype: "PersonalAgent",
            auth_method: "client_secret",
            request_user_info: "open_id"
          }).toString(),
          signal: AbortSignal.timeout(12e3)
        });
        const beginData = await beginRes.json().catch(() => ({}));
        if (!beginRes.ok || !beginData?.device_code || !beginData?.verification_uri_complete) {
          throw new Error(beginData?.error_description || beginData?.msg || "\u83B7\u53D6\u98DE\u4E66\u626B\u7801\u4E8C\u7EF4\u7801\u5931\u8D25");
        }
        if (mySeq !== qrSeq) return { ok: false, error: "\u5DF2\u53D6\u6D88" };
        const qrUrlObj = new URL(beginData.verification_uri_complete);
        qrUrlObj.searchParams.set("from", "onboard");
        const qrUrl = qrUrlObj.toString();
        const qrSvg = renderQrSvg(qrUrl, { pxSize: 196, quietZone: 4 });
        const ttlSec = Math.min(900, Math.max(60, Number(beginData.expires_in) || 300));
        let intervalMs = pollIntervalMs > 0 ? pollIntervalMs : Math.max(2e3, (Number(beginData.interval) || 5) * 1e3);
        const deviceCode = String(beginData.device_code);
        qrSession = {
          id: mySeq,
          platform: "feishu",
          status: "waiting",
          qrUrl,
          qrSvg,
          qrPageUrl: qrUrl,
          userCode: String(beginData.user_code || ""),
          chatUrl: "",
          chatQrSvg: "",
          message: "\u8BF7\u7528\u624B\u673A\u98DE\u4E66\u300C\u626B\u4E00\u626B\u300D\u626B\u63CF\u4E0A\u65B9\u4E8C\u7EF4\u7801\uFF0C\u5E76\u5728\u624B\u673A\u4E0A\u786E\u8BA4\u521B\u5EFA/\u7ED1\u5B9A\u4E2A\u4EBA\u673A\u5668\u4EBA",
          startedAt: Date.now(),
          expiresAt: Date.now() + ttlSec * 1e3
        };
        addLog("feishu", "\u5DF2\u751F\u6210\u98DE\u4E66\u626B\u7801\u4E00\u952E\u7ED1\u5B9A\u4E8C\u7EF4\u7801\uFF0C\u7B49\u5F85\u624B\u673A\u786E\u8BA4...");
        onChanged?.();
        const schedulePoll = (delay) => {
          qrPollTimer = setTimeout(async () => {
            if (mySeq !== qrSeq || !qrSession) return;
            if (Date.now() > qrSession.expiresAt) {
              qrSession = { ...qrSession, status: "expired", message: "\u4E8C\u7EF4\u7801\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u70B9\u51FB\u300C\u98DE\u4E66\u626B\u7801\u4E00\u952E\u7ED1\u5B9A\u300D" };
              onChanged?.();
              return;
            }
            try {
              const pRes = await fetchImpl(`${baseUrl}/oauth/v1/app/registration`, {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ action: "poll", device_code: deviceCode }).toString(),
                signal: AbortSignal.timeout(12e3)
              });
              const pData = await pRes.json().catch(() => ({}));
              if (mySeq !== qrSeq) return;
              if (pData?.user_info?.tenant_brand === "lark" && currentDomain !== "lark") {
                currentDomain = "lark";
                baseUrl = FEISHU_ACCOUNTS_DOMAINS.lark;
                addLog("feishu", "\u68C0\u6D4B\u5230\u56FD\u9645\u7248 Lark \u79DF\u6237\uFF0C\u81EA\u52A8\u5207\u6362 Lark \u57DF\u540D\u7EE7\u7EED\u8F6E\u8BE2...");
                schedulePoll(500);
                return;
              }
              if (pData?.client_id && pData?.client_secret) {
                const appId = String(pData.client_id).trim();
                const appSecret = String(pData.client_secret).trim();
                const openId = String(pData.user_info?.open_id || "").trim();
                const nextSettings = updateSettings?.({
                  imBridgeEnabled: true,
                  imFeishuEnabled: true,
                  imFeishuAppId: appId,
                  imFeishuDomain: currentDomain
                }) || {
                  ...getSettings?.() || {},
                  imBridgeEnabled: true,
                  imFeishuEnabled: true,
                  imFeishuAppId: appId,
                  imFeishuDomain: currentDomain
                };
                secrets.feishuAppSecret = appSecret;
                saveSecrets();
                if (openId) {
                  if (!bindings.feishu.allowedUserIds.includes(openId)) bindings.feishu.allowedUserIds.push(openId);
                  if (!bindings.feishu.pushChatId) bindings.feishu.pushChatId = openId;
                  saveBindings();
                }
                syncFromSettings(nextSettings, { force: true });
                const { chatUrl, chatQrSvg } = buildFeishuBotAppLink(appId, currentDomain);
                qrSession = {
                  ...qrSession,
                  status: "success",
                  chatUrl,
                  chatQrSvg,
                  message: openId ? "\u2705 \u98DE\u4E66\u626B\u7801\u7ED1\u5B9A\u6210\u529F\uFF01\u5DF2\u81EA\u52A8\u8FDE\u7EBF\u5E76\u7ED1\u5B9A\u4F60\u7684\u672C\u4EBA\u8D26\u53F7\uFF0C\u626B\u7801\u4E0B\u65B9\u4E8C\u7EF4\u7801\u5373\u53EF\u76F4\u63A5\u548C\u673A\u5668\u4EBA\u5BF9\u8BDD\u3002" : "\u2705 \u98DE\u4E66\u626B\u7801\u7ED1\u5B9A\u6210\u529F\uFF01\u673A\u5668\u4EBA\u5DF2\u81EA\u52A8\u8FDE\u7EBF\uFF0C\u8BF7\u751F\u6210 6 \u4F4D\u914D\u5BF9\u7801\u6216\u7ED9\u673A\u5668\u4EBA\u53D1\u6D88\u606F\u786E\u8BA4\u8EAB\u4EFD\u3002"
                };
                addLog("feishu", `\u626B\u7801\u4E00\u952E\u7ED1\u5B9A\u6210\u529F\uFF01App ID=${appId}${openId ? " \xB7 \u5DF2\u81EA\u52A8\u7ED1\u5B9A\u672C\u4EBA\u8D26\u53F7" : ""}`);
                onChanged?.();
                return;
              }
              const errCode = String(pData?.error || "");
              if (errCode === "slow_down") {
                intervalMs += 5e3;
                schedulePoll(intervalMs);
                return;
              }
              if (errCode === "access_denied") {
                qrSession = { ...qrSession, status: "error", message: "\u624B\u673A\u7AEF\u53D6\u6D88\u4E86\u672C\u6B21\u6388\u6743\uFF0C\u8BF7\u91CD\u65B0\u70B9\u51FB\u626B\u7801\u7ED1\u5B9A" };
                onChanged?.();
                return;
              }
              if (errCode === "expired_token") {
                qrSession = { ...qrSession, status: "expired", message: "\u4E8C\u7EF4\u7801\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u70B9\u51FB\u626B\u7801\u7ED1\u5B9A" };
                onChanged?.();
                return;
              }
              schedulePoll(intervalMs);
            } catch {
              schedulePoll(intervalMs);
            }
          }, delay);
          qrPollTimer.unref?.();
        };
        schedulePoll(intervalMs);
        return { ok: true, imBridge: getSnapshot() };
      } catch (err) {
        qrSession = {
          ...qrSession,
          status: "error",
          message: `\u83B7\u53D6\u98DE\u4E66\u4E8C\u7EF4\u7801\u5931\u8D25\uFF1A${err.message}`
        };
        addLog("feishu", `\u83B7\u53D6\u98DE\u4E66\u626B\u7801\u4E8C\u7EF4\u7801\u5931\u8D25: ${err.message}`);
        onChanged?.();
        return { ok: false, error: err.message, imBridge: getSnapshot() };
      }
    }
    qrSession = {
      id: mySeq,
      platform: "wecom",
      status: "loading",
      qrUrl: "",
      qrSvg: "",
      qrPageUrl: "",
      userCode: "",
      chatUrl: "",
      chatQrSvg: "",
      message: "\u6B63\u5728\u5411\u4F01\u4E1A\u5FAE\u4FE1\u7533\u8BF7\u667A\u80FD\u673A\u5668\u4EBA\u626B\u7801\u7ED1\u5B9A\u4E8C\u7EF4\u7801...",
      startedAt: Date.now(),
      expiresAt: Date.now() + 3e5
    };
    onChanged?.();
    try {
      const platCode = osPlatform() === "darwin" ? 1 : osPlatform() === "win32" ? 2 : osPlatform() === "linux" ? 3 : 0;
      const genUrl = `${WECOM_QR_GENERATE_BASE}?source=wecom-cli&plat=${platCode}`;
      const genRes = await fetchImpl(genUrl, { signal: AbortSignal.timeout(12e3) });
      const genData = await genRes.json().catch(() => ({}));
      const scode = String(genData?.data?.scode || "").trim();
      const authUrl = String(genData?.data?.auth_url || "").trim();
      if (!genRes.ok || !scode || !authUrl) {
        throw new Error(genData?.errmsg || `\u4F01\u4E1A\u5FAE\u4FE1\u4E8C\u7EF4\u7801\u7533\u8BF7\u5931\u8D25 (${genRes.status})`);
      }
      if (mySeq !== qrSeq) return { ok: false, error: "\u5DF2\u53D6\u6D88" };
      const qrSvg = renderQrSvg(authUrl, { pxSize: 196, quietZone: 4 });
      const qrPageUrl = `${WECOM_QR_PAGE_BASE}?source=wecom-cli&scode=${encodeURIComponent(scode)}`;
      const intervalMs = pollIntervalMs > 0 ? pollIntervalMs : 3e3;
      qrSession = {
        id: mySeq,
        platform: "wecom",
        status: "waiting",
        qrUrl: authUrl,
        qrSvg,
        qrPageUrl,
        userCode: "",
        chatUrl: "",
        chatQrSvg: "",
        message: "\u8BF7\u7528\u624B\u673A\u4F01\u4E1A\u5FAE\u4FE1\u300C\u626B\u4E00\u626B\u300D\u626B\u63CF\u4E0A\u65B9\u4E8C\u7EF4\u7801\uFF0C\u786E\u8BA4\u4E00\u952E\u521B\u5EFA/\u7ED1\u5B9A\u667A\u80FD\u673A\u5668\u4EBA",
        startedAt: Date.now(),
        expiresAt: Date.now() + 3e5
      };
      addLog("wecom", "\u5DF2\u751F\u6210\u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA\u626B\u7801\u4E8C\u7EF4\u7801\uFF0C\u7B49\u5F85\u624B\u673A\u786E\u8BA4...");
      onChanged?.();
      const scheduleWecomPoll = (delay) => {
        qrPollTimer = setTimeout(async () => {
          if (mySeq !== qrSeq || !qrSession) return;
          if (Date.now() > qrSession.expiresAt) {
            qrSession = { ...qrSession, status: "expired", message: "\u4E8C\u7EF4\u7801\u5DF2\u8D85\u65F6\uFF085 \u5206\u949F\uFF09\uFF0C\u8BF7\u91CD\u65B0\u70B9\u51FB\u300C\u4F01\u5FAE\u626B\u7801\u4E00\u952E\u7ED1\u5B9A\u300D" };
            onChanged?.();
            return;
          }
          try {
            const qRes = await fetchImpl(`${WECOM_QR_QUERY_BASE}?scode=${encodeURIComponent(scode)}`, {
              signal: AbortSignal.timeout(1e4)
            });
            const qData = await qRes.json().catch(() => ({}));
            if (mySeq !== qrSeq) return;
            const st = String(qData?.data?.status || "");
            if (st === "success") {
              const botId = String(qData?.data?.bot_info?.botid || "").trim();
              const botSecret = String(qData?.data?.bot_info?.secret || "").trim();
              if (!botId || !botSecret) {
                qrSession = { ...qrSession, status: "error", message: "\u626B\u7801\u6210\u529F\u4F46\u672A\u8FD4\u56DE Bot ID / Secret\uFF0C\u8BF7\u91CD\u8BD5" };
                onChanged?.();
                return;
              }
              const nextSettings = updateSettings?.({
                imBridgeEnabled: true,
                imWecomEnabled: true,
                imWecomBotId: botId
              }) || {
                ...getSettings?.() || {},
                imBridgeEnabled: true,
                imWecomEnabled: true,
                imWecomBotId: botId
              };
              secrets.wecomBotSecret = botSecret;
              saveSecrets();
              if (!bindings.wecom.allowedUserIds.length) {
                autoClaimUntil.wecom = Date.now() + WECOM_AUTO_CLAIM_TTL_MS;
              }
              syncFromSettings(nextSettings, { force: true });
              qrSession = {
                ...qrSession,
                status: "success",
                message: bindings.wecom.allowedUserIds.length ? "\u2705 \u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA\u5DF2\u521B\u5EFA\u5E76\u81EA\u52A8\u8FDE\u7EBF\uFF01\u76F4\u63A5\u53D1\u6D88\u606F\u5373\u53EF\u9065\u63A7\u3002" : "\u2705 \u4F01\u4E1A\u5FAE\u4FE1\u667A\u80FD\u673A\u5668\u4EBA\u5DF2\u521B\u5EFA\u5E76\u81EA\u52A8\u8FDE\u7EBF\uFF01\u8BF7\u5728 5 \u5206\u949F\u5185\u6253\u5F00\u4F01\u5FAE\u7ED9\u5B83\u53D1\u7B2C\u4E00\u6761\u6D88\u606F\uFF08\u5982\u201C\u4F60\u597D\u201D\uFF09\uFF0C\u5373\u53EF\u81EA\u52A8\u8BA4\u4E3B\u7ED1\u5B9A\u3002"
              };
              addLog("wecom", `\u626B\u7801\u4E00\u952E\u7ED1\u5B9A\u6210\u529F\uFF01Bot ID=${botId} \xB7 \u5DF2\u5F00\u542F 5 \u5206\u949F\u9996\u6B21\u5BF9\u8BDD\u81EA\u52A8\u8BA4\u4E3B\u7A97\u53E3`);
              onChanged?.();
              return;
            }
            if (st === "expired" || st === "cancel") {
              qrSession = { ...qrSession, status: "expired", message: "\u626B\u7801\u5DF2\u53D6\u6D88\u6216\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u70B9\u51FB\u7ED1\u5B9A" };
              onChanged?.();
              return;
            }
            scheduleWecomPoll(intervalMs);
          } catch {
            scheduleWecomPoll(intervalMs);
          }
        }, delay);
        qrPollTimer.unref?.();
      };
      scheduleWecomPoll(intervalMs);
      return { ok: true, imBridge: getSnapshot() };
    } catch (err) {
      qrSession = {
        ...qrSession,
        status: "error",
        message: `\u83B7\u53D6\u4F01\u4E1A\u5FAE\u4FE1\u4E8C\u7EF4\u7801\u5931\u8D25\uFF1A${err.message}`
      };
      addLog("wecom", `\u83B7\u53D6\u4F01\u4E1A\u5FAE\u4FE1\u626B\u7801\u4E8C\u7EF4\u7801\u5931\u8D25: ${err.message}`);
      onChanged?.();
      return { ok: false, error: err.message, imBridge: getSnapshot() };
    }
  }
  function clearBindings(platform = "all") {
    if (platform === "feishu" || platform === "all") {
      bindings.feishu = { allowedUserIds: [], pushChatId: "", pinnedConvId: "" };
      autoClaimUntil.feishu = 0;
      pendingNewConv.delete("feishu");
    }
    if (platform === "wecom" || platform === "all") {
      bindings.wecom = { allowedUserIds: [], pushChatId: "", pinnedConvId: "" };
      autoClaimUntil.wecom = 0;
      pendingNewConv.delete("wecom");
    }
    saveBindings();
    addLog("pair", `\u5DF2\u6E05\u7A7A ${platform === "all" ? "\u5168\u90E8" : platform} \u7ED1\u5B9A\u767D\u540D\u5355`);
    onChanged?.();
  }
  function setPinnedConversation(platform = "all", convId = "") {
    const cid = String(convId || "").trim();
    if (platform === "feishu" || platform === "all") {
      bindings.feishu.pinnedConvId = cid;
      pendingNewConv.delete("feishu");
    }
    if (platform === "wecom" || platform === "all") {
      bindings.wecom.pinnedConvId = cid;
      pendingNewConv.delete("wecom");
    }
    saveBindings();
    addLog(platform === "all" ? "route" : platform, cid ? `\u5DF2\u540E\u53F0\u9759\u9ED8\u9501\u5B9A\u5BF9\u8BDD ${cid.slice(0, 8)}` : "\u5DF2\u53D6\u6D88\u540E\u53F0\u9501\u5B9A\uFF0C\u6062\u590D\u8DDF\u968F\u684C\u9762\u5F53\u524D\u5BF9\u8BDD");
    onChanged?.();
  }
  function updateSecrets(patch = {}) {
    if (typeof patch.feishuAppSecret === "string") secrets.feishuAppSecret = patch.feishuAppSecret.trim();
    if (typeof patch.wecomBotSecret === "string") secrets.wecomBotSecret = patch.wecomBotSecret.trim();
    if (typeof patch.webhookUrl === "string") secrets.webhookUrl = patch.webhookUrl.trim();
    saveSecrets();
    syncFromSettings(getSettings?.() || {}, { force: true });
    onChanged?.();
    return getSnapshot();
  }
  function syncFromSettings(s = {}, { force = false } = {}) {
    const modOn = Boolean(s.imBridgeEnabled);
    const fOn = modOn && Boolean(s.imFeishuEnabled) && Boolean(String(s.imFeishuAppId || "").trim()) && Boolean(secrets.feishuAppSecret);
    const wOn = modOn && Boolean(s.imWecomEnabled) && Boolean(String(s.imWecomBotId || "").trim()) && Boolean(secrets.wecomBotSecret);
    const nextSig = JSON.stringify({
      fOn,
      fId: s.imFeishuAppId || "",
      fSec: secrets.feishuAppSecret ? md5Hex(Buffer.from(secrets.feishuAppSecret)) : "",
      fDom: s.imFeishuDomain || "feishu",
      wOn,
      wId: s.imWecomBotId || "",
      wSec: secrets.wecomBotSecret ? md5Hex(Buffer.from(secrets.wecomBotSecret)) : "",
      wUrl: s.imWecomWsUrl || WECOM_DEFAULT_WS_URL
    });
    if (!force && nextSig === configSig) return;
    configSig = nextSig;
    if (fOn) {
      feishu.start({ appId: s.imFeishuAppId, appSecret: secrets.feishuAppSecret, domain: s.imFeishuDomain || "feishu" });
    } else if (feishu.state !== "disconnected") {
      feishu.stop();
    }
    if (wOn) {
      wecom.start({ botId: s.imWecomBotId, secret: secrets.wecomBotSecret, wsUrl: s.imWecomWsUrl || WECOM_DEFAULT_WS_URL });
    } else if (wecom.state !== "disconnected") {
      wecom.stop();
    }
  }
  const QUICK_NAV_BUTTONS = [
    { label: "\u{1F4C2} \u5207\u6362\u9879\u76EE", kind: "default", value: { act: "show_projects" } },
    { label: "\u{1F4AC} \u5207\u6362\u5BF9\u8BDD", kind: "default", value: { act: "show_convs" } },
    { label: "\u{1F4CA} \u8FD0\u884C\u72B6\u6001", kind: "default", value: { act: "show_status" } }
  ];
  async function buildProjectsCardSpec(platform, rt) {
    const b = bindings[platform] || bindings.feishu;
    if (typeof rt.listProjects !== "function") {
      return await buildConvsCardSpec(platform, rt);
    }
    const res = await rt.listProjects({ pinnedConvId: b.pinnedConvId || "" });
    const projects = Array.isArray(res?.projects) ? res.projects : [];
    lastListedProjects.set(platform, projects);
    activePickMenu.set(platform, { kind: "projects", items: projects, expiresAt: Date.now() + 3 * 6e4 });
    if (!projects.length) {
      return {
        title: "\u{1F4C2} Antigravity \u9879\u76EE\u5217\u8868",
        markdown: "\u6682\u672A\u626B\u63CF\u5230 Antigravity \u9879\u76EE\uFF0C\u53EF\u76F4\u63A5\u53D1 `/new \u4F60\u7684\u9700\u6C42` \u5728\u540E\u53F0\u9759\u9ED8\u65B0\u5EFA\u5BF9\u8BDD\u3002",
        buttons: [{ label: "\u2728 \u65B0\u5EFA\u5BF9\u8BDD", kind: "primary", value: { act: "new_in_project", pid: "", pname: "\u5168\u5C40\u5BF9\u8BDD" } }]
      };
    }
    const modeTag = b.pinnedConvId ? "\u{1F507} \u540E\u53F0\u9759\u9ED8\u9501\u5B9A\uFF08\u4E0D\u5F71\u54CD\u684C\u9762\uFF09" : "\u{1F5A5}\uFE0F \u9ED8\u8BA4\u8DDF\u968F\u684C\u9762\uFF08\u9759\u9ED8\u6295\u9012\uFF09";
    const activeLine = res?.active?.convId ? `\u{1F3AF} **\u5F53\u524D\u8FDE\u63A5**\uFF1A${formatConvBadge(res.active)}
\u{1F4E1} **\u6A21\u5F0F**\uFF1A${modeTag}

` : "";
    const rows = projects.map((p, idx) => {
      const icon = p.isGlobal ? "\u{1F310}" : "\u{1F4C2}";
      const curMark = p.isCurrent ? "\u{1F449} " : "";
      const runTag = p.runningCount > 0 ? ` \xB7 \u26A1${p.runningCount}\u8FD0\u884C\u4E2D` : "";
      const sample = p.latestConvTitle ? ` \xB7 \u6700\u8FD1\uFF1A${p.latestConvTitle.slice(0, 22)}` : "";
      return `${curMark}**${idx + 1}.** ${icon} **${p.name}**\uFF08${p.convCount} \u4E2A\u5BF9\u8BDD${runTag}${sample}\uFF09`;
    });
    const projBtns = projects.slice(0, 6).map((p, idx) => ({
      label: `${idx + 1}. ${p.isGlobal ? "\u{1F310}" : "\u{1F4C2}"} ${p.name}`.slice(0, 20),
      kind: p.isCurrent ? "primary" : "default",
      value: { act: "pick_project", pid: p.projectId }
    }));
    const footerBtns = [
      { label: "\u{1F4AC} \u5168\u90E8\u5BF9\u8BDD", kind: "default", value: { act: "show_convs" } },
      ...b.pinnedConvId ? [{ label: "\u{1F513} \u8DDF\u968F\u684C\u9762", kind: "default", value: { act: "use_auto" } }] : []
    ];
    return {
      title: `\u{1F4C2} \u9009\u62E9 Antigravity \u9879\u76EE (${projects.length})`,
      markdown: `${activeLine}${rows.join("\n")}

\u{1F4A1} \u76F4\u63A5**\u70B9\u51FB\u4E0B\u65B9\u9879\u76EE\u6309\u94AE**\u5C55\u5F00\u8BE5\u9879\u76EE\u5BF9\u8BDD\u6216\u65B0\u5EFA\u5BF9\u8BDD\uFF1B\u4E5F\u53EF\u76F4\u63A5\u56DE\u590D\u5E8F\u53F7 \`1\`\u2013\`${projects.length}\`\u3002`,
      buttons: [...projBtns, ...footerBtns]
    };
  }
  async function buildProjectDetailCardSpec(platform, rt, projectId) {
    const b = bindings[platform] || bindings.feishu;
    const pid = String(projectId || "").trim() || "outside-of-project";
    let projList = lastListedProjects.get(platform);
    if (!Array.isArray(projList) || !projList.length) {
      const pr = typeof rt.listProjects === "function" ? await rt.listProjects({ pinnedConvId: b.pinnedConvId || "" }) : null;
      projList = Array.isArray(pr?.projects) ? pr.projects : [];
      lastListedProjects.set(platform, projList);
    }
    const proj = projList.find((p) => p.projectId === pid || p.projectId.startsWith(pid)) || {
      projectId: pid,
      isGlobal: pid === "outside-of-project",
      name: pid === "outside-of-project" ? "\u5168\u5C40\u5BF9\u8BDD" : `\u9879\u76EE ${pid.slice(0, 8)}`,
      pathHint: ""
    };
    const resolvedPid = proj.projectId;
    const res = typeof rt.listConversations === "function" ? await rt.listConversations({ pinnedConvId: b.pinnedConvId || "", projectId: resolvedPid }) : { conversations: proj.conversations || [] };
    const convs = Array.isArray(res?.conversations) ? res.conversations : [];
    lastListedConvs.set(platform, convs);
    activePickMenu.set(platform, {
      kind: "project_convs",
      projectId: resolvedPid,
      projectName: proj.name,
      items: convs,
      expiresAt: Date.now() + 3 * 6e4
    });
    const pathLine = proj.pathHint ? `\u{1F4C1} **\u5DE5\u4F5C\u533A**\uFF1A\`${proj.pathHint}\`

` : "";
    const rows = convs.length ? convs.map((c, idx) => {
      const mark = c.isPinned ? "\u{1F507}\u{1F449} " : c.isActive ? "\u{1F449} " : "";
      const runTag = c.running ? " \xB7 \u26A1\u8FD0\u884C\u4E2D" : "";
      return `${mark}**${idx + 1}.** ${c.title}\uFF08\`${c.shortId || c.id.slice(0, 8)}\`${runTag}\uFF09`;
    }).join("\n") : "\u8BE5\u9879\u76EE\u4E0B\u6682\u65E0\u6700\u8FD1\u5BF9\u8BDD\uFF0C\u53EF\u76F4\u63A5\u70B9\u51FB\u4E0B\u65B9\u6309\u94AE\u5728\u6B64\u9879\u76EE\u65B0\u5EFA\u540E\u53F0\u5BF9\u8BDD\u3002";
    const convBtns = convs.slice(0, 4).map((c, idx) => ({
      label: `${idx + 1}. ${c.title}`.slice(0, 18),
      kind: c.isPinned ? "primary" : "default",
      value: { act: "pick_conv", cid: c.id }
    }));
    const actionBtns = [
      { label: "\u2728 \u5728\u6B64\u9879\u76EE\u65B0\u5EFA\u5BF9\u8BDD", kind: "primary", value: { act: "new_in_project", pid: resolvedPid, pname: proj.name } },
      { label: "\u2B05\uFE0F \u8FD4\u56DE\u9879\u76EE\u5217\u8868", kind: "default", value: { act: "show_projects" } },
      ...b.pinnedConvId ? [{ label: "\u{1F513} \u8DDF\u968F\u684C\u9762", kind: "default", value: { act: "use_auto" } }] : []
    ];
    return {
      title: `${proj.isGlobal ? "\u{1F310}" : "\u{1F4C2}"} ${proj.name} (${convs.length} \u4E2A\u5BF9\u8BDD)`,
      markdown: `${pathLine}${rows}

\u{1F4A1} \u70B9\u51FB\u5BF9\u8BDD\u6309\u94AE\u5373\u53EF**\u540E\u53F0\u9759\u9ED8\u9501\u5B9A**\uFF08\u4E0D\u5207\u7535\u8111\u684C\u9762\uFF09\uFF0C\u6216\u70B9\u300C\u5728\u6B64\u9879\u76EE\u65B0\u5EFA\u5BF9\u8BDD\u300D\uFF1B\u4E5F\u53EF\u76F4\u63A5\u56DE\u590D\u5E8F\u53F7 \`1\`\u2013\`${Math.max(1, convs.length)}\`\u3002`,
      buttons: [...convBtns, ...actionBtns]
    };
  }
  async function buildConvsCardSpec(platform, rt) {
    const b = bindings[platform] || bindings.feishu;
    const res = await rt.listConversations({ pinnedConvId: b.pinnedConvId || "" });
    const convs = Array.isArray(res?.conversations) ? res.conversations : [];
    lastListedConvs.set(platform, convs);
    activePickMenu.set(platform, { kind: "convs", items: convs, expiresAt: Date.now() + 3 * 6e4 });
    if (!convs.length) {
      return {
        title: "\u{1F4AC} Antigravity \u5BF9\u8BDD\u5217\u8868",
        markdown: "\u6682\u672A\u626B\u63CF\u5230 Antigravity \u5BF9\u8BDD\u8BB0\u5F55\uFF0C\u53D1 `/new \u4F60\u7684\u9700\u6C42` \u53EF\u76F4\u63A5\u5728\u540E\u53F0\u9759\u9ED8\u65B0\u5EFA\u5BF9\u8BDD\u3002",
        buttons: [{ label: "\u2728 \u65B0\u5EFA\u5BF9\u8BDD", kind: "primary", value: { act: "new_in_project", pid: "", pname: "\u5168\u5C40\u5BF9\u8BDD" } }]
      };
    }
    const modeTag = b.pinnedConvId ? "\u{1F507} \u540E\u53F0\u9759\u9ED8\u9501\u5B9A\uFF08\u4E0D\u5F71\u54CD\u684C\u9762\uFF09" : "\u{1F5A5}\uFE0F \u9ED8\u8BA4\u8DDF\u968F\u684C\u9762\uFF08\u9759\u9ED8\u6295\u9012\uFF09";
    const activeLine = res?.active?.convId ? `\u{1F3AF} **\u5F53\u524D\u8FDE\u63A5**\uFF1A${formatConvBadge(res.active)}
\u{1F4E1} **\u6A21\u5F0F**\uFF1A${modeTag}

` : "";
    const rows = convs.map((c, idx) => {
      const mark = c.isPinned ? "\u{1F507}\u{1F449} " : c.isActive ? "\u{1F449} " : "";
      const tags = [];
      if (c.isDesktopActive && b.pinnedConvId && !c.isPinned) tags.push("\u{1F5A5}\uFE0F\u684C\u9762\u6253\u5F00\u4E2D");
      if (c.running) tags.push("\u26A1\u8FD0\u884C\u4E2D");
      const extra = tags.length ? ` \xB7 ${tags.join(" \xB7 ")}` : "";
      return `${mark}**${idx + 1}.** ${c.title}\uFF08${c.workspace || "\u5168\u5C40\u5BF9\u8BDD"} \xB7 \`${c.shortId || c.id.slice(0, 8)}\`${extra}\uFF09`;
    });
    const convBtns = convs.slice(0, 6).map((c, idx) => ({
      label: `${idx + 1}. ${c.title}`.slice(0, 18),
      kind: c.isPinned ? "primary" : "default",
      value: { act: "pick_conv", cid: c.id }
    }));
    const footerBtns = [
      { label: "\u{1F4C2} \u6309\u9879\u76EE\u9009", kind: "default", value: { act: "show_projects" } },
      { label: "\u2728 \u65B0\u5EFA\u5BF9\u8BDD", kind: "default", value: { act: "new_in_project", pid: "", pname: "\u5168\u5C40\u5BF9\u8BDD" } },
      ...b.pinnedConvId ? [{ label: "\u{1F513} \u8DDF\u968F\u684C\u9762", kind: "default", value: { act: "use_auto" } }] : []
    ];
    return {
      title: `\u{1F4AC} Antigravity \u5BF9\u8BDD\u5217\u8868 (${convs.length})`,
      markdown: `${activeLine}${rows.join("\n")}

\u{1F4A1} \u76F4\u63A5**\u70B9\u51FB\u4E0B\u65B9\u6309\u94AE**\u6216\u56DE\u590D\u5E8F\u53F7 \`1\`\u2013\`${convs.length}\` \u5373\u53EF**\u540E\u53F0\u9759\u9ED8\u9501\u5B9A**\uFF08\u4E0D\u5207\u7535\u8111\u754C\u9762\uFF09\uFF1B\u70B9\u300C\u6309\u9879\u76EE\u9009\u300D\u53EF\u6309\u5DE5\u4F5C\u533A\u6D4F\u89C8\u5E76\u65B0\u5EFA\u3002`,
      buttons: [...convBtns, ...footerBtns]
    };
  }
  async function pinConversationAndBuildSpec(platform, rt, targetId, hint = null) {
    const b = bindings[platform] || bindings.feishu;
    b.pinnedConvId = targetId;
    pendingNewConv.delete(platform);
    activePickMenu.delete(platform);
    saveBindings();
    onChanged?.();
    const resolved = typeof rt.resolveConversation === "function" ? await rt.resolveConversation(targetId).catch(() => null) : null;
    const title = resolved?.title || hint?.title || "";
    const workspace = resolved?.workspace || hint?.workspace || "";
    const labelMd = formatConvBadge({ convId: targetId, title, workspace });
    addLog(platform, `\u5DF2\u540E\u53F0\u9759\u9ED8\u9501\u5B9A\u5BF9\u8BDD ${title || targetId.slice(0, 8)}`);
    return {
      toastText: `\u{1F507} \u5DF2\u540E\u53F0\u9501\u5B9A\uFF1A${(title || targetId.slice(0, 8)).slice(0, 20)}`,
      title: "\u2705 \u5DF2\u540E\u53F0\u9759\u9ED8\u5207\u6362\u5BF9\u8BDD",
      markdown: `\u{1F507} **\u5DF2\u5728\u540E\u53F0\u9759\u9ED8\u9501\u5B9A\u76EE\u6807\u5BF9\u8BDD**\uFF08\u7535\u8111\u684C\u9762\u4FDD\u6301\u5F53\u524D\u753B\u9762\u4E0D\u53D8\uFF09

\u{1F4CC} \u5F53\u524D\u8FDE\u7EBF\uFF1A${labelMd}

\u63A5\u4E0B\u6765\u76F4\u63A5\u53D1\u6587\u5B57\u4F1A\u9759\u9ED8\u6295\u9012\u7ED9\u8BE5\u5BF9\u8BDD\u5728\u540E\u53F0\u6267\u884C\uFF0C\u5B8C\u6210\u540E\u81EA\u52A8\u63A8\u9001\u56DE\u590D\u7ED9\u4F60\u3002`,
      buttons: [
        { label: "\u{1F4C2} \u6362\u9879\u76EE", kind: "default", value: { act: "show_projects" } },
        { label: "\u{1F5A5}\uFE0F \u684C\u9762\u6253\u5F00", kind: "default", value: { act: "open_desktop" } },
        { label: "\u{1F513} \u8DDF\u968F\u684C\u9762", kind: "default", value: { act: "use_auto" } }
      ]
    };
  }
  async function handleCardAction({ platform = "feishu", userId = "", chatId = "", actionValue = {} } = {}) {
    const b = bindings[platform];
    if (!b) return { toast: { type: "error", content: "\u672A\u77E5\u5E73\u53F0" } };
    if (b.allowedUserIds.length > 0 && userId && !b.allowedUserIds.includes(userId)) {
      return { toast: { type: "warning", content: "\u65E0\u6743\u64CD\u4F5C\uFF1A\u4EC5\u9650\u5DF2\u914D\u5BF9\u7684\u673A\u4E3B\u70B9\u51FB" } };
    }
    if (chatId && b.pushChatId !== chatId) {
      b.pushChatId = chatId;
      saveBindings();
    }
    const rt = getRemoteRuntime?.();
    if (!rt) {
      return { toast: { type: "error", content: "Sidecar \u9065\u63A7\u6865\u63A5\u5C1A\u672A\u5C31\u7EEA" } };
    }
    const val = actionValue && typeof actionValue === "object" ? actionValue : {};
    const act = String(val.act || "").trim();
    const packCard = (spec, toastType = "success", toastMsg = "") => ({
      toast: toastMsg ? { type: toastType, content: toastMsg } : void 0,
      title: spec.title,
      markdown: spec.markdown,
      buttons: spec.buttons || [],
      feishuCard: buildFeishuInteractiveCard(spec),
      wecomCard: buildWecomButtonCard(spec),
      fallbackChatId: b.pushChatId || ""
    });
    if (act === "show_projects") {
      const spec = await buildProjectsCardSpec(platform, rt);
      return packCard(spec, "info", "\u5DF2\u52A0\u8F7D\u9879\u76EE\u5217\u8868");
    }
    if (act === "pick_project") {
      const pid = String(val.pid || "").trim() || "outside-of-project";
      const spec = await buildProjectDetailCardSpec(platform, rt, pid);
      return packCard(spec, "info", "\u5DF2\u6253\u5F00\u9879\u76EE\u5BF9\u8BDD");
    }
    if (act === "show_convs") {
      const spec = await buildConvsCardSpec(platform, rt);
      return packCard(spec, "info", "\u5DF2\u52A0\u8F7D\u5BF9\u8BDD\u5217\u8868");
    }
    if (act === "pick_conv") {
      const rawCid = String(val.cid || "").trim();
      let cid = rawCid;
      const list = lastListedConvs.get(platform) || [];
      const found = list.find((c) => c.id === rawCid || c.id.startsWith(rawCid));
      if (found?.id) cid = found.id;
      if (!cid) return { toast: { type: "warning", content: "\u672A\u627E\u5230\u76EE\u6807\u5BF9\u8BDD" } };
      const spec = await pinConversationAndBuildSpec(platform, rt, cid, found || null);
      return packCard(spec, "success", spec.toastText);
    }
    if (act === "new_in_project") {
      const rawPid = String(val.pid || "").trim();
      let pid = rawPid === "outside-of-project" ? "" : rawPid;
      let pname = String(val.pname || "").trim();
      if (pid) {
        const plist = lastListedProjects.get(platform) || [];
        const pfound = plist.find((p) => p.projectId === pid || p.projectId.startsWith(pid));
        if (pfound) {
          pid = pfound.isGlobal ? "" : pfound.projectId;
          if (!pname) pname = pfound.name;
        }
      }
      if (!pname) pname = pid ? `\u9879\u76EE ${pid.slice(0, 8)}` : "\u5168\u5C40\u5BF9\u8BDD";
      pendingNewConv.set(platform, { projectId: pid, projectName: pname });
      activePickMenu.delete(platform);
      const spec = {
        title: `\u2728 \u51C6\u5907\u5728\u300C${pname}\u300D\u65B0\u5EFA\u540E\u53F0\u5BF9\u8BDD`,
        markdown: `\u{1F507} **\u5DF2\u8FDB\u5165\u300C${pname}\u300D\u540E\u53F0\u9759\u9ED8\u65B0\u5EFA\u6A21\u5F0F**\uFF08\u4E0D\u4F1A\u5207\u6362\u7535\u8111\u684C\u9762\u753B\u9762\uFF09

\u8BF7\u76F4\u63A5\u53D1\u9001\u4F60\u7684\u7B2C\u4E00\u6761\u4EFB\u52A1\u6216\u95EE\u9898\uFF0C\u6211\u4F1A\u5728 **${pname}** \u4E0B\u81EA\u52A8\u521B\u5EFA\u5168\u65B0\u5BF9\u8BDD\u5E76\u9501\u5B9A\u8FDE\u63A5\uFF0C\u5B8C\u6210\u540E\u63A8\u56DE\u7ED3\u679C\u3002`,
        buttons: [
          { label: "\u2B05\uFE0F \u8FD4\u56DE\u9879\u76EE\u5217\u8868", kind: "default", value: { act: "show_projects" } },
          { label: "\u{1F4AC} \u8FD4\u56DE\u5BF9\u8BDD\u5217\u8868", kind: "default", value: { act: "show_convs" } }
        ]
      };
      return packCard(spec, "success", `\u8BF7\u76F4\u63A5\u53D1\u9001\u9996\u6761\u6D88\u606F\uFF08${pname}\uFF09`);
    }
    if (act === "use_auto") {
      b.pinnedConvId = "";
      pendingNewConv.delete(platform);
      activePickMenu.delete(platform);
      saveBindings();
      onChanged?.();
      const cur = typeof rt.getActiveConversation === "function" ? await rt.getActiveConversation({ targetConvId: "" }).catch(() => null) : null;
      const curLine = cur?.convId ? `
\u{1F4CC} \u5F53\u524D\u684C\u9762\u5BF9\u8BDD\uFF1A${formatConvBadge(cur)}` : "";
      const spec = {
        title: "\u{1F513} \u5DF2\u6062\u590D\u8DDF\u968F\u684C\u9762\u5BF9\u8BDD",
        markdown: `\u{1F513} **\u5DF2\u53D6\u6D88\u540E\u53F0\u9501\u5B9A**\uFF0C\u540E\u7EED\u6D88\u606F\u5C06\u9ED8\u8BA4\u9759\u9ED8\u6295\u9012\u5230\u7535\u8111\u5F53\u524D\u6FC0\u6D3B\u7684\u5BF9\u8BDD\u3002${curLine}`,
        buttons: QUICK_NAV_BUTTONS
      };
      return packCard(spec, "success", "\u5DF2\u6062\u590D\u8DDF\u968F\u684C\u9762\u5BF9\u8BDD");
    }
    if (act === "open_desktop") {
      const targetId = b.pinnedConvId || "";
      if (!targetId) return { toast: { type: "info", content: "\u5F53\u524D\u5DF2\u5728\u8DDF\u968F\u684C\u9762\u5BF9\u8BDD" } };
      if (typeof rt.openConversationOnDesktop !== "function") return { toast: { type: "warning", content: "\u6682\u4E0D\u652F\u6301\u684C\u9762\u6253\u5F00" } };
      const sw = await rt.openConversationOnDesktop(targetId);
      if (!sw?.ok) return { toast: { type: "error", content: sw?.error || "\u684C\u9762\u6253\u5F00\u5931\u8D25" } };
      return { toast: { type: "success", content: `\u5DF2\u5728\u684C\u9762\u6253\u5F00\uFF1A${(sw.title || targetId.slice(0, 8)).slice(0, 20)}` } };
    }
    if (act === "show_status") {
      const st = await rt.getStatusMarkdown({ targetConvId: b.pinnedConvId || "" });
      const spec = {
        title: "\u{1F4CA} Antigravity \u5B9E\u65F6\u72B6\u6001",
        markdown: st,
        buttons: [
          { label: "\u{1F4C2} \u5207\u6362\u9879\u76EE", kind: "default", value: { act: "show_projects" } },
          { label: "\u{1F4AC} \u5207\u6362\u5BF9\u8BDD", kind: "default", value: { act: "show_convs" } },
          { label: "\u{1F4F8} \u684C\u9762\u622A\u5C4F", kind: "default", value: { act: "shot" } },
          { label: "\u{1F4DC} \u5B8C\u6574\u5BF9\u8BDD\u957F\u56FE", kind: "default", value: { act: "shot_full" } }
        ]
      };
      return packCard(spec, "info", "\u5DF2\u5237\u65B0\u5B9E\u65F6\u72B6\u6001");
    }
    if (act === "approve") {
      const res = await rt.triggerAction("approve", { targetConvId: b.pinnedConvId || "" });
      if (!res?.ok) return { toast: { type: "warning", content: (res?.error || "\u672A\u68C0\u6D4B\u5230\u5F85\u5BA1\u6279\u6309\u94AE").slice(0, 40) } };
      const spec = {
        title: "\u2705 \u8FDC\u7A0B\u5BA1\u6279\u5DF2\u653E\u884C",
        markdown: `\u2705 \u5DF2\u5728\u684C\u9762\u7AEF\u70B9\u51FB\u5BA1\u6279\u6309\u94AE\uFF1A**${res.label || "\u5141\u8BB8/\u7EE7\u7EED"}**\uFF0C\u4EFB\u52A1\u7EE7\u7EED\u6267\u884C\u4E2D\u3002`,
        buttons: QUICK_NAV_BUTTONS
      };
      return packCard(spec, "success", `\u5DF2\u653E\u884C\uFF1A${res.label || "\u5141\u8BB8"}`);
    }
    if (act === "shot" || act === "shot_full") {
      const isFull = act === "shot_full";
      const targetChat = chatId || b.pushChatId || "";
      if (isFull && platform === "feishu" && targetChat) {
        void (async () => {
          try {
            const shot2 = await rt.captureScreenshot({ mode: "full" });
            if (!shot2?.ok || !shot2.buffer) {
              await feishu.sendMarkdown(targetChat, `\u622A\u5C4F\u5931\u8D25\uFF1A${shot2?.error || "\u672A\u80FD\u6355\u83B7\u5B8C\u6574\u5BF9\u8BDD\u957F\u56FE"}`, { title: "\u5B8C\u6574\u5BF9\u8BDD\u622A\u5C4F\u5931\u8D25", receiveIdType: "chat_id" });
              return;
            }
            const kb = Math.round(shot2.buffer.length / 1024);
            const note = `\u{1F4DC} \u5DF2\u6355\u83B7\u5F53\u524D\u5BF9\u8BDD\u5B8C\u6574\u957F\u56FE\uFF08${kb} KB${shot2.tiles > 1 ? ` \xB7 \u5171\u62FC\u63A5 ${shot2.tiles} \u5C4F` : ""}${shot2.truncatedTop ? " \xB7 \u5BF9\u8BDD\u8FC7\u957F\u5DF2\u53D6\u6700\u8FD1\u90E8\u5206" : ""}\uFF09`;
            await feishu.sendMarkdown(targetChat, note, { title: "Antigravity \u5B8C\u6574\u5BF9\u8BDD\u957F\u56FE", receiveIdType: "chat_id" });
            await feishu.sendImage(targetChat, shot2.buffer, "chat_id");
          } catch (err) {
            addLog("feishu", `\u5B8C\u6574\u5BF9\u8BDD\u957F\u56FE\u53D1\u9001\u5931\u8D25: ${err?.message || err}`);
          }
        })();
        return { toast: { type: "info", content: "\u{1F4DC} \u6B63\u5728\u62FC\u63A5\u5B8C\u6574\u5BF9\u8BDD\u957F\u56FE\uFF0C\u7A0D\u540E\u81EA\u52A8\u53D1\u51FA\u2026" } };
      }
      const shot = await rt.captureScreenshot({ mode: isFull ? "full" : "viewport" });
      if (!shot?.ok || !shot.buffer) return { toast: { type: "error", content: shot?.error || "\u622A\u5C4F\u5931\u8D25" } };
      return {
        toast: { type: "success", content: isFull ? "\u{1F4DC} \u5DF2\u6355\u83B7\u5B8C\u6574\u5BF9\u8BDD\u957F\u56FE\uFF0C\u6B63\u5728\u53D1\u9001\u2026" : "\u{1F4F8} \u5DF2\u6355\u83B7\u684C\u9762\u753B\u9762\uFF0C\u6B63\u5728\u53D1\u9001\u56FE\u7247\u2026" },
        imageJpeg: shot.buffer,
        fallbackChatId: targetChat
      };
    }
    return { toast: { type: "info", content: "\u5DF2\u6536\u5230\u64CD\u4F5C" } };
  }
  async function handleInboundMessage(msg) {
    const { platform, userId, chatId, text, reply } = msg;
    const label = platform === "feishu" ? "\u98DE\u4E66" : "\u4F01\u5FAE";
    const b = bindings[platform];
    const pairMatch = text.match(/^(?:\/pair\s+)?(\d{6})$/i);
    if (pairMatch) {
      const code = pairMatch[1];
      if (!pairCode || Date.now() > pairExpiresAt) {
        await reply("\u914D\u5BF9\u7801\u5DF2\u8FC7\u671F\u6216\u5C1A\u672A\u751F\u6210\uFF0C\u8BF7\u5728\u684C\u9762\u7AEF AGY Beautify \u2192\u300C\u{1F4F1} \u8FDC\u7A0B\u300D\u9875\u70B9\u51FB\u300C\u751F\u6210\u914D\u5BF9\u7801\u300D\u3002", { title: "\u914D\u5BF9\u5931\u8D25" });
        return;
      }
      if (code !== pairCode) {
        await reply("\u914D\u5BF9\u7801\u4E0D\u6B63\u786E\uFF0C\u8BF7\u6838\u5BF9\u684C\u9762\u7AEF\u663E\u793A\u7684 6 \u4F4D\u6570\u5B57\u3002", { title: "\u914D\u5BF9\u5931\u8D25" });
        return;
      }
      if (userId && !b.allowedUserIds.includes(userId)) b.allowedUserIds.push(userId);
      if (chatId) b.pushChatId = chatId;
      pairCode = "";
      pairExpiresAt = 0;
      saveBindings();
      addLog(platform, `\u914D\u5BF9\u6210\u529F\uFF01\u5DF2\u7ED1\u5B9A\u8D26\u53F7 ${userId.slice(0, 12)}\u2026`);
      await reply(
        `\u2705 **\u7ED1\u5B9A\u6210\u529F\uFF01** \u672C\u673A Antigravity \u73B0\u5DF2\u53D7\u63A7\u4E8E\u4F60\u7684${label}\u8D26\u53F7\u3002

\u5E38\u7528\u6307\u4EE4\uFF1A
- \u76F4\u63A5\u53D1\u6587\u5B57\uFF1A\u6295\u9012\u5230\u684C\u9762\u5F53\u524D\u5BF9\u8BDD\u6267\u884C
- \`/list\`\uFF08\u6216 \`\u5BF9\u8BDD\`\uFF09\uFF1A\u67E5\u770B\u5168\u90E8\u5BF9\u8BDD\u5E76\u786E\u8BA4\u5F53\u524D\u8FDE\u7EBF\u76EE\u6807
- \`/use \u5E8F\u53F7\`\uFF08\u6216 \`\u5207\u6362 2\`\uFF09\uFF1A\u5207\u6362\u5230\u6307\u5B9A\u5BF9\u8BDD
- \`/new [\u9700\u6C42]\`\uFF08\u6216 \`\u65B0\u5EFA\`\uFF09\uFF1A\u5F00\u542F\u65B0\u5BF9\u8BDD
- \`/status\`\uFF1A\u67E5\u770B\u8FD0\u884C\u72B6\u6001\u3001\u82B1\u8D39\u4E0E\u914D\u989D
- \`/approve\` / \`/cancel\`\uFF1A\u8FDC\u7A0B\u5BA1\u6279\u653E\u884C / \u4E2D\u6B62\u4EFB\u52A1
- \`/shot\`\uFF1A\u622A\u4E00\u5F20\u684C\u9762\u5B9E\u65F6\u753B\u9762\u53D1\u56DE
- \`/dsh on|off\`\uFF1A\u5F00\u5173\u5916\u90E8 DSH \u5B50\u4EE3\u7406`,
        { title: "AGY Beautify \u8FDC\u7A0B\u7ED1\u5B9A\u6210\u529F", buttons: platform === "feishu" ? QUICK_NAV_BUTTONS : [] }
      );
      return;
    }
    if (!b.allowedUserIds.length && userId && Date.now() < (autoClaimUntil[platform] || 0)) {
      b.allowedUserIds.push(userId);
      if (chatId) b.pushChatId = chatId;
      autoClaimUntil[platform] = 0;
      saveBindings();
      addLog(platform, `\u626B\u7801\u540E\u9996\u6B21\u5BF9\u8BDD\u81EA\u52A8\u8BA4\u4E3B\u6210\u529F\uFF01\u5DF2\u7ED1\u5B9A\u8D26\u53F7 ${userId.slice(0, 12)}\u2026`);
      await reply(
        `\u2705 **\u81EA\u52A8\u8BA4\u4E3B\u7ED1\u5B9A\u6210\u529F\uFF01** \u672C\u673A Antigravity \u73B0\u5DF2\u5B89\u5168\u7ED1\u5B9A\u5230\u4F60\u7684${label}\u8D26\u53F7\uFF08\u540E\u7EED\u5176\u4ED6\u964C\u751F\u4EBA\u6D88\u606F\u5C06\u88AB\u81EA\u52A8\u62E6\u622A\uFF09\u3002

\u5E38\u7528\u6307\u4EE4\uFF1A
- \u76F4\u63A5\u53D1\u6587\u5B57\uFF1A\u6295\u9012\u5230\u684C\u9762\u5F53\u524D\u5BF9\u8BDD\u6267\u884C
- \`\u9879\u76EE\` / \`\u5BF9\u8BDD\`\uFF1A\u6253\u5F00\u4EA4\u4E92\u5361\u7247\uFF0C\u70B9\u6309\u94AE\u6216\u56DE\u6570\u5B57\u5207\u6362\u9879\u76EE/\u5BF9\u8BDD
- \`/new [\u9700\u6C42]\`\uFF1A\u540E\u53F0\u9759\u9ED8\u65B0\u5EFA\u5BF9\u8BDD
- \`/status\`\uFF1A\u67E5\u770B\u5F53\u524D\u5BF9\u8BDD\u3001\u8FD0\u884C\u72B6\u6001\u3001\u82B1\u8D39\u4E0E\u914D\u989D
- \`/approve\` / \`/cancel\`\uFF1A\u8FDC\u7A0B\u5BA1\u6279\u653E\u884C / \u4E2D\u6B62\u4EFB\u52A1
- \`/shot\`\uFF1A\u622A\u4E00\u5F20\u684C\u9762\u5B9E\u65F6\u753B\u9762\u53D1\u56DE
- \`/dsh on|off\`\uFF1A\u5F00\u5173\u5916\u90E8 DSH \u5B50\u4EE3\u7406`,
        { title: "AGY Beautify \u8FDC\u7A0B\u7ED1\u5B9A\u6210\u529F", buttons: platform === "feishu" ? QUICK_NAV_BUTTONS : [] }
      );
      if (!text.trim().startsWith("/")) return;
    }
    if (!b.allowedUserIds.length || !b.allowedUserIds.includes(userId)) {
      addLog(platform, `\u62E6\u622A\u672A\u6388\u6743\u6D88\u606F (user=${userId.slice(0, 10)}\u2026)`);
      await reply(
        `\u{1F512} \u5F53\u524D\u673A\u5668\u4EBA\u5C1A\u672A\u7ED1\u5B9A\u4F60\u7684\u8D26\u53F7\u3002\u8BF7\u5148\u5728\u7535\u8111\u7AEF **AGY Beautify \u2192\u300C\u{1F4F1} \u8FDC\u7A0B\u300D** \u70B9\u51FB\u300C\u626B\u7801\u4E00\u952E\u7ED1\u5B9A\u300D\u6216\u300C\u751F\u6210 6 \u4F4D\u914D\u5BF9\u7801\u300D\u5B8C\u6210\u5B89\u5168\u7ED1\u5B9A\u3002`,
        { title: "\u9700\u8981\u5B8C\u6210\u914D\u5BF9\u9A8C\u8BC1" }
      );
      return;
    }
    if (chatId && b.pushChatId !== chatId) {
      b.pushChatId = chatId;
      saveBindings();
    }
    addLog(platform, `\u6536\u5230\u6307\u4EE4: ${text.slice(0, 80)}`);
    const rt = getRemoteRuntime?.();
    if (!rt) {
      await reply("Sidecar \u9065\u63A7\u6865\u63A5\u5C1A\u672A\u5C31\u7EEA\uFF0C\u8BF7\u68C0\u67E5\u684C\u9762\u7AEF Antigravity \u72B6\u6001\u3002", { title: "\u9065\u63A7\u6682\u4E0D\u53EF\u7528" });
      return;
    }
    const trimmed = text.trim();
    const lower = trimmed.toLowerCase();
    if (lower === "/help" || lower === "\u5E2E\u52A9" || lower === "?") {
      await reply(
        `- **\u76F4\u63A5\u53D1\u4EFB\u610F\u6587\u672C**\uFF1A**\u540E\u53F0\u9759\u9ED8\u6295\u9012**\u5230\u5F53\u524D\u9501\u5B9A\u5BF9\u8BDD\u6267\u884C\uFF08\u4E0D\u5207\u7535\u8111\u684C\u9762\u7A97\u53E3\u3001\u4E0D\u62A2\u7126\u70B9\uFF09
- \`\u9879\u76EE\`\uFF08\u6216 \`/projects\` / \`/p\`\uFF09\uFF1A\u5F39\u51FA**\u9879\u76EE\u4EA4\u4E92\u5361\u7247**\uFF0C\u70B9\u6309\u94AE\u5207\u6362\u9879\u76EE\u6216\u5728\u6307\u5B9A\u9879\u76EE\u4E0B\u65B0\u5EFA\u5BF9\u8BDD
- \`\u5BF9\u8BDD\`\uFF08\u6216 \`/list\` / \`\u5217\u8868\`\uFF09\uFF1A\u5F39\u51FA**\u5BF9\u8BDD\u4EA4\u4E92\u5361\u7247**\uFF0C\u70B9\u6309\u94AE\u6216\u76F4\u63A5\u56DE\u590D\u6570\u5B57 \`1/2/3\` \u540E\u53F0\u9759\u9ED8\u5207\u6362
- \`/use \u5E8F\u53F7\u6216\u5173\u952E\u8BCD\`\uFF08\u6216 \`\u5207\u6362 2\`\uFF09\uFF1A**\u4EC5\u5728\u540E\u53F0\u9759\u9ED8\u5207\u6362**\u624B\u673A\u8FDE\u7EBF\u76EE\u6807\uFF0C\u7535\u8111\u754C\u9762\u4FDD\u6301\u4E0D\u52A8
- \`/use auto\`\uFF08\u6216 \`\u8DDF\u968F\u684C\u9762\`\uFF09\uFF1A\u53D6\u6D88\u540E\u53F0\u9501\u5B9A\uFF0C\u9ED8\u8BA4\u8DDF\u968F\u7535\u8111\u5F53\u524D\u5BF9\u8BDD
- \`/new [\u9996\u6761\u6307\u4EE4]\`\uFF08\u6216 \`\u65B0\u5EFA ...\`\uFF09\uFF1A**\u540E\u53F0\u9759\u9ED8\u65B0\u5EFA\u5BF9\u8BDD**\u5E76\u81EA\u52A8\u9501\u5B9A\uFF08\u4E0D\u5207\u7535\u8111\u684C\u9762\uFF09
- \`/open\`\uFF08\u6216 \`\u684C\u9762\u6253\u5F00\`\uFF09\uFF1A\u9700\u8981\u65F6\u624B\u52A8\u628A\u5F53\u524D\u9501\u5B9A\u5BF9\u8BDD\u5C55\u793A\u5230\u7535\u8111\u5C4F\u5E55
- \`/status\`\uFF08\u6216 \`\u72B6\u6001\`\uFF09\uFF1A\u5F53\u524D\u8FDE\u63A5\u5BF9\u8BDD\u3001\u8FD0\u884C\u72B6\u6001\u3001\u4ECA\u65E5\u82B1\u8D39\u30015h/\u5468\u914D\u989D\u3001DSH \u72B6\u6001
- \`/shot\`\uFF08\u6216 \`\u622A\u56FE\`\uFF09\uFF1A\u622A\u53D6\u5F53\u524D\u684C\u9762 Antigravity \u5B9E\u65F6\u753B\u9762\uFF1B\`/shot full\`\uFF08\u6216 \`\u957F\u622A\u56FE\`\uFF09\u622A\u53D6\u6574\u4E2A\u5BF9\u8BDD\u957F\u56FE
- \`/approve\`\uFF08\u6216 \`\u540C\u610F\`\uFF09\uFF1A\u70B9\u51FB\u684C\u9762\u5BA1\u6279\u653E\u884C\u6309\u94AE
- \`/cancel\`\uFF08\u6216 \`\u505C\u6B62\`\uFF09\uFF1A\u4E2D\u6B62\u684C\u9762\u6B63\u5728\u6267\u884C\u7684\u4EFB\u52A1
- \`/compact\`\uFF1A\u89E6\u53D1 \`/compact\` \u4E0A\u4E0B\u6587\u538B\u7F29
- \`/dsh on\` / \`/dsh off\`\uFF1A\u5F00\u542F\u6216\u5173\u95ED\u5F53\u524D\u4F1A\u8BDD\u5916\u90E8\u5B50\u4EE3\u7406`,
        {
          title: "AGY Beautify \u8FDC\u7A0B\u6307\u4EE4\u624B\u518C\uFF08\u4EA4\u4E92\u5361\u7247 + \u540E\u53F0\u9759\u9ED8\uFF09",
          buttons: platform === "feishu" ? QUICK_NAV_BUTTONS : []
        }
      );
      return;
    }
    if (lower === "/projects" || lower === "/project" || lower === "/p" || lower === "\u9879\u76EE" || lower === "\u5207\u9879\u76EE" || lower === "\u5207\u6362\u9879\u76EE" || lower === "\u9009\u62E9\u9879\u76EE" || lower === "\u9879\u76EE\u5217\u8868") {
      const spec = await buildProjectsCardSpec(platform, rt);
      await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
      return;
    }
    if (lower === "/list" || lower === "/convs" || lower === "\u5BF9\u8BDD" || lower === "\u5217\u8868" || lower === "\u4F1A\u8BDD" || lower === "\u67E5\u770B\u5BF9\u8BDD") {
      if (typeof rt.listConversations !== "function") {
        await reply("\u5F53\u524D\u7248\u672C\u6682\u4E0D\u652F\u6301\u5BF9\u8BDD\u5217\u8868\u67E5\u8BE2\uFF0C\u8BF7\u5347\u7EA7\u91CD\u542F\u4FA7\u8FB9\u680F\u3002", { title: "\u5BF9\u8BDD\u5217\u8868" });
        return;
      }
      const spec = await buildConvsCardSpec(platform, rt);
      await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
      return;
    }
    if (/^[1-9]\d?$/.test(trimmed)) {
      const menu = activePickMenu.get(platform);
      if (menu && Date.now() < menu.expiresAt && Array.isArray(menu.items)) {
        const idx = Number(trimmed) - 1;
        if (idx >= 0 && idx < menu.items.length) {
          const picked = menu.items[idx];
          if (menu.kind === "projects" && picked?.projectId) {
            const spec = await buildProjectDetailCardSpec(platform, rt, picked.projectId);
            await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
            return;
          }
          if ((menu.kind === "convs" || menu.kind === "project_convs") && picked?.id) {
            const spec = await pinConversationAndBuildSpec(platform, rt, picked.id, picked);
            await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
            return;
          }
        }
      }
    }
    if (/^(?:\/use\s+(?:auto|desktop|none|reset|off)|跟随桌面|取消锁定|解除锁定)$/i.test(trimmed)) {
      b.pinnedConvId = "";
      pendingNewConv.delete(platform);
      activePickMenu.delete(platform);
      saveBindings();
      onChanged?.();
      const cur = typeof rt.getActiveConversation === "function" ? await rt.getActiveConversation({ targetConvId: "" }).catch(() => null) : null;
      const curLine = cur?.convId ? `
\u{1F4CC} \u5F53\u524D\u684C\u9762\u5BF9\u8BDD\uFF1A${formatConvBadge(cur)}` : "";
      await reply(
        `\u{1F513} **\u5DF2\u53D6\u6D88\u540E\u53F0\u9501\u5B9A**\uFF0C\u540E\u7EED\u6D88\u606F\u5C06\u9ED8\u8BA4\u9759\u9ED8\u6295\u9012\u5230\u7535\u8111\u5F53\u524D\u6FC0\u6D3B\u7684\u5BF9\u8BDD\u3002${curLine}`,
        { title: "\u5DF2\u6062\u590D\u8DDF\u968F\u684C\u9762\u5BF9\u8BDD", buttons: QUICK_NAV_BUTTONS }
      );
      return;
    }
    const useMatch = trimmed.match(/^(?:\/use|\/switch|切换|切到|锁定)\s+(.+)$/i);
    if (useMatch) {
      const query = useMatch[1].trim();
      let list = lastListedConvs.get(platform);
      if (!Array.isArray(list) || !list.length) {
        const fetched = typeof rt.listConversations === "function" ? await rt.listConversations({ pinnedConvId: b.pinnedConvId || "" }) : null;
        list = Array.isArray(fetched?.conversations) ? fetched.conversations : [];
        lastListedConvs.set(platform, list);
      }
      let target = null;
      if (/^\d{1,2}$/.test(query)) {
        const idx = Number(query) - 1;
        if (idx >= 0 && idx < list.length) target = list[idx];
      }
      if (!target) {
        const qLow = query.toLowerCase();
        target = list.find((c) => String(c.id || "").toLowerCase().startsWith(qLow)) || list.find((c) => String(c.title || "").toLowerCase().includes(qLow)) || list.find((c) => String(c.workspace || "").toLowerCase().includes(qLow));
      }
      const targetId = target?.id || (/^[0-9a-f-]{8,64}$/i.test(query) ? query : "");
      if (!targetId) {
        await reply(`\u672A\u627E\u5230\u5339\u914D\u300C${query}\u300D\u7684\u5BF9\u8BDD\u3002\u53EF\u70B9\u4E0B\u65B9\u6309\u94AE\u6216\u53D1\u9001 \`\u9879\u76EE\` / \`\u5BF9\u8BDD\` \u9009\u62E9\u3002`, {
          title: "\u672A\u627E\u5230\u76EE\u6807\u5BF9\u8BDD",
          buttons: QUICK_NAV_BUTTONS
        });
        return;
      }
      const spec = await pinConversationAndBuildSpec(platform, rt, targetId, target);
      await reply(spec.markdown, { title: spec.title, buttons: spec.buttons });
      return;
    }
    if (lower === "/open" || lower === "\u684C\u9762\u6253\u5F00" || lower === "\u6253\u5F00\u5230\u684C\u9762") {
      const targetId = b.pinnedConvId || "";
      if (!targetId) {
        await reply("\u5F53\u524D\u672A\u540E\u53F0\u9501\u5B9A\u72EC\u7ACB\u5BF9\u8BDD\uFF08\u5DF2\u9ED8\u8BA4\u8DDF\u968F\u7535\u8111\u684C\u9762\u5BF9\u8BDD\uFF09\u3002", { title: "\u684C\u9762\u6253\u5F00\u5BF9\u8BDD" });
        return;
      }
      if (typeof rt.openConversationOnDesktop !== "function") {
        await reply("\u5F53\u524D\u7248\u672C\u6682\u4E0D\u652F\u6301\u684C\u9762\u6253\u5F00\u6307\u4EE4\u3002", { title: "\u684C\u9762\u6253\u5F00\u5931\u8D25" });
        return;
      }
      const sw = await rt.openConversationOnDesktop(targetId);
      if (!sw?.ok) {
        await reply(`\u26A0\uFE0F \u672A\u80FD\u5728\u684C\u9762\u6253\u5F00\uFF1A${sw?.error || "\u684C\u9762\u7AEF\u672A\u54CD\u5E94"}`, { title: "\u684C\u9762\u6253\u5F00\u5931\u8D25" });
        return;
      }
      await reply(
        `\u{1F5A5}\uFE0F \u5DF2\u5728\u7535\u8111\u684C\u9762\u7A97\u53E3\u4E2D\u6253\u5F00\uFF1A${formatConvBadge({ convId: sw.convId || targetId, title: sw.title, workspace: sw.workspace })}`,
        { title: "\u5DF2\u5728\u684C\u9762\u6253\u5F00\u5BF9\u8BDD" }
      );
      return;
    }
    const newMatch = trimmed.match(/^(?:\/new|新建|新对话)(?:\s+([\s\S]+))?$/i);
    if (newMatch) {
      if (typeof rt.newConversation !== "function") {
        await reply("\u5F53\u524D\u7248\u672C\u6682\u4E0D\u652F\u6301\u8FDC\u7A0B\u65B0\u5EFA\u5BF9\u8BDD\u3002", { title: "\u65B0\u5EFA\u5BF9\u8BDD\u5931\u8D25" });
        return;
      }
      const initPrompt = (newMatch[1] || "").trim();
      if (!initPrompt) {
        pendingNewConv.set(platform, { projectId: "", projectName: "\u5168\u5C40\u5BF9\u8BDD" });
        await reply(
          `\u2728 **\u5DF2\u8FDB\u5165\u540E\u53F0\u9759\u9ED8\u65B0\u5EFA\u6A21\u5F0F**\uFF08\u4E0D\u4F1A\u5207\u6362\u7535\u8111\u684C\u9762\u753B\u9762\uFF09

\u8BF7\u76F4\u63A5\u53D1\u9001\u4F60\u7684\u7B2C\u4E00\u6761\u4EFB\u52A1\u6216\u95EE\u9898\uFF0C\u6211\u4F1A\u5728\u540E\u53F0\u521B\u5EFA\u5168\u65B0\u7684 Antigravity \u5BF9\u8BDD\u5E76\u81EA\u52A8\u9501\u5B9A\u8FDE\u63A5\uFF1B\u5982\u679C\u60F3\u5728\u6307\u5B9A\u9879\u76EE\u4E0B\u65B0\u5EFA\uFF0C\u53EF\u5148\u70B9\u4E0B\u65B9\u300C\u6309\u9879\u76EE\u9009\u300D\u3002`,
          {
            title: "\u51C6\u5907\u540E\u53F0\u65B0\u5EFA\u5BF9\u8BDD",
            buttons: [
              { label: "\u{1F4C2} \u6309\u9879\u76EE\u9009\u518D\u65B0\u5EFA", kind: "primary", value: { act: "show_projects" } },
              { label: "\u{1F4AC} \u8FD4\u56DE\u5BF9\u8BDD\u5217\u8868", kind: "default", value: { act: "show_convs" } }
            ]
          }
        );
        return;
      }
      pendingNewConv.delete(platform);
      const nw = await rt.newConversation(initPrompt, { platform });
      if (!nw?.ok) {
        await reply(`\u26A0\uFE0F \u540E\u53F0\u65B0\u5EFA\u5BF9\u8BDD\u5931\u8D25\uFF1A${nw?.error || "\u672A\u80FD\u521B\u5EFA\u540E\u53F0\u5BF9\u8BDD"}`, { title: "\u65B0\u5EFA\u5BF9\u8BDD\u5931\u8D25" });
        return;
      }
      if (nw.convId) {
        b.pinnedConvId = nw.convId;
        saveBindings();
        onChanged?.();
      }
      const labelMd = formatConvBadge({
        convId: nw.convId || "",
        title: nw.title || "\u65B0\u540E\u53F0\u5BF9\u8BDD",
        workspace: nw.workspace || ""
      });
      await reply(
        `\u{1F507} **\u5DF2\u5728\u540E\u53F0\u9759\u9ED8\u65B0\u5EFA\u5BF9\u8BDD\u5E76\u5F00\u59CB\u6267\u884C**\uFF08\u7535\u8111\u684C\u9762\u4E0D\u53D7\u5F71\u54CD\uFF09

\u{1F4CC} \u5DF2\u81EA\u52A8\u9501\u5B9A\uFF1A${labelMd}
> ${initPrompt.slice(0, 300)}${initPrompt.length > 300 ? "\u2026" : ""}

\u672C\u8F6E\u5B8C\u6210\u540E\u4F1A\u81EA\u52A8\u628A\u56DE\u590D\u63A8\u56DE\u7ED9\u4F60\uFF08\u540E\u7EED\u76F4\u63A5\u53D1\u6D88\u606F\u5373\u5728\u540C\u4E00\u540E\u53F0\u5BF9\u8BDD\u91CC\u7EE7\u7EED\u804A\uFF09\u3002`,
        { title: "\u5DF2\u540E\u53F0\u65B0\u5EFA\u5BF9\u8BDD\u5E76\u6267\u884C" }
      );
      return;
    }
    if (lower === "/status" || lower === "\u72B6\u6001") {
      const st = await rt.getStatusMarkdown({ targetConvId: b.pinnedConvId || "" });
      await reply(st, {
        title: "\u{1F4CA} Antigravity \u5B9E\u65F6\u72B6\u6001",
        buttons: platform === "feishu" ? [
          { label: "\u{1F4C2} \u5207\u6362\u9879\u76EE", kind: "default", value: { act: "show_projects" } },
          { label: "\u{1F4AC} \u5207\u6362\u5BF9\u8BDD", kind: "default", value: { act: "show_convs" } },
          { label: "\u{1F4F8} \u684C\u9762\u622A\u5C4F", kind: "default", value: { act: "shot" } },
          { label: "\u{1F4DC} \u5B8C\u6574\u5BF9\u8BDD\u957F\u56FE", kind: "default", value: { act: "shot_full" } }
        ] : []
      });
      return;
    }
    const isFullShotCmd = lower === "/shot full" || lower === "/shot all" || lower === "/shot long" || lower === "/shot \u957F\u56FE" || lower === "\u5B8C\u6574\u622A\u56FE" || lower === "\u957F\u622A\u56FE" || lower === "\u5168\u5BF9\u8BDD\u622A\u56FE" || lower === "\u5BF9\u8BDD\u957F\u56FE" || lower === "\u957F\u56FE";
    if (lower === "/shot" || lower === "\u622A\u56FE" || lower === "\u770B\u5C4F" || isFullShotCmd) {
      const shot = await rt.captureScreenshot({ mode: isFullShotCmd ? "full" : "viewport" });
      if (!shot?.ok || !shot.buffer) {
        await reply(`\u622A\u5C4F\u5931\u8D25\uFF1A${shot?.error || "\u672A\u8FDE\u63A5\u5230 Antigravity \u8C03\u8BD5\u7AEF\u53E3"}`, { title: "\u622A\u5C4F\u5931\u8D25" });
        return;
      }
      const cur = typeof rt.getActiveConversation === "function" ? await rt.getActiveConversation({ targetConvId: "" }).catch(() => null) : null;
      const convLine = cur?.convId ? `
\u{1F5A5}\uFE0F \u684C\u9762\u5F53\u524D\u753B\u9762\uFF1A${formatConvBadge(cur)}` : "";
      const pinNote = b.pinnedConvId && cur?.convId && b.pinnedConvId !== cur.convId ? `
\u{1F507} \u624B\u673A\u540E\u53F0\u9501\u5B9A\uFF1A\`${b.pinnedConvId.slice(0, 8)}\`\uFF08\u4E0E\u684C\u9762\u72EC\u7ACB\u8FD0\u884C\uFF1B\u5982\u9700\u622A\u9501\u5B9A\u5BF9\u8BDD\uFF0C\u53EF\u5148\u70B9\u300C\u684C\u9762\u6253\u5F00\u300D\u6216\u53D1 \`/open\`\uFF09` : "";
      const sizeKb = Math.round(shot.buffer.length / 1024);
      const summaryLine = isFullShotCmd ? `\u{1F4DC} \u5DF2\u6355\u83B7\u5F53\u524D\u5BF9\u8BDD\u5B8C\u6574\u957F\u56FE\uFF08${sizeKb} KB${shot.tiles > 1 ? ` \xB7 \u5171\u62FC\u63A5 ${shot.tiles} \u5C4F` : ""}${shot.truncatedTop ? " \xB7 \u5BF9\u8BDD\u8FC7\u957F\u5DF2\u53D6\u6700\u8FD1\u90E8\u5206" : ""}\uFF09` : `\u{1F4F8} \u5DF2\u6355\u83B7\u5F53\u524D\u684C\u9762 Antigravity \u5B9E\u65F6\u753B\u9762\uFF08${sizeKb} KB\uFF09`;
      await reply(`${summaryLine}${convLine}${pinNote}`, {
        title: isFullShotCmd ? "Antigravity \u5B8C\u6574\u5BF9\u8BDD\u957F\u56FE" : "Antigravity \u5B9E\u65F6\u753B\u9762",
        imageJpeg: shot.buffer,
        buttons: platform === "feishu" && !isFullShotCmd ? [
          { label: "\u{1F4DC} \u622A\u53D6\u5B8C\u6574\u5BF9\u8BDD\u957F\u56FE", kind: "primary", value: { act: "shot_full" } },
          { label: "\u{1F4F8} \u91CD\u65B0\u622A\u5C4F", kind: "default", value: { act: "shot" } }
        ] : []
      });
      return;
    }
    if (lower === "/approve" || lower === "\u540C\u610F" || lower === "\u6279\u51C6" || lower === "\u653E\u884C") {
      const res = await rt.triggerAction("approve", { targetConvId: b.pinnedConvId || "" });
      await reply(res?.ok ? `\u2705 \u5DF2\u5728\u684C\u9762\u7AEF\u70B9\u51FB\u5BA1\u6279\u6309\u94AE\uFF1A**${res.label || "\u5141\u8BB8/\u7EE7\u7EED"}**` : `\u26A0\uFE0F ${res?.error || "\u5F53\u524D\u9875\u9762\u672A\u68C0\u6D4B\u5230\u5F85\u5BA1\u6279\u6309\u94AE"}`, {
        title: res?.ok ? "\u8FDC\u7A0B\u5BA1\u6279\u5DF2\u653E\u884C" : "\u672A\u53D1\u73B0\u5F85\u5BA1\u6279\u5F39\u7A97"
      });
      return;
    }
    if (lower === "/cancel" || lower === "\u505C\u6B62" || lower === "\u53D6\u6D88") {
      const res = await rt.triggerAction("cancel", { targetConvId: b.pinnedConvId || "" });
      await reply(res?.ok ? "\u{1F6D1} \u5DF2\u53D1\u9001\u4E2D\u6B62\u6307\u4EE4\u505C\u6B62\u5F53\u524D\u4EFB\u52A1\u3002" : `\u26A0\uFE0F ${res?.error || "\u5F53\u524D\u6CA1\u6709\u6B63\u5728\u8FD0\u884C\u7684\u4EFB\u52A1"}`, {
        title: "\u8FDC\u7A0B\u4EFB\u52A1\u63A7\u5236"
      });
      return;
    }
    if (lower === "/compact" || lower === "\u538B\u7F29") {
      const res = await rt.triggerAction("compact", { targetConvId: b.pinnedConvId || "" });
      await reply(res?.ok ? "\u26A1 \u5DF2\u89E6\u53D1 `/compact` \u4E0A\u4E0B\u6587\u538B\u7F29\u3002" : `\u26A0\uFE0F ${res?.error || "\u5F53\u524D\u65E0\u6CD5\u89E6\u53D1\u538B\u7F29\uFF08\u53EF\u80FD\u6B63\u5728\u56DE\u590D\u6216\u6709\u8349\u7A3F\uFF09"}`, {
        title: "\u4E0A\u4E0B\u6587\u538B\u7F29"
      });
      return;
    }
    const dshMatch = lower.match(/^\/dsh\s+(on|off|开|关)$/);
    if (dshMatch) {
      const wantOn = dshMatch[1] === "on" || dshMatch[1] === "\u5F00";
      const res = await rt.toggleDsh(wantOn, { targetConvId: b.pinnedConvId || "" });
      await reply(res?.ok ? `\u{1F916} \u5916\u90E8 DSH \u5B50\u4EE3\u7406\u5DF2\u5207\u6362\u4E3A\uFF1A**${wantOn ? "\u5F00\u542F (ON)" : "\u5173\u95ED (OFF)"}**` : `\u26A0\uFE0F \u5207\u6362\u5931\u8D25\uFF1A${res?.error || "\u672A\u77E5\u9519\u8BEF"}`, {
        title: "DSH \u5B50\u4EE3\u7406\u5F00\u5173"
      });
      return;
    }
    const pendingNew = pendingNewConv.get(platform);
    if (pendingNew && typeof rt.newConversation === "function") {
      pendingNewConv.delete(platform);
      const targetPid = typeof pendingNew === "object" ? String(pendingNew.projectId || "").trim() : "";
      const targetPname = typeof pendingNew === "object" ? String(pendingNew.projectName || "").trim() : "";
      const nw = await rt.newConversation(trimmed, { projectId: targetPid, platform });
      if (!nw?.ok) {
        await reply(`\u26A0\uFE0F \u540E\u53F0\u65B0\u5EFA\u5BF9\u8BDD\u5931\u8D25\uFF1A${nw?.error || "\u672A\u80FD\u521B\u5EFA\u540E\u53F0\u5BF9\u8BDD"}`, { title: "\u65B0\u5EFA\u5BF9\u8BDD\u5931\u8D25" });
        return;
      }
      if (nw.convId) {
        b.pinnedConvId = nw.convId;
        saveBindings();
        onChanged?.();
      }
      const labelMd = formatConvBadge({
        convId: nw.convId || "",
        title: nw.title || "\u65B0\u540E\u53F0\u5BF9\u8BDD",
        workspace: nw.workspace || targetPname || ""
      });
      await reply(
        `\u{1F507} **\u5DF2\u5728\u540E\u53F0\u9759\u9ED8\u65B0\u5EFA\u5BF9\u8BDD\u5E76\u5F00\u59CB\u6267\u884C**\uFF08\u7535\u8111\u684C\u9762\u4E0D\u53D7\u5F71\u54CD\uFF09

\u{1F4CC} \u5DF2\u81EA\u52A8\u9501\u5B9A\uFF1A${labelMd}
> ${trimmed.slice(0, 300)}${trimmed.length > 300 ? "\u2026" : ""}

\u672C\u8F6E\u5B8C\u6210\u540E\u4F1A\u81EA\u52A8\u628A\u56DE\u590D\u63A8\u56DE\u7ED9\u4F60\u3002`,
        {
          title: "\u5DF2\u540E\u53F0\u65B0\u5EFA\u5BF9\u8BDD\u5E76\u6267\u884C",
          buttons: platform === "feishu" ? QUICK_NAV_BUTTONS : []
        }
      );
      return;
    }
    const sendRes = await rt.sendPrompt(trimmed, { targetConvId: b.pinnedConvId || "", platform });
    if (!sendRes?.ok) {
      await reply(`\u26A0\uFE0F \u6295\u9012\u5931\u8D25\uFF1A${sendRes?.error || "\u672A\u80FD\u6295\u9012\u5230\u76EE\u6807 Antigravity \u5BF9\u8BDD"}`, { title: "\u6307\u4EE4\u6295\u9012\u5931\u8D25", buttons: QUICK_NAV_BUTTONS });
      return;
    }
    const targetBadge = formatConvBadge({
      convId: sendRes.convId || b.pinnedConvId || "",
      title: sendRes.title || "",
      workspace: sendRes.workspace || ""
    });
    const modeNote = sendRes.mode === "background" ? "\u{1F507} \u540E\u53F0\u9759\u9ED8\u6295\u9012\uFF08\u4E0D\u6253\u6270\u684C\u9762\uFF09" : "\u{1F680} \u5DF2\u6295\u9012\u6267\u884C";
    await reply(
      `\u{1F4CC} **\u76EE\u6807\u5BF9\u8BDD**\uFF1A${targetBadge}
${modeNote}\uFF1A
> ${trimmed.slice(0, 300)}${trimmed.length > 300 ? "\u2026" : ""}

\u672C\u8F6E\u5B8C\u6210\u540E\u4F1A\u81EA\u52A8\u628A\u7ED3\u679C\u63A8\u56DE\u7ED9\u4F60\uFF08\u70B9\u4E0B\u65B9\u6309\u94AE\u6216\u53D1 \`\u9879\u76EE\` / \`\u5BF9\u8BDD\` \u53EF\u968F\u65F6\u5207\u6362\u76EE\u6807\uFF09\u3002`,
      {
        title: sendRes.mode === "background" ? "\u5DF2\u540E\u53F0\u9759\u9ED8\u6295\u9012" : "\u5DF2\u5F00\u59CB\u6267\u884C",
        buttons: platform === "feishu" ? QUICK_NAV_BUTTONS : []
      }
    );
  }
  async function pushNotification({ event = "turn_done", title, markdown, convId = "", buttons = [], feishuOnlyButtons = false }) {
    const s = getSettings?.() || {};
    if (!s.imBridgeEnabled) return { ok: false, skipped: "module-off" };
    if (event === "turn_done" && s.imNotifyOnDone === false) return { ok: false, skipped: "notify-done-off" };
    if (event === "approval" && s.imNotifyOnApproval === false) return { ok: false, skipped: "notify-approval-off" };
    const cid = String(convId || "").trim();
    const matchesPlatformPin = (plat) => {
      const pinned = bindings[plat]?.pinnedConvId || "";
      if (!pinned || !cid) return true;
      return pinned === cid;
    };
    const results = [];
    if (feishu.state === "connected" && bindings.feishu.pushChatId && matchesPlatformPin("feishu")) {
      const r = await feishu.sendMarkdown(bindings.feishu.pushChatId, markdown, { title, buttons }).catch((e) => ({ ok: false, error: e.message }));
      results.push({ target: "feishu", ...r });
    }
    if (wecom.state === "connected" && bindings.wecom.pushChatId && matchesPlatformPin("wecom")) {
      const wecomBtns = feishuOnlyButtons ? [] : buttons;
      const r = await wecom.sendProactive(bindings.wecom.pushChatId, markdown, title, { buttons: wecomBtns }).catch((e) => ({ ok: false, error: e.message }));
      results.push({ target: "wecom", ...r });
    }
    if (s.imWebhookEnabled && secrets.webhookUrl) {
      const r = await sendGroupWebhook(secrets.webhookUrl, title, markdown, fetchImpl).catch((e) => ({ ok: false, error: e.message }));
      results.push({ target: "webhook", ...r });
    }
    if (results.length) {
      addLog("push", `${title} -> ${results.map((r) => `${r.target}:${r.ok ? "\u2713" : r.error}`).join(", ")}`);
    }
    return { ok: results.some((r) => r.ok), results };
  }
  async function handleTurnFinishedEvent({ convId = "", convTitle = "", convWorkspace = "", replyExcerpt = "", costLine = "", quotaLine = "" } = {}) {
    const cleanExcerpt = String(replyExcerpt || "").replace(/^\s*(?:Agent\s+said|Agent\s+回复)\s*[:：]?\s*/i, "").trim();
    const now = Date.now();
    for (const [k, ts] of recentTurnNotified) {
      if (now - ts > 2e4) recentTurnNotified.delete(k);
    }
    const dedupKey = `${convId}:${cleanExcerpt.slice(0, 80)}`;
    if (recentTurnNotified.has(dedupKey)) return { ok: false, skipped: "dedup" };
    recentTurnNotified.set(dedupKey, now);
    const excerpt = cleanExcerpt.slice(0, 1400) || "\uFF08\u672C\u8F6E\u4EFB\u52A1\u5DF2\u7ED3\u675F\uFF0C\u8BF7\u67E5\u770B\u684C\u9762\u7AEF\u5B8C\u6574\u7ED3\u679C\uFF09";
    const convHead = convTitle || convId ? `\u{1F4CC} **\u6765\u81EA\u5BF9\u8BDD**\uFF1A${formatConvBadge({ convId, title: convTitle, workspace: convWorkspace })}

` : "";
    const meta = [costLine, quotaLine].filter(Boolean).join(" \xB7 ");
    const md = `${convHead}${excerpt}${meta ? `

---
\u{1F4CA} ${meta}` : ""}`;
    return await pushNotification({
      event: "turn_done",
      title: "\u2705 Antigravity \u4EFB\u52A1\u5DF2\u5B8C\u6210",
      markdown: md,
      convId,
      buttons: QUICK_NAV_BUTTONS,
      feishuOnlyButtons: true
    });
  }
  async function handleApprovalPendingEvent({ convId = "", convTitle = "", convWorkspace = "", label = "", promptHint = "" } = {}) {
    if (Date.now() - lastApprovalNotifiedAt < 25e3) return { ok: false, skipped: "cooldown" };
    lastApprovalNotifiedAt = Date.now();
    const convHead = convTitle || convId ? `\u{1F4CC} **\u6765\u81EA\u5BF9\u8BDD**\uFF1A${formatConvBadge({ convId, title: convTitle, workspace: convWorkspace })}

` : "";
    const md = `${convHead}\u684C\u9762\u7AEF Antigravity \u6B63\u5728\u7B49\u5F85\u4F60\u786E\u8BA4\u64CD\u4F5C\uFF1A**${label || "\u547D\u4EE4/\u5DE5\u5177\u6388\u6743"}**
` + (promptHint ? `> ${promptHint.slice(0, 260)}

` : "\n") + `\u70B9\u51FB\u4E0B\u65B9\u300C\u8FDC\u7A0B\u653E\u884C\u300D\u6216\u56DE\u590D \`/approve\` \u5373\u53EF\u653E\u884C\uFF0C\u70B9\u300C\u67E5\u770B\u684C\u9762\u300D\u6216\u56DE\u590D \`/shot\` \u53EF\u622A\u5C4F\u786E\u8BA4\u3002`;
    return await pushNotification({
      event: "approval",
      title: "\u26A0\uFE0F Antigravity \u7B49\u5F85\u5BA1\u6279\u786E\u8BA4",
      markdown: md,
      convId,
      buttons: [
        { label: "\u2705 \u8FDC\u7A0B\u653E\u884C", kind: "primary", value: { act: "approve" } },
        { label: "\u{1F4F8} \u67E5\u770B\u684C\u9762", kind: "default", value: { act: "shot" } }
      ]
    });
  }
  async function sendTestNotification(target = "all") {
    const title = "\u{1F514} AGY Beautify \u8FDC\u7A0B\u6865\u63A5\u8FDE\u901A\u6D4B\u8BD5";
    const md = `\u5982\u679C\u4F60\u770B\u5230\u8FD9\u6761\u6D88\u606F\uFF0C\u8BF4\u660E\u672C\u673A **Antigravity \u2194 AGY Beautify** \u8FDC\u7A0B\u901A\u9053\u5DF2\u7ECF\u6253\u901A\uFF01
- \u70B9\u51FB\u4E0B\u65B9\u6309\u94AE\uFF08\u6216\u53D1\u9001 \`\u9879\u76EE\` / \`\u5BF9\u8BDD\`\uFF09\u53EF\u968F\u65F6\u5728\u540E\u53F0\u9759\u9ED8\u5207\u6362\u9879\u76EE\u4E0E\u5BF9\u8BDD
- \u53D1\u9001 \`/status\` \u53EF\u67E5\u8BE2\u5B9E\u65F6\u72B6\u6001\u4E0E\u914D\u989D\uFF0C\u53D1\u9001 \`/shot\` \u53EF\u67E5\u770B\u684C\u9762\u753B\u9762`;
    const results = [];
    if ((target === "all" || target === "webhook") && secrets.webhookUrl) {
      results.push({ target: "webhook", ...await sendGroupWebhook(secrets.webhookUrl, title, md, fetchImpl) });
    }
    if ((target === "all" || target === "feishu") && feishu.state === "connected") {
      if (bindings.feishu.pushChatId) {
        results.push({ target: "feishu", ...await feishu.sendMarkdown(bindings.feishu.pushChatId, md, { title, buttons: QUICK_NAV_BUTTONS }) });
      } else {
        results.push({ target: "feishu", ok: false, error: "\u98DE\u4E66\u5DF2\u8FDE\u7EBF\uFF0C\u4F46\u5C1A\u672A\u53D1\u9001 6 \u4F4D\u914D\u5BF9\u7801\u7ED1\u5B9A\u63A5\u6536\u4F1A\u8BDD" });
      }
    }
    if ((target === "all" || target === "wecom") && wecom.state === "connected") {
      if (bindings.wecom.pushChatId) {
        results.push({ target: "wecom", ...await wecom.sendProactive(bindings.wecom.pushChatId, md, title, { buttons: QUICK_NAV_BUTTONS }) });
      } else {
        results.push({ target: "wecom", ok: false, error: "\u4F01\u5FAE\u5DF2\u8FDE\u7EBF\uFF0C\u4F46\u5C1A\u672A\u53D1\u9001 6 \u4F4D\u914D\u5BF9\u7801\u7ED1\u5B9A\u63A5\u6536\u4F1A\u8BDD" });
      }
    }
    if (!results.length) {
      return { ok: false, error: "\u5F53\u524D\u6CA1\u6709\u5DF2\u8FDE\u63A5\u7684\u957F\u8FDE\u63A5\u673A\u5668\u4EBA\u6216\u5DF2\u586B\u5199\u7684\u7FA4 Webhook" };
    }
    return { ok: results.some((r) => r.ok), results };
  }
  function getSnapshot() {
    const s = getSettings?.() || {};
    const now = Date.now();
    const activePair = pairCode && now < pairExpiresAt ? { code: pairCode, expiresInSec: Math.ceil((pairExpiresAt - now) / 1e3) } : null;
    const feishuLink = s.imFeishuAppId ? buildFeishuBotAppLink(s.imFeishuAppId, s.imFeishuDomain || "feishu") : { chatUrl: "", chatQrSvg: "" };
    const qrSnap = qrSession ? {
      ...qrSession,
      expiresInSec: Math.max(0, Math.ceil((qrSession.expiresAt - now) / 1e3))
    } : null;
    const primaryPinned = bindings.feishu.pinnedConvId || bindings.wecom.pinnedConvId || "";
    return {
      enabled: Boolean(s.imBridgeEnabled),
      feishu: {
        enabled: Boolean(s.imFeishuEnabled),
        appId: String(s.imFeishuAppId || ""),
        domain: s.imFeishuDomain || "feishu",
        hasSecret: Boolean(secrets.feishuAppSecret),
        secretMask: maskSecret(secrets.feishuAppSecret),
        ...feishu.getStatus(),
        boundUsers: bindings.feishu.allowedUserIds.length,
        hasPushChat: Boolean(bindings.feishu.pushChatId),
        pinnedConvId: bindings.feishu.pinnedConvId || "",
        chatUrl: feishuLink.chatUrl,
        chatQrSvg: feishuLink.chatQrSvg
      },
      wecom: {
        enabled: Boolean(s.imWecomEnabled),
        botId: String(s.imWecomBotId || ""),
        wsUrl: s.imWecomWsUrl || WECOM_DEFAULT_WS_URL,
        hasSecret: Boolean(secrets.wecomBotSecret),
        secretMask: maskSecret(secrets.wecomBotSecret),
        ...wecom.getStatus(),
        boundUsers: bindings.wecom.allowedUserIds.length,
        hasPushChat: Boolean(bindings.wecom.pushChatId),
        pinnedConvId: bindings.wecom.pinnedConvId || "",
        autoClaimRemainSec: autoClaimUntil.wecom > now && !bindings.wecom.allowedUserIds.length ? Math.ceil((autoClaimUntil.wecom - now) / 1e3) : 0
      },
      webhook: {
        enabled: Boolean(s.imWebhookEnabled),
        hasUrl: Boolean(secrets.webhookUrl),
        urlMask: maskSecret(secrets.webhookUrl),
        kind: detectWebhookKind(secrets.webhookUrl)
      },
      notifyOnDone: s.imNotifyOnDone !== false,
      notifyOnApproval: s.imNotifyOnApproval !== false,
      activeTarget: typeof getActiveTarget === "function" ? getActiveTarget(primaryPinned) || null : null,
      pairing: activePair,
      qrSession: qrSnap,
      logs: logs.slice(0, 20)
    };
  }
  function stopAll() {
    cancelQrOnboarding({ keepState: false });
    feishu.stop();
    wecom.stop();
  }
  return {
    syncFromSettings,
    updateSecrets,
    startQrOnboarding,
    cancelQrOnboarding,
    generatePairingCode,
    clearBindings,
    setPinnedConversation,
    pushNotification,
    handleTurnFinishedEvent,
    handleApprovalPendingEvent,
    sendTestNotification,
    getSnapshot,
    stopAll,
    // Exposed for unit testing protocol framing & inbound command routing
    _handleInboundForTest: handleInboundMessage,
    _handleCardActionForTest: handleCardAction
  };
}
export {
  DirectWebSocket,
  FeishuFragmentAssembler,
  buildFeishuInteractiveCard,
  buildWebhookPayload,
  buildWecomButtonCard,
  createDomesticFetch,
  createImBridgeManager,
  decodePbbp2Frame,
  decodePbbp2Header,
  decodeVarint,
  decodeWecomActionKey,
  encodePbbp2Frame,
  encodePbbp2Header,
  encodeVarint,
  encodeWecomActionKey,
  sendGroupWebhook
};
