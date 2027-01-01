'use strict';
/**
 * openvibe-sdk/timed-pieces — sound in, timed words out, the same way for every caller (plan-captions-1223, steps 2-4).
 *
 *   const cutter = createCutter({ t0: streamMs });              // times are the source's clock, in ms
 *   for (const level of levels(pcm16)) { const piece = cutter.push(level); if (piece) send(piece); }
 *   const words = createPieceWords({ valkey, run: (piece, opts) => transcribeJob(piece, opts) });
 *   const timed = await words.of({ ...piece, bytes }, { model: 'whisper-small', language: 'en' });
 *   const all = joinWords([{ ...pieceA, words: a }, { ...pieceB, words: b }]);
 *
 * Cut on silence: a piece is minMs to maxMs (6 to 14 s) long and ends inside a pause (pauseMs of frames under
 * `quiet`). With no pause by maxMs it ends there and the next piece starts overlapMs (0.5 s) earlier, so a word cut
 * in two is heard whole once. joinWords keeps each word in an overlap once: the same word in both pieces is matched
 * by its text and time (nearest first, so "no no" stays two words, and each text on its own, so "yes no" heard as
 * "no yes" keeps both), and an unmatched word is kept by the piece it
 * sits in the middle of, so a word cut at a piece's edge is dropped there.
 *
 * Result cache: words are kept 7 days by sha256 + model + language + options (piece-relative, moved to each piece's
 * own t0 when answered), one run for two equal pieces at once, in one process and across workers, however long the
 * run takes: the worker running it renews its lock (lockMs, 2 min) and the others wait while it is held, taking over
 * when the run fails or the lock runs out (waitMs, 2 min, bounds the wait only while Valkey cannot be asked). A run has
 * runMs (10 min) to answer, with this module's cache or one given as `cache`: past it, its signal is aborted, of() throws
 * timed_words.timeout and a waiting worker takes over, so a transcription that never settles does not hold every retry.
 * A waiter follows each worker that takes the lock for at most runMs + waitMs, counted from when that worker took it. The bytes are copied when
 * of() is called and that copy is what is hashed and handed to run. A silent piece is answered [] with no run. Only a
 * list of valid words is kept: a run that throws or answers anything else is not cached and is thrown.
 */
const crypto = require('crypto');
const { createCache } = require('./cache');
const { OpenVibeError } = require('./core/errors');

/** Loudness per frame (RMS, 0..1) of 16-bit little-endian mono PCM; a last part frame is left out. */
function levels(pcm, { sampleRate = 16000, frameMs = 20 } = {}) {
    const n = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
    const count = Math.floor(pcm.length / 2);
    const out = [];
    for (let i = 0; i + n <= count; i += n) {
        let sum = 0;
        for (let j = i; j < i + n; j++) { const s = pcm.readInt16LE(j * 2) / 32768; sum += s * s; }
        out.push(Math.sqrt(sum / n));
    }
    return out;
}

