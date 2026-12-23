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
 * by its text and time (nearest first, so "no no" stays two words), and an unmatched word is kept by the piece it
 * sits in the middle of, so a word cut at a piece's edge is dropped there.
 *
 * Result cache: words are kept 7 days by sha256 + model + language + options (piece-relative, moved to each piece's
 * own t0 when answered), one run for two equal pieces at once. A silent piece is answered [] with no run. Only a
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
    let start = t0, t = t0, quietSince = null, frames = [];   // frames of the open piece: { t, loud }
    const close = (end, next) => {
        const piece = { t0: start, t1: end, silent: !frames.some((f) => f.t < end && f.loud) };
        frames = frames.filter((f) => f.t >= next);
        start = next;
        return piece;
    };
    return {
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
            if (t - start >= maxMs) return close(t, t - overlapMs);
            return null;
        },
        flush() { return t > start ? close(t, t) : null; },
    };
}

const mid = (w) => (w.t0 + w.t1) / 2;
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '');
const byTime = (a, b) => a.t0 - b.t0 || a.t1 - b.t1;

/** One list of words from pieces in order ([{ t0, t1, words }], source clock), each overlap's words kept once. */
function joinWords(pieces, { toleranceMs = 300 } = {}) {
    let out = [], end = -Infinity;
    for (const piece of pieces) {
        const words = [...(piece.words || [])].sort(byTime);
        const from = piece.t0, to = end;
        if (to <= from) out.push(...words);
        else {
            const m = (from + to) / 2;
            const before = out.filter((w) => w.t1 <= from), a = out.filter((w) => w.t1 > from);
            const b = words.filter((w) => w.t0 < to), after = words.filter((w) => w.t0 >= to);
            const used = new Set(), kept = [];
            for (const w of a) {
                let best = -1;
                b.forEach((v, i) => {
                    const d = Math.abs(mid(v) - mid(w));
                    if (!used.has(i) && d <= toleranceMs && norm(v.text) === norm(w.text) && (best < 0 || d < Math.abs(mid(b[best]) - mid(w)))) best = i;
                });
                if (best >= 0) { used.add(best); kept.push((mid(w) + mid(b[best])) / 2 < m ? w : b[best]); } else if (mid(w) < m) kept.push(w);
            }
            b.forEach((v, i) => { if (!used.has(i) && mid(v) >= m) kept.push(v); });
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
function createPieceWords({ run, valkey = null, cache = null, ttlSec = 7 * 86400, log = console } = {}) {
    if (typeof run !== 'function') throw new TypeError('timed-pieces: run(piece, { model, language, options }) is required');
    const store = cache || createCache({ valkey, namespace: 'timed-pieces', ttlSec, log });
    const stats = { pieces: 0, ran: 0, cached: 0, silent: 0, failed: 0 };
    return {
        async of(piece, { model, language = '', options = {} } = {}) {
            if (typeof model !== 'string' || !model) throw new TypeError('timed-pieces: a model is required');
            if (!piece || !Number.isFinite(piece.t0)) throw new TypeError('timed-pieces: a piece needs its t0 on the source clock');
            stats.pieces++;
            if (piece.silent) { stats.silent++; return []; }
            const sha = piece.sha256 || crypto.createHash('sha256').update(piece.bytes).digest('hex');
            const key = crypto.createHash('sha256').update(stable([sha, model, language, options])).digest('hex');
            let ran = false;
            let rel;
            try {
                rel = await store.getOrSet(key, ttlSec, async () => {
                    ran = true; stats.ran++;
                    const words = await run(piece, { model, language, options });
                    if (!Array.isArray(words) || !words.every(validWord)) throw new OpenVibeError({ code: 'timed_words.invalid', message: 'timed-pieces: the run did not answer a list of { t0, t1, text, p } words' });
                    return words.map(({ t0, t1, text, p }) => (p === undefined ? { t0, t1, text } : { t0, t1, text, p }));
                });
            } catch (err) { stats.failed++; throw err; }
            if (!ran) stats.cached++;
            return rel.map((w) => ({ ...w, t0: w.t0 + piece.t0, t1: w.t1 + piece.t0 }));
        },
        stats: () => ({ ...stats }),
    };
}

module.exports = { levels, createCutter, joinWords, createPieceWords };
