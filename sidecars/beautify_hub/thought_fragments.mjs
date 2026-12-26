/**
 * Whitespace-preserving fragmentation of streaming reasoning text (zero-dependency ESM).
 * Complete paragraphs are translated once; long paragraphs are split at request-sized
 * boundaries while preserving separators and UTF-16 surrogate pairs; the unfinished
 * tail stays in the original language until it completes or the turn ends.
 */

export const THOUGHT_TR_MAX_CHARS = 4000;

/**
 * Split reasoning into paragraphs and request-sized fragments.
 * @param {string} text - original reasoning, including its exact whitespace.
 * @param {boolean} running - whether the final paragraph may still grow.
 * @param {number} maxTextChars - translator's configured UTF-16 request limit.
 * @returns {{ text: string, suffix: string, complete: boolean }[]}
 */
export function reasoningFragments(text, running, maxTextChars = 4000) {
  const source = String(text ?? '');
  const limit = Math.max(64, Math.floor(Number(maxTextChars) || 4000));
  const result = [];
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  let start = 0;
  while (true) {
    const match = separator.exec(source);
    let remaining = source.slice(start, match?.index ?? source.length);
    while (remaining.length > limit) {
      let cut = limit;
      // Never split a UTF-16 surrogate pair.
      if (/[\uD800-\uDBFF]/.test(remaining.charAt(cut - 1))) cut -= 1;
      // Prefer a natural boundary near the end of the window.
      const whitespace = remaining.slice(0, cut).search(/\s+\S*$/);
      if (whitespace > 0) cut = whitespace;
      if (cut <= 0) cut = Math.min(limit, remaining.length);
      const piece = remaining.slice(0, cut);
      remaining = remaining.slice(cut);
      const suffix = remaining.match(/^\s+/)?.[0] ?? '';
      remaining = remaining.slice(suffix.length);
      result.push({ text: piece, suffix, complete: true });
    }
    result.push({ text: remaining, suffix: match?.[0] ?? '', complete: match !== null || !running });
    if (match === null) return result;
    start = match.index + match[0].length;
  }
}

/**
 * Join fragments back into one string, replacing translated fragments and keeping the rest.
 * @param {{ text: string, suffix: string }[]} fragments
 * @param {(fragment: { text: string, suffix: string, complete: boolean }) => string | undefined} lookup
 * @returns {string}
 */
export function assembleFragments(fragments, lookup) {
  let out = '';
  for (const fragment of fragments) {
    const hit = lookup(fragment);
    out += (typeof hit === 'string' ? hit : fragment.text) + fragment.suffix;
  }
  return out;
}

/**
 * Assemble displayed text from per-fragment translation cache entries.
 * Own entries win; a fallback entry (e.g. machine preview during AI polishing) is shown
 * while the own translation is still pending. Missing fragments keep their original text.
 * @param {string} text - original reasoning.
 * @param {boolean} isFinal - whether the final paragraph is complete.
 * @param {number} maxTextChars - request limit used for splitting.
 * @param {(fragment: string) => { own?: object, fallback?: object }} lookup
 * @param {{ previewOnly?: boolean, includeTail?: boolean }} [opts] - includeTail=false keeps the unfinished tail in its original language.
 * @returns {{ translated: string, pending: boolean, error: string, engine: string, route: string, fallback: boolean, fallbackReason: string, skipped: boolean, previewOnly: boolean, latencyMs: number }}
 */
export function assembleThoughtFragments(text, isFinal, maxTextChars, lookup, opts = {}) {
  const includeTail = opts.includeTail !== false;
  const fragments = reasoningFragments(text, !isFinal, maxTextChars);
  let translated = '';
  let pending = false;
  let error = '';
  let engine = '';
  let route = '';
  let fallback = false;
  let fallbackReason = '';
  let anyOwn = false;
  let allSkipped = true;
  let anyTailSkipped = false;
  let previewOnly = Boolean(opts.previewOnly);
  let lastLatency = 0;
  for (const f of fragments) {
    if (!f.complete && !includeTail) {
      translated += f.text + f.suffix;
      allSkipped = false;
      anyTailSkipped = true;
      continue;
    }
    const pair = lookup(f.text) || {};
    const own = pair.own || null;
    const fb = own ? null : (pair.fallback || null);
    const hit = own || fb;
    if (hit && hit.ok) {
      translated += hit.translated + f.suffix;
      engine = hit.engine || engine;
      route = hit.route || route;
      fallback = Boolean(hit.fallback);
      fallbackReason = hit.fallbackReason || fallbackReason;
      lastLatency = Math.max(lastLatency, Number(hit.latencyMs) || 0);
      if (own) {
        anyOwn = true;
        if (!own.skipped) allSkipped = false;
      } else {
        pending = true;
        previewOnly = true;
        allSkipped = false;
      }
    } else if (hit && !hit.ok) {
      translated += f.text + f.suffix;
      error = error || hit.error || '思考翻译失败';
      allSkipped = false;
    } else {
      translated += f.text + f.suffix;
      pending = true;
      allSkipped = false;
    }
  }
  return {
    translated,
    pending: pending || (anyTailSkipped && !anyOwn),
    error,
    engine,
    route,
    fallback,
    fallbackReason,
    skipped: anyOwn && allSkipped,
    previewOnly,
    latencyMs: lastLatency,
  };
}