/** push(level) per frame → a closed piece { t0, t1, silent } or null; flush() → the open piece or null. */
function createCutter({ t0 = 0, frameMs = 20, minMs = 6000, maxMs = 14000, overlapMs = 500, pauseMs = 300, quiet = 0.01 } = {}) {
    if (!(minMs > 0 && maxMs >= minMs && overlapMs >= 0 && overlapMs < minMs && pauseMs >= frameMs)) throw new RangeError('timed-pieces: need 0 < minMs <= maxMs, 0 <= overlapMs < minMs, pauseMs >= frameMs');
    // Internal positions advance only with frames. Optional segment anchors map those positions back to the source and
    // wall clocks, without counting missing time as frames or moving later positions into an earlier segment.
    let start = t0, t = t0, quietSince = null, frames = [];   // frames of the open piece: { t, loud }
    let anchors = null, lastIndex = null, lead = 0;
    // A segment can end between frames. The caller carries those samples into the next
    // level, or includes them in the piece it drains on a gap or at the end.
    const position = (pendingMs) => {
        if (!Number.isFinite(pendingMs) || pendingMs < 0 || pendingMs >= frameMs) throw new RangeError('timed-pieces: pendingMs must be less than one frame');
        return t + pendingMs;
    };
    const clockAt = (list, pos, wall = false) => {
        let a = list[0];
        for (const x of list) { if (x.pos > pos) break; a = x; }
        const base = wall ? a.wallT0 : a.t0;
        return base == null ? null : base + pos - a.pos;
    };
    const close = (end, next, atPause = true) => {
        const silent = !frames.some((f) => f.t < end && f.loud);
        let piece = { t0: start, t1: end, silent };
        if (anchors) {
            const list = anchors.slice(), from = start, durationMs = end - from;
            const at = (ms) => clockAt(list, from + Math.max(0, Math.min(durationMs, ms)));
            const wallAt = (ms) => clockAt(list, from + Math.max(0, Math.min(durationMs, ms)), true);
            piece = { t0: at(0), t1: at(durationMs), silent, durationMs, wallT0: wallAt(0), wallT1: wallAt(durationMs), at, wallAt, atPause, overlapMs: lead };
            // Keep the anchor covering the next piece's first frame, and every later anchor.
            anchors = anchors.filter((a, i) => i === anchors.length - 1 || anchors[i + 1].pos > next);
        }
        frames = frames.filter((f) => f.t >= next);
        start = next;
        lead = end - next;
        return piece;
    };
    return {
        // Declare the start of a segment before feeding its numeric frame levels. A missing index or a source-clock
        // jump over one second closes the previous piece; adjacent segments can have a small clock discontinuity.
        segment({ index = null, t0: sourceT0, wallT0 = null, pendingMs = 0 } = {}) {
            if (!Number.isFinite(sourceT0) || (wallT0 != null && !Number.isFinite(wallT0)) || (index != null && !Number.isInteger(index))) throw new TypeError('timed-pieces: a segment needs a finite t0 and optional finite wallT0 and integer index');
            const pos = position(pendingMs);
            const gap = (lastIndex != null && index != null && index !== lastIndex + 1)
                || (anchors && Math.abs(sourceT0 - clockAt(anchors, pos)) > 1000);
            const previous = gap && pos > start ? close(pos, pos) : null;
            if (gap) { t = pos; anchors = null; quietSince = null; lead = 0; }
            if (!anchors) anchors = start < t ? [{ pos: start, t0: start, wallT0: null }] : [];
            // A segment with no frames must not leave an older anchor at the same internal position.
            if (anchors.length && anchors[anchors.length - 1].pos === pos) anchors.pop();
            anchors.push({ pos, t0: sourceT0, wallT0 });
            lastIndex = index;
            return previous;
        },
        push(level) {
            const loud = !(level < quiet);
            frames.push({ t, loud });
            t += frameMs;
            quietSince = loud ? null : (quietSince ?? t - frameMs);
            const half = Math.floor(pauseMs / 2 / frameMs) * frameMs;
            if (t - start >= minMs && quietSince != null && t - Math.max(quietSince, start) >= pauseMs) {
                const cut = Math.max(start + minMs, t - half);
                return close(cut, cut);
            }
            if (t - start >= maxMs) return close(t, t - overlapMs, false);
            return null;
        },
        flush(pendingMs = 0) {
            if (anchors) t = position(pendingMs);
            const piece = t > start ? close(t, t) : null;
            if (anchors) { anchors = null; lastIndex = null; quietSince = null; lead = 0; }
            return piece;
        },
    };
}

const mid = (w) => (w.t0 + w.t1) / 2;
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '');
const byTime = (a, b) => a.t0 - b.t0 || a.t1 - b.t1;

/**
 * Which words of a and b are the same word: each used once, equal text and mids within toleranceMs. Of all such
 * matchings the one with the most pairs wins, and among those the smallest total distance, so an earlier word never
 * takes the match a later word is closer to (a spoken "no" is not lost to the "no" before it). Only words of one text
 * can pair, so each text is matched on its own: the two pieces may hear different words in a different order ("yes no"
 * and "no yes") and both words still pair. Within one text an ordered matching is as good as any (two crossed pairs of
 * points on a line uncross into two pairs no farther apart), so each text is matched in the order of its words' mids.
 */
