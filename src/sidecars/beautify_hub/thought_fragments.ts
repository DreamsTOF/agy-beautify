// @ts-nocheck
// 1:1 migration from thought_fragments.mjs; remove incrementally
/**
 * Deterministic, prefix-stable fragmentation of Chain-of-Thought text.
 * Rules (pure, append-only, whitespace-preserving):
 * - Paragraphs split on blank lines (`\n\n`); separators live in `suffix`.
 * - Completed sentences pack into chunks of >= minSentenceChars (and <= maxChars).
 * - While a paragraph is still streaming, only sealed sentence chunks are marked
 *   `complete: true` (safe to translate now and reuse forever); the unfinished
 *   tail is emitted last with `complete: false` (shown in original text).
 * - When the paragraph completes, its final sealed chunk stays byte-for-byte
 *   identical to streaming chunks; only the remaining tail becomes a final fragment.
 * Invariant 1: fragments.map(f => f.text + f.suffix).join('') === text.
 * Invariant 2: streaming complete chunks are a strict prefix of final chunks.
 */

export const THOUGHT_TR_MAX_CHARS = 4000;

const ABBREV_RE = /(?:\b(?:e\.g|i\.e|etc|vs|cf|al|Fig|fig|Dr|Mr|Ms|Mrs|St|No|nos|Inc|Ltd|Jr|Sr|approx|est)\.)$/i;

function joinPiece(acc, t, suffix) {
  let sep = suffix || '';
  if (sep.startsWith(' ') && /[\u4e00-\u9fff。！？，；：]$/.test(t)) sep = sep.slice(1);
  return acc + t + sep;
}

function pushRange(out, s, start, end, limit) {
  let cursor = start;
  while (cursor < end) {
    let cutEnd = Math.min(end, cursor + limit);
    if (cutEnd < end) {
      if (/[\uD800-\uDBFF]/.test(s.charAt(cutEnd - 1))) cutEnd -= 1;
      const ws = s.slice(cursor, cutEnd).search(/\s+\S*$/);
      if (ws > 0) cutEnd = cursor + ws;
      if (cutEnd <= cursor) cutEnd = Math.min(end, cursor + limit);
    }
    const piece = s.slice(cursor, cutEnd);
    const ws = piece.match(/\s+$/)?.[0] ?? '';
    const text = ws ? piece.slice(0, piece.length - ws.length) : piece;
    let suffix = ws;
    if (cutEnd < end) {
      suffix += s.slice(cutEnd, end).match(/^\s+/)?.[0] ?? '';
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
    if (end >= body.length) continue; // must leave room for a following piece
    if (/\d/.test(body.charAt(wsStart - 1)) && /\d/.test(body.charAt(end))) continue;
    if (ABBREV_RE.test(body.slice(0, wsStart))) continue;
    out.push(end);
  }
  return out;
}

export function splitParagraph(body, isComplete, limit, minChars) {
  const out = [];
  // Sealed sentence chunks: depend ONLY on sentences already present, never on isComplete.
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
    // Mark all tail pieces as complete ONLY if paragraph is complete; while streaming,
    // only oversized limit-bounded chunks (except the very last open piece) are complete.
    for (let i = before; i < out.length; i++) {
      out[i].complete = isComplete || (i < out.length - 1);
    }
    if (out.length === before) out.push({ text: '', suffix: '', complete: isComplete });
  }
  return out;
}

export function reasoningFragments(text, running, maxTextChars = 4000, opts = {}) {
  const source = String(text ?? '');
  const limit = Math.max(64, Math.floor(Number(maxTextChars) || 4000));
  const minChars = Math.max(30, Math.floor(Number(opts.minSentenceChars) || 70));
  const result = [];
  const sepRe = /\r?\n(?:[\t ]*\r?\n)+/g;
  let start = 0;
  while (true) {
    const m = sepRe.exec(source);
    const body = source.slice(start, m?.index ?? source.length);
    const sep = m?.[0] ?? '';
    const isComplete = m !== null || !running;
    const pieces = splitParagraph(body, isComplete, limit, minChars);
    pieces[pieces.length - 1].suffix += sep;
    result.push(...pieces);
    if (!m) return result;
    start = m.index + m[0].length;
  }
}

export function assembleThoughtFragments(text, isFinal, maxTextChars, lookup, opts = {}) {
  const includeTail = opts.includeTail !== false;
  const fragments = reasoningFragments(text, !isFinal, maxTextChars);
  let translated = '', error = '', engine = '', route = '', fallbackReason = '';
  let pending = false, fallback = false, anyOwn = false, allSkipped = true, previewOnly = Boolean(opts.previewOnly), lastLatency = 0;
  for (const f of fragments) {
    if (!f.text.trim()) { translated += f.suffix; continue; }
    if (!f.complete && !includeTail) {
      translated += f.text + f.suffix;
      allSkipped = false;
      continue;
    }
    const pair = lookup(f.text) || {};
    const hit = pair.own || pair.fallback || null;
    if (hit && hit.ok) {
      translated = joinPiece(translated, hit.translated, f.suffix);
      engine = hit.engine || engine; route = hit.route || route;
      fallback = Boolean(hit.fallback); fallbackReason = hit.fallbackReason || fallbackReason;
      lastLatency = Math.max(lastLatency, Number(hit.latencyMs) || 0);
      if (pair.own) { anyOwn = true; if (!hit.skipped) allSkipped = false; }
      else { pending = true; previewOnly = true; allSkipped = false; }
    } else if (hit && !hit.ok) {
      translated += f.text + f.suffix; error = error || hit.error || '思考翻译失败'; allSkipped = false;
    } else {
      translated += f.text + f.suffix; pending = true; allSkipped = false;
    }
  }
  return {
    translated, pending, error, engine, route, fallback, fallbackReason,
    skipped: anyOwn && allSkipped, previewOnly, latencyMs: lastLatency,
  };
}

