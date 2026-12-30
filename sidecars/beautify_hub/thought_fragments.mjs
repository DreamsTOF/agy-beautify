const THOUGHT_TR_MAX_CHARS = 4e3;
const ABBREV_RE = /(?:\b(?:e\.g|i\.e|etc|vs|cf|al|Fig|fig|Dr|Mr|Ms|Mrs|St|No|nos|Inc|Ltd|Jr|Sr|approx|est)\.)$/i;
function joinPiece(acc, t, suffix) {
  let sep = suffix || "";
  if (sep.startsWith(" ") && /[\u4e00-\u9fff。！？，；：]$/.test(t)) sep = sep.slice(1);
  return acc + t + sep;
}
function pushRange(out, s, start, end, limit) {
  let cursor = start;
  while (cursor < end) {
    let cutEnd = Math.min(end, cursor + limit);
    if (cutEnd < end) {
      if (/[\uD800-\uDBFF]/.test(s.charAt(cutEnd - 1))) cutEnd -= 1;
      const ws2 = s.slice(cursor, cutEnd).search(/\s+\S*$/);
      if (ws2 > 0) cutEnd = cursor + ws2;
      if (cutEnd <= cursor) cutEnd = Math.min(end, cursor + limit);
    }
    const piece = s.slice(cursor, cutEnd);
    const ws = piece.match(/\s+$/)?.[0] ?? "";
    const text = ws ? piece.slice(0, piece.length - ws.length) : piece;
    let suffix = ws;
    if (cutEnd < end) {
      suffix += s.slice(cutEnd, end).match(/^\s+/)?.[0] ?? "";
      cursor = cutEnd + (s.slice(cutEnd, end).match(/^\s+/)?.[0]?.length || 0);
    } else {
      cursor = end;
    }
    out.push({ text, suffix, complete: true });
  }
}
function sentenceEnds(body) {
  const out = [];
  const re = /[.!?。！？]+["'”’)\]]*\s+/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const wsStart = m.index + m[0].search(/\s/);
    const end = m.index + m[0].length;
    if (end >= body.length) continue;
    if (/\d/.test(body.charAt(wsStart - 1)) && /\d/.test(body.charAt(end))) continue;
    if (ABBREV_RE.test(body.slice(0, wsStart))) continue;
    out.push(end);
  }
  return out;
}
function splitParagraph(body, isComplete, limit, minChars) {
  const out = [];
  let cursor = 0;
  for (const b of sentenceEnds(body)) {
    if (b - cursor >= minChars) {
      pushRange(out, body, cursor, b, limit);
      cursor = b;
    }
  }
  if (cursor < body.length || out.length === 0) {
    const before = out.length;
    pushRange(out, body, cursor, body.length, limit);
    for (let i = before; i < out.length; i++) {
      out[i].complete = isComplete || i < out.length - 1;
    }
    if (out.length === before) out.push({ text: "", suffix: "", complete: isComplete });
  }
  return out;
}
function reasoningFragments(text, running, maxTextChars = 4e3, opts = {}) {
  const source = String(text ?? "");
  const limit = Math.max(64, Math.floor(Number(maxTextChars) || 4e3));
  const minChars = Math.max(30, Math.floor(Number(opts.minSentenceChars) || 70));
  const result = [];
  const sepRe = /\r?\n(?:[\t ]*\r?\n)+/g;
  let start = 0;
  while (true) {
    const m = sepRe.exec(source);
    const body = source.slice(start, m?.index ?? source.length);
    const sep = m?.[0] ?? "";
    const isComplete = m !== null || !running;
    const pieces = splitParagraph(body, isComplete, limit, minChars);
    pieces[pieces.length - 1].suffix += sep;
    result.push(...pieces);
    if (!m) return result;
    start = m.index + m[0].length;
  }
}
function assembleThoughtFragments(text, isFinal, maxTextChars, lookup, opts = {}) {
  const includeTail = opts.includeTail !== false;
  const fragments = reasoningFragments(text, !isFinal, maxTextChars);
  let translated = "", error = "", engine = "", route = "", fallbackReason = "";
  let pending = false, fallback = false, anyOwn = false, allSkipped = true, previewOnly = Boolean(opts.previewOnly), lastLatency = 0;
  for (const f of fragments) {
    if (!f.text.trim()) {
      translated += f.suffix;
      continue;
    }
    if (!f.complete && !includeTail) {
      translated += f.text + f.suffix;
      allSkipped = false;
      continue;
    }
    const pair = lookup(f.text) || {};
    const hit = pair.own || pair.fallback || null;
    if (hit && hit.ok) {
      translated = joinPiece(translated, hit.translated, f.suffix);
      engine = hit.engine || engine;
      route = hit.route || route;
      fallback = Boolean(hit.fallback);
      fallbackReason = hit.fallbackReason || fallbackReason;
      lastLatency = Math.max(lastLatency, Number(hit.latencyMs) || 0);
      if (pair.own) {
        anyOwn = true;
        if (!hit.skipped) allSkipped = false;
      } else {
        pending = true;
        previewOnly = true;
        allSkipped = false;
      }
    } else if (hit && !hit.ok) {
      translated += f.text + f.suffix;
      error = error || hit.error || "\u601D\u8003\u7FFB\u8BD1\u5931\u8D25";
      allSkipped = false;
    } else {
      translated += f.text + f.suffix;
      pending = true;
      allSkipped = false;
    }
  }
  return {
    translated,
    pending,
    error,
    engine,
    route,
    fallback,
    fallbackReason,
    skipped: anyOwn && allSkipped,
    previewOnly,
    latencyMs: lastLatency
  };
}
class ThoughtFragmentScheduler {
  constructor({ translate, onUpdate, reasoningFragments: rf, concurrency = 3, maxChars = 4e3, includeTailWhileRunning = true }) {
    this.translateFn = translate;
    this.onUpdate = onUpdate;
    this.rf = rf;
    this.concurrency = Math.max(1, concurrency || 3);
    this.maxChars = maxChars || 4e3;
    this.includeTailWhileRunning = includeTailWhileRunning !== false;
    this.cache = /* @__PURE__ */ new Map();
    this.inflight = /* @__PURE__ */ new Map();
    this.disposed = false;
    this.pending = false;
    this.dirty = false;
    this.forceNext = false;
    this.failedKeys = /* @__PURE__ */ new Set();
    this.desired = { text: "", isFinal: true, mode: "machine" };
  }
  _key(mode, text) {
    return `${mode}|${text}`;
  }
  _list(text, isFinal, mode) {
    const frags = this.rf(text, !isFinal, this.maxChars);
    return frags.filter((f) => f.text.trim() && (isFinal || this.includeTailWhileRunning || f.complete));
  }
  getState() {
    const d = this.desired;
    const list = this._list(d.text, d.isFinal, d.mode);
    let translated = "", error = "", engine = "", route = "";
    let pendingCount = 0, failedCount = 0, allSkipped = true, anyTranslated = false;
    for (const f of list) {
      const e = this.cache.get(this._key(d.mode, f.text));
      if (e) {
        translated = joinPiece(translated, e.translated, f.suffix);
        engine = e.engine || engine;
        route = e.route || route;
        anyTranslated = anyTranslated || !e.skipped;
        if (!e.skipped) allSkipped = false;
      } else {
        translated += f.text + f.suffix;
        const k = this._key(d.mode, f.text);
        if (this.failedKeys.has(k)) failedCount++;
        else pendingCount++;
        allSkipped = false;
      }
    }
    return {
      translated,
      pending: pendingCount > 0,
      error: failedCount > 0 && pendingCount === 0 ? "\u90E8\u5206\u7247\u6BB5\u7FFB\u8BD1\u5931\u8D25" : "",
      engine: engine || (anyTranslated ? "machine" : ""),
      route,
      skipped: allSkipped && list.length > 0,
      fallback: false,
      fallbackReason: "",
      previewOnly: false,
      latencyMs: 0
    };
  }
  _emit() {
    if (!this.disposed) this.onUpdate(this.getState());
  }
  _fetchOne(text, mode, force) {
    const key = this._key(mode, text);
    if (!force && this.cache.has(key)) return Promise.resolve(this.cache.get(key));
    if (this.inflight.has(key)) return this.inflight.get(key);
    let p;
    p = Promise.resolve().then(() => this.translateFn(text, mode, force)).then((entry) => {
      if (entry && entry.ok) {
        this.cache.set(key, entry);
        this.failedKeys.delete(key);
      } else {
        this.failedKeys.add(key);
      }
    }).catch(() => {
      this.failedKeys.add(key);
    }).finally(() => {
      this.inflight.delete(key);
      this._emit();
    });
    this.inflight.set(key, p);
    return p;
  }
  update({ text, isFinal, mode = "machine", force = false }) {
    if (this.disposed) return Promise.resolve();
    this.desired = { text, isFinal, mode };
    if (force) this.forceNext = true;
    this.failedKeys.clear();
    this.dirty = true;
    this._emit();
    if (this.pending) return this.idlePromise || Promise.resolve();
    this.pending = true;
    this.idlePromise = this._loop();
    return this.idlePromise;
  }
  retry() {
    if (!this.desired) return Promise.resolve();
    return this.update({ ...this.desired, force: true });
  }
  async _loop() {
    try {
      while (this.dirty && !this.disposed) {
        this.dirty = false;
        const force = this.forceNext;
        this.forceNext = false;
        const d = this.desired;
        const list = this._list(d.text, d.isFinal, d.mode);
        const uniqueTexts = [];
        const seen = /* @__PURE__ */ new Set();
        for (const f of list) {
          const k = this._key(d.mode, f.text);
          if (seen.has(k)) continue;
          seen.add(k);
          if (force || !this.cache.has(k) && !this.inflight.has(k) && !this.failedKeys.has(k)) uniqueTexts.push(f.text);
        }
        const inflightSameMode = [];
        for (const [k, p] of this.inflight.entries()) {
          if (k.startsWith(`${d.mode}|`)) inflightSameMode.push(p);
        }
        if (uniqueTexts.length === 0 && inflightSameMode.length === 0) continue;
        for (let i = 0; i < uniqueTexts.length; i += this.concurrency) {
          if (this.disposed) return;
          const batch = uniqueTexts.slice(i, i + this.concurrency).map((t) => this._fetchOne(t, d.mode, force));
          await Promise.all(batch);
          this._emit();
        }
        if (inflightSameMode.length) await Promise.all(inflightSameMode);
      }
    } finally {
      this.pending = false;
      this._emit();
      if (this.dirty && !this.disposed) {
        this.update({ ...this.desired });
      }
    }
  }
  dispose() {
    this.disposed = true;
  }
}
export {
  THOUGHT_TR_MAX_CHARS,
  ThoughtFragmentScheduler,
  assembleThoughtFragments,
  reasoningFragments,
  splitParagraph
};