function matchWords(a, b, toleranceMs) {
    const groups = new Map();   // text -> [indexes in a, indexes in b]
    const add = (list, side) => list.forEach((w, i) => {
        const t = norm(w.text);
        if (!groups.has(t)) groups.set(t, [[], []]);
        groups.get(t)[side].push(i);
    });
    add(a, 0); add(b, 1);
    const pairs = [];
    for (const [ia, ib] of groups.values()) {
        if (!ia.length || !ib.length) continue;
        ia.sort((x, y) => mid(a[x]) - mid(a[y])); ib.sort((x, y) => mid(b[x]) - mid(b[y]));
        for (const [i, j] of matchInOrder(ia.map((i) => a[i]), ib.map((j) => b[j]), toleranceMs)) pairs.push([ia[i], ib[j]]);
    }
    return pairs;
}

/** The ordered matching of words of one text: the most pairs, then the smallest total distance. */
function matchInOrder(a, b, toleranceMs) {
    const cost = (i, j) => {
        const d = Math.abs(mid(a[i]) - mid(b[j]));
        return d <= toleranceMs && norm(a[i].text) === norm(b[j].text) ? d : -1;
    };
    const better = (x, y) => x.n > y.n || (x.n === y.n && x.d < y.d);
    const best = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(null));
    for (let i = 0; i <= a.length; i++) for (let j = 0; j <= b.length; j++) {
        if (!i || !j) { best[i][j] = { n: 0, d: 0, how: '' }; continue; }
        let cur = best[i - 1][j], how = 'a';
        if (better(best[i][j - 1], cur)) { cur = best[i][j - 1]; how = 'b'; }
        const c = cost(i - 1, j - 1);
        if (c >= 0) {
            const both = { n: best[i - 1][j - 1].n + 1, d: best[i - 1][j - 1].d + c };
            if (better(both, cur)) { cur = both; how = 'ab'; }
        }
        best[i][j] = { n: cur.n, d: cur.d, how };
    }
    const pairs = [];
    for (let i = a.length, j = b.length; i && j;) {
        const { how } = best[i][j];
        if (how === 'ab') { pairs.push([i - 1, j - 1]); i--; j--; } else if (how === 'a') i--; else j--;
    }
    return pairs;
}

/** One list of words from pieces in order ([{ t0, t1, words }], source clock), each overlap's words kept once. */
function joinWords(pieces, { toleranceMs = 300 } = {}) {
    let out = [], end = -Infinity;
    for (const piece of pieces) {
        const words = [...(piece.words || [])].sort(byTime);
        const from = piece.t0, to = end;
        if (to <= from) out.push(...words);
        else {
            const m = (from + to) / 2;
            const before = out.filter((w) => w.t1 <= from), a = out.filter((w) => w.t1 > from).sort(byTime);
            const b = words.filter((w) => w.t0 < to), after = words.filter((w) => w.t0 >= to);
            const kept = [];
            const pairs = matchWords(a, b, toleranceMs);   // [i of a, j of b] of the same word heard by both
            const aTo = new Map(pairs), bUsed = new Set(pairs.map(([, j]) => j));
            a.forEach((w, i) => {
                if (aTo.has(i)) kept.push((mid(w) + mid(b[aTo.get(i)])) / 2 < m ? w : b[aTo.get(i)]);
                else if (mid(w) < m) kept.push(w);
            });
            b.forEach((v, j) => { if (!bUsed.has(j) && mid(v) >= m) kept.push(v); });
            out = [...before, ...kept.sort(byTime), ...after];
        }
        end = Math.max(end, piece.t1);
    }
    return out;
}

const validWord = (w) => w && Number.isFinite(w.t0) && Number.isFinite(w.t1) && w.t0 >= 0 && w.t1 >= w.t0 && typeof w.text === 'string'
    && (w.p === undefined || (Number.isFinite(w.p) && w.p >= 0 && w.p <= 1));
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v && typeof v === 'object'
    ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v));

