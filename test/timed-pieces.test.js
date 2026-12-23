'use strict';
/**
 * timed-pieces: pieces of 6 to 14 s end in a pause; with no pause they overlap by 0.5 s; silence makes silent pieces
 * answered with no run; joinWords keeps each overlap word once and a repeated word ("no no") twice; words are cached
 * by hash + model + language + options and moved to each piece's own time; a failed or empty-handed run is not cached.
 */
const assert = require('node:assert/strict');
const { run, sleep } = require('./helpers');
const { levels, createCutter, joinWords, createPieceWords } = require('../src/timed-pieces');

const quiet = { log() {}, warn() {}, error() {} };
// A level per 20 ms frame: [ms, loud?] runs.
const track = (...runs) => runs.flatMap(([ms, loud]) => Array(ms / 20).fill(loud ? 0.2 : 0.001));
const cutAll = (frames, opts) => {
    const c = createCutter(opts);
    const out = [];
    for (const l of frames) { const p = c.push(l); if (p) out.push(p); }
    const last = c.flush();
    if (last) out.push(last);
    return out;
};
const w = (t0, t1, text) => ({ t0, t1, text });

const tests = [
    ['levels: RMS per frame of 16-bit PCM', async () => {
        const pcm = Buffer.alloc(16000 * 2 * 0.05);   // 50 ms at 16 kHz: two whole 20 ms frames
        for (let i = 320; i < 640; i++) pcm.writeInt16LE(i % 2 ? 16384 : -16384, i * 2);
        const l = levels(pcm);
        assert.equal(l.length, 2);
        assert.equal(l[0], 0);
        assert.ok(Math.abs(l[1] - 0.5) < 1e-9);
    }],
    ['cutter: a piece ends in the first pause after 6 s, on the source clock', async () => {
        const pieces = cutAll(track([7000, true], [600, false], [5000, true]), { t0: 50_000 });
        assert.equal(pieces.length, 2);
        assert.equal(pieces[0].t0, 50_000);
        assert.ok(pieces[0].t1 > 57_000 && pieces[0].t1 < 57_600, `ends inside the pause: ${pieces[0].t1}`);
        assert.equal(pieces[1].t0, pieces[0].t1, 'no overlap after a pause');
        assert.equal(pieces[1].t1, 62_600);
        assert.ok(pieces.every((p) => !p.silent));
    }],
    ['cutter: a pause before 6 s is not a cut; no pause cuts at 14 s with 0.5 s of overlap', async () => {
        const pieces = cutAll(track([3000, true], [600, false], [25_000, true]));
        assert.equal(pieces[0].t0, 0);
        assert.equal(pieces[0].t1, 14_000);
        assert.equal(pieces[1].t0, 13_500);
        assert.equal(pieces[1].t1, 27_500);
        for (const p of pieces.slice(0, -1)) assert.ok(p.t1 - p.t0 >= 6000 && p.t1 - p.t0 <= 14_000);
    }],
    ['cutter: silence makes silent pieces of at least 6 s, and speech after it is not silent', async () => {
        const pieces = cutAll(track([20_000, false], [7000, true], [400, false]));
        const silent = pieces.slice(0, -1).filter((p) => p.silent);   // the last, flushed piece may be shorter
        assert.ok(silent.length >= 2);
        for (const p of silent) assert.ok(p.t1 - p.t0 >= 6000 && p.t1 - p.t0 <= 14_000, `${p.t0}-${p.t1}`);
        const speech = pieces.find((p) => p.t0 <= 21_000 && p.t1 >= 26_000);
        assert.ok(speech && !speech.silent);
        assert.throws(() => createCutter({ minMs: 6000, overlapMs: 6000 }), RangeError);
    }],
    ['joinWords: a repeated word in the overlap stays twice, every other overlap word once', async () => {
        // Piece A 0-14 s, piece B from 13.5 s: both heard "no no" in the overlap, B's times 30 ms later.
        const a = { t0: 0, t1: 14_000, words: [w(12_800, 13_300, 'I'), w(13_550, 13_700, 'no'), w(13_800, 13_950, 'no'), w(13_960, 14_000, 'wh')] };
        const b = { t0: 13_500, t1: 20_000, words: [w(13_580, 13_730, 'no'), w(13_830, 13_980, 'No,'), w(13_990, 14_300, 'what'), w(14_400, 14_900, 'now')] };
        const out = joinWords([a, b]);
        assert.deepEqual(out.map((x) => x.text.toLowerCase().replace(/[^a-z]/g, '')), ['i', 'no', 'no', 'what', 'now']);
        for (let i = 1; i < out.length; i++) assert.ok(out[i].t0 >= out[i - 1].t0);
        // B started inside the first "no" and missed it: its one "no" is the second one, matched by time, not by text.
        const missed = joinWords([
            { t0: 0, t1: 14_000, words: [w(13_450, 13_600, 'no'), w(13_800, 13_950, 'no')] },
            { t0: 13_500, t1: 20_000, words: [w(13_830, 13_980, 'no'), w(14_100, 14_400, 'way')] },
        ]);
        assert.deepEqual(missed.map((x) => [x.text, x.t0]), [['no', 13_450], ['no', 13_830], ['way', 14_100]]);
        // A heard the first word as "know": its "no" pairs with B's nearest "no", not the first one in reach.
        const near = joinWords([
            { t0: 0, t1: 14_000, words: [w(13_550, 13_650, 'know'), w(13_800, 13_900, 'no')] },
            { t0: 13_500, t1: 20_000, words: [w(13_580, 13_680, 'no'), w(13_820, 13_920, 'no')] },
        ]);
        assert.deepEqual(near.map((x) => [x.text, x.t0]), [['know', 13_550], ['no', 13_820]]);
    }],
    ['joinWords: a word right on the middle of the overlap is kept once whatever its times', async () => {
        for (const [ta, tb] of [[13_740, 13_760], [13_760, 13_740]]) {
            const out = joinWords([{ t0: 0, t1: 14_000, words: [w(ta - 100, ta + 100, 'hello')] }, { t0: 13_500, t1: 20_000, words: [w(tb - 100, tb + 100, 'hello')] }]);
            assert.deepEqual(out.map((x) => x.text), ['hello']);
        }
        assert.deepEqual(joinWords([{ t0: 0, t1: 6000, words: [w(100, 200, 'a')] }, { t0: 6000, t1: 9000, words: [w(6100, 6200, 'a')] }]).length, 2, 'no overlap: both kept');
    }],
    ['words: the same sound is run once, cached by hash + model + language + options, moved to each piece', async () => {
        let runs = 0;
        const words = createPieceWords({ log: quiet, run: async () => { runs++; await sleep(20); return [{ t0: 100, t1: 400, text: 'hi', p: 0.9 }]; } });
        const bytes = Buffer.from('ten seconds of sound');
        const [x, y] = await Promise.all([words.of({ t0: 1000, bytes }, { model: 'm' }), words.of({ t0: 50_000, bytes }, { model: 'm' })]);
        assert.equal(runs, 1, 'two equal pieces at once: one run');
        assert.deepEqual(x, [{ t0: 1100, t1: 1400, text: 'hi', p: 0.9 }]);
        assert.deepEqual(y, [{ t0: 50_100, t1: 50_400, text: 'hi', p: 0.9 }]);
        await words.of({ t0: 0, bytes }, { model: 'm', language: 'de' });
        await words.of({ t0: 0, bytes }, { model: 'm', options: { prompt: 'x' } });
        await words.of({ t0: 0, bytes }, { model: 'other' });
        assert.equal(runs, 4);
        assert.equal((await words.of({ t0: 0, bytes }, { model: 'm', options: { a: 1, b: 2 } })).length, 1);
        await words.of({ t0: 0, bytes }, { model: 'm', options: { b: 2, a: 1 } });
        assert.equal(runs, 5, 'options are compared, not their key order');
    }],
    ['words: a silent piece is answered with no run', async () => {
        let runs = 0;
        const words = createPieceWords({ log: quiet, run: async () => { runs++; return []; } });
        assert.deepEqual(await words.of({ t0: 0, t1: 6000, silent: true, bytes: Buffer.from('x') }, { model: 'm' }), []);
        assert.equal(runs, 0);
        assert.equal(words.stats().silent, 1);
    }],
    ['words: a run that fails or answers nothing usable is never cached', async () => {
        let n = 0;
        const answers = [() => { throw new Error('upstream 502'); }, () => null, () => [{ t0: 1, text: 'x' }], () => [{ t0: 0, t1: 10, text: 'ok' }]];
        const words = createPieceWords({ log: quiet, run: async () => answers[n++]() });
        const piece = { t0: 0, bytes: Buffer.from('s') };
        await assert.rejects(words.of(piece, { model: 'm' }), /upstream 502/);
        await assert.rejects(words.of(piece, { model: 'm' }), (e) => e.code === 'timed_words.invalid');
        await assert.rejects(words.of(piece, { model: 'm' }), (e) => e.code === 'timed_words.invalid');
        assert.deepEqual(await words.of(piece, { model: 'm' }), [{ t0: 0, t1: 10, text: 'ok' }]);
        assert.equal(n, 4);
        assert.deepEqual(words.stats(), { pieces: 4, ran: 4, cached: 0, silent: 0, failed: 3 });
        await assert.rejects(words.of({ bytes: Buffer.from('s') }, { model: 'm' }), TypeError);
    }],
];

run(tests).then(() => process.exit(0));