/**
 * Single-flight fragment translation scheduler.
 * Only translates `complete: true` fragments while streaming (so fragment keys are
 * append-only and never invalidated), plus all fragments when `isFinal` is true.
 */

/**
 * Single-flight fragment translation scheduler.
 * - Only sealed (complete) fragments are translated while streaming, so fragment keys
 *   never change as more text arrives; on isFinal the remaining tail is translated too.
 * - Failed fragments are NOT cached (retried on next update/retry, bounded by attempted set).
 */

/**

 * Single-flight fragment translation coordinator (DSH's ReasoningTranslation pattern).

 * One boolean `pending` lock; loop pulls from the LATEST desired text; a single boolean

 * `dirty` marks whether another pass is needed, checked and released with no `await` in between.

 */

export class ThoughtFragmentScheduler {

  constructor({ translate, onUpdate, reasoningFragments: rf, concurrency = 3, maxChars = 4000, includeTailWhileRunning = true }) {

    this.translateFn = translate;

    this.onUpdate = onUpdate;

    this.rf = rf;

    this.concurrency = Math.max(1, concurrency || 3);

    this.maxChars = maxChars || 4000;

    this.includeTailWhileRunning = includeTailWhileRunning !== false;

    this.cache = new Map();

    this.inflight = new Map();

    this.disposed = false;

    this.pending = false;

    this.dirty = false;

    this.forceNext = false;

    this.failedKeys = new Set();

    this.desired = { text: '', isFinal: true, mode: 'machine' };

  }



  _key(mode, text) { return `${mode}|${text}`; }



  _list(text, isFinal, mode) {

    const frags = this.rf(text, !isFinal, this.maxChars);

    return frags.filter(f => f.text.trim() && (isFinal || this.includeTailWhileRunning || f.complete));

  }



  getState() {

    const d = this.desired;

    const list = this._list(d.text, d.isFinal, d.mode);

    let translated = '', error = '', engine = '', route = '';

    let pendingCount = 0, failedCount = 0, allSkipped = true, anyTranslated = false;

    for (const f of list) {

      const e = this.cache.get(this._key(d.mode, f.text));

      if (e) {

        translated = joinPiece(translated, e.translated, f.suffix);

        engine = e.engine || engine; route = e.route || route;

        anyTranslated = anyTranslated || !e.skipped;

        if (!e.skipped) allSkipped = false;

      } else {

        translated += f.text + f.suffix;

        const k = this._key(d.mode, f.text);

        if (this.failedKeys.has(k)) failedCount++; else pendingCount++;

        allSkipped = false;

      }

    }

    // True pending only if work is actually being fetched (or queued) or untranslated items exist

    return {

      translated,

      pending: pendingCount > 0,

      error: failedCount > 0 && pendingCount === 0 ? '部分片段翻译失败' : '',

      engine: engine || (anyTranslated ? 'machine' : ''),

      route,

      skipped: allSkipped && list.length > 0,

      fallback: false,

      fallbackReason: '',

      previewOnly: false,

      latencyMs: 0,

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

    p = Promise.resolve().then(() => this.translateFn(text, mode, force))

      .then(entry => {

        if (entry && entry.ok) {

          this.cache.set(key, entry);

          this.failedKeys.delete(key);

        } else {

          this.failedKeys.add(key);

        }

      })

      .catch(() => { this.failedKeys.add(key); })

      .finally(() => {

        this.inflight.delete(key);

        // Refresh immediately when a single fragment lands so user sees partial results fast

        this._emit();

      });

    this.inflight.set(key, p);

    return p;

  }



  update({ text, isFinal, mode = 'machine', force = false }) {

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

        const seen = new Set();

        for (const f of list) {

          const k = this._key(d.mode, f.text);

          if (seen.has(k)) continue;

          seen.add(k);

          if (force || (!this.cache.has(k) && !this.inflight.has(k) && !this.failedKeys.has(k))) uniqueTexts.push(f.text);

        }

        // Also await fragments already in flight for this mode

        const inflightSameMode = [];

        for (const [k, p] of this.inflight.entries()) {

          if (k.startsWith(`${d.mode}|`)) inflightSameMode.push(p);

        }

        if (uniqueTexts.length === 0 && inflightSameMode.length === 0) continue;



        // Fetch batches of up to `concurrency` in parallel, then loop to check latest desired text

        for (let i = 0; i < uniqueTexts.length; i += this.concurrency) {

          if (this.disposed) return;

          const batch = uniqueTexts.slice(i, i + this.concurrency).map(t => this._fetchOne(t, d.mode, force));

          await Promise.all(batch);

          this._emit();

        }

        if (inflightSameMode.length) await Promise.all(inflightSameMode);

      }

    } finally {

      // Atomic release: no await between checking dirty and setting pending = false

      this.pending = false;

      this._emit();

      if (this.dirty && !this.disposed) {

        this.update({ ...this.desired });

      }

    }

  }



  dispose() { this.disposed = true; }

}