/** words.of(piece, { model, language, options }) → timed words on the source clock; words.stats() → counts. */
function createPieceWords({ run, valkey = null, cache = null, ttlSec = 7 * 86400, lockMs = 120_000, waitMs = 120_000, runMs = 600_000, log = console } = {}) {
    if (typeof run !== 'function') throw new TypeError('timed-pieces: run(piece, { model, language, options, signal }) is required');
    if (!(runMs > 0)) throw new RangeError('timed-pieces: runMs must be above 0');
    const store = cache || createCache({ valkey, namespace: 'timed-pieces', ttlSec, lockMs, waitMs, followLock: true, loadMs: runMs, log });
    const stats = { pieces: 0, ran: 0, cached: 0, silent: 0, failed: 0 };
    return {
        async of(piece, { model, language = '', options = {} } = {}) {
            if (typeof model !== 'string' || !model) throw new TypeError('timed-pieces: a model is required');
            if (!piece || !Number.isFinite(piece.t0)) throw new TypeError('timed-pieces: a piece needs its t0 on the source clock');
            stats.pieces++;
            if (piece.silent) { stats.silent++; return []; }
            // The caller may reuse its buffer (a ring of sound) while the cache is asked and while run works: one copy,
            // taken now, is what is hashed and what run is given, so a key never names bytes it did not hash.
            let sha = piece.sha256, bytes;
            if (piece.bytes !== undefined) {
                if (!(piece.bytes instanceof Uint8Array)) throw new TypeError('timed-pieces: a piece\'s bytes are a Buffer or Uint8Array');
                bytes = Buffer.from(piece.bytes);
                const hash = crypto.createHash('sha256').update(bytes).digest('hex');
                if (sha !== undefined && sha !== hash) throw new OpenVibeError({ code: 'timed_words.invalid', message: 'timed-pieces: the piece\'s sha256 is not the hash of its bytes' });
                sha = hash;
            } else if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) throw new TypeError('timed-pieces: a piece needs its bytes or its sha256');
            const t0 = piece.t0, given = bytes ? { ...piece, bytes, sha256: sha } : { ...piece };
            const key = crypto.createHash('sha256').update(stable([sha, model, language, options])).digest('hex');
            let ran = false;
            let rel;
            try {
                rel = await store.getOrSet(key, ttlSec, async ({ signal: outer } = {}) => {
                    ran = true; stats.ran++;
                    // runMs is kept here, whatever cache was given: a cache made elsewhere may have no loadMs, and a run
                    // that never settles would then hold its key (and every retry of it) for good. The cache's own
                    // signal, when it has one, is passed on.
                    // When the cache aborts first, the race settles at once, so its runMs timer is cleared and does not
                    // keep the process alive after the caller has its error.
                    const ctl = new AbortController();
                    let deadline, stop;
                    const overdue = new Promise((_, reject) => {
                        stop = reject;
                        deadline = setTimeout(() => {
                            const err = new OpenVibeError({ code: 'timed_words.timeout', message: `timed-pieces: the run did not answer within ${runMs} ms`, retryable: true });
                            ctl.abort(err);
                            reject(err);
                        }, runMs);
                    });
                    const pass = () => { ctl.abort(outer.reason); stop(outer.reason); };
                    if (outer) { if (outer.aborted) pass(); else outer.addEventListener('abort', pass, { once: true }); }
                    let words;
                    try {
                        words = await Promise.race([(async () => run(given, { model, language, options, signal: ctl.signal }))(), overdue]);
                    } finally {
                        clearTimeout(deadline);
                        if (outer) outer.removeEventListener('abort', pass);
                    }
                    if (!Array.isArray(words) || !words.every(validWord)) throw new OpenVibeError({ code: 'timed_words.invalid', message: 'timed-pieces: the run did not answer a list of { t0, t1, text, p } words' });
                    return words.map(({ t0, t1, text, p }) => (p === undefined ? { t0, t1, text } : { t0, t1, text, p }));
                });
            } catch (err) {
                stats.failed++;
                if (err && err.code === 'cache.load_timeout') throw new OpenVibeError({ code: 'timed_words.timeout', message: `timed-pieces: the run did not answer within ${runMs} ms`, retryable: true, cause: err });
                throw err;
            }
            if (!ran) stats.cached++;
            return rel.map((w) => ({ ...w, t0: w.t0 + t0, t1: w.t1 + t0 }));
        },
        stats: () => ({ ...stats }),
    };
}

module.exports = { levels, createCutter, joinWords, createPieceWords };
