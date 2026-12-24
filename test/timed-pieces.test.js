'use strict';
/**
 * timed-pieces: pieces of 6 to 14 s end in a pause; with no pause they overlap by 0.5 s; silence makes silent pieces
 * answered with no run; joinWords keeps each overlap word once and a repeated word ("no no") twice; words are cached
 * by hash + model + language + options and moved to each piece's own time; a failed or empty-handed run is not cached.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { run, sleep } = require('./helpers');
const { levels, createCutter, joinWords, createPieceWords } = require('../src/timed-pieces');
const { createCache } = require('../src/cache');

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

/**
 * A virtual clock and one fake Valkey shared by every worker. Date.now() moves only when the earliest due timer fires,
 * once nothing else is left to do, so the cache's 50 ms polls and a holder's lock renewals run in their real order over
 * minutes of virtual time. A key set with PX runs out on the virtual clock; NX, XX and the cache's token checks are
 * honoured. fake({ renews: false }) cannot renew; fake({ log }) records each change it makes to a lock; fake({ lockReadMs })
 * takes that long to read a lock's token.
 */
function virtualValkey() {
    const realNow = Date.now, realSet = global.setTimeout, realClear = global.clearTimeout;
    let clock = realNow(), timers = [], pumping = false, live = true, seq = 0;
    const pump = () => {
        if (pumping || !live || !timers.length) return;
        pumping = true;
        setImmediate(() => {
            pumping = false;
            if (!live || !timers.length) return;
            timers.sort((x, y) => x.due - y.due || x.n - y.n);
            const t = timers.shift();
            clock = Math.max(clock, t.due);
            t.fn(...t.a);
            pump();
        });
    };
    Date.now = () => clock;
    global.setTimeout = (fn, ms = 0, ...a) => { const t = { due: clock + Math.max(0, ms), n: seq++, fn, a, unref: () => t, ref: () => t }; timers.push(t); pump(); return t; };
    global.clearTimeout = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); else realClear(t); };
    const kv = new Map();   // key -> { v, exp }
    const alive = (k) => { const e = kv.get(k); if (e && e.exp && e.exp <= clock) kv.delete(k); return kv.has(k); };
    const fake = ({ renews = true, log = null, lockReadMs = 0 } = {}) => {
        const wrote = (op, k) => { if (log && k.includes(':lock:')) log.push(op); };
        return { key: (...p) => p.join(':'), client: {
            async get(k) {
                if (lockReadMs && k.includes(':lock:')) await new Promise((r) => setTimeout(r, lockReadMs));
                return alive(k) ? kv.get(k).v : null;
            },
            async set(k, v, ...a) {
                if (a.includes('NX') && alive(k)) return null;
                if (a.includes('XX') && (!renews || !alive(k))) return null;
                if (a.includes('XX')) wrote('renew', k);
                const px = a.indexOf('PX');
                kv.set(k, { v, exp: px >= 0 ? clock + a[px + 1] : 0 });
                return 'OK';
            },
            async eval(script, n, k, token, ms) {   // the cache's two scripts: renew (pexpire) and unlock (del), by token
                if (!alive(k) || kv.get(k).v !== token) return 0;
                if (script.includes('pexpire')) { if (!renews) return 0; kv.get(k).exp = clock + Number(ms); wrote('renew', k); return 1; }
                kv.delete(k); wrote('unlock', k); return 1;
            },
            async del(...ks) { let n = 0; for (const k of ks) { if (kv.delete(k)) { n++; wrote('unlock', k); } } return n; },
            multi() { const ops = []; const m = { set: (k, v) => { ops.push(() => kv.set(k, { v, exp: 0 })); return m; }, sadd: () => m, expire: () => m, exec: async () => { ops.forEach((f) => f()); return []; } }; return m; },
        } };
    };
    // Let ms of virtual time pass, or less when nothing is left waiting on a timer.
    const until = async (ms) => { const from = clock; for (let i = 0; clock - from < ms && i < 1e7; i++) { await new Promise(setImmediate); if (!timers.length && !pumping) break; } };
    const restore = () => { live = false; Date.now = realNow; global.setTimeout = realSet; global.clearTimeout = realClear; };
    return { fake, until, kv, alive, now: () => clock, restore };
}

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
    ['joinWords: a spoken "no" is not lost when the word before it is also within reach of the only one heard', async () => {
        // A heard "no" at 13540 and 13790 (50 ms each); B, starting at 13500, heard only the second, at 13800.
        const out = joinWords([
            { t0: 0, t1: 14_000, words: [w(13_540, 13_590, 'no'), w(13_790, 13_840, 'no')] },
            { t0: 13_500, t1: 20_000, words: [w(13_800, 13_850, 'no')] },
        ]);
        assert.equal(out.length, 2, 'two spoken words stay two');
        assert.deepEqual(out.map((x) => x.t0), [13_540, 13_800], "the first word, and the second once");
    }],
    ['joinWords: two words the pieces heard in a different order are both kept', async () => {
        // Two 50 ms words from 13700 and 13775: A heard "yes no", B heard "no yes". Each word pairs with its own text.
        for (const [x, y] of [['yes', 'no'], ['no', 'yes']]) {
            const out = joinWords([
                { t0: 0, t1: 14_000, words: [w(13_700, 13_750, x), w(13_775, 13_825, y)] },
                { t0: 13_500, t1: 20_000, words: [w(13_700, 13_750, y), w(13_775, 13_825, x)] },
            ]);
            assert.deepEqual(out.map((v) => v.text).sort(), ['no', 'yes'], `A "${x} ${y}", B "${y} ${x}": both words, once each`);
        }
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
    ['words: bytes the caller reuses while the cache is asked are hashed and run as they were', async () => {
        const seen = [];
        const words = createPieceWords({ log: quiet, run: async (p) => { seen.push(Buffer.from(p.bytes).toString()); return [{ t0: 0, t1: 10, text: Buffer.from(p.bytes).toString() }]; } });
        const ring = Buffer.from('AAAA');
        const pending = words.of({ t0: 0, bytes: ring }, { model: 'm' });
        ring.write('BBBB');   // the ring moves on before of() has asked the cache
        assert.deepEqual((await pending).map((x) => x.text), ['AAAA']);
        const fresh = await words.of({ t0: 0, bytes: Buffer.from('AAAA') }, { model: 'm' });
        assert.deepEqual(fresh.map((x) => x.text), ['AAAA'], 'fresh A is A, not B');
        assert.deepEqual(seen, ['AAAA']);
        await assert.rejects(words.of({ t0: 0, bytes: Buffer.from('AAAA'), sha256: 'a'.repeat(64) }, { model: 'm' }), (e) => e.code === 'timed_words.invalid');
        assert.deepEqual((await words.of({ t0: 5, sha256: crypto.createHash('sha256').update('AAAA').digest('hex') }, { model: 'm' })).map((x) => x.t0), [5]);
    }],
    ['words: two workers on one Valkey make one run, however long it takes, and one takes over when it fails', async () => {
        const { fake, until, now, restore } = virtualValkey();
        try {
            let runs = 0, release, gate = new Promise((r) => { release = r; });
            const worker = () => createPieceWords({ valkey: fake(), log: quiet, run: async () => { runs++; await gate; return [{ t0: 1, t1: 2, text: 'hi' }]; } });
            const a = worker(), b = worker();
            const bytes = Buffer.from('same ten seconds');
            const first = a.of({ t0: 0, bytes }, { model: 'm' });
            const second = b.of({ t0: 100, bytes }, { model: 'm' });
            // The run is still going at 5 min: past the cache's old 1.5 s wait, past waitMs and past lockMs (2 min each).
            await until(300_000);
            assert.equal(runs, 1, 'b is still waiting after 5 min, not running the same sound again');
            release();
            assert.deepEqual(await first, [{ t0: 1, t1: 2, text: 'hi' }]);
            assert.deepEqual(await second, [{ t0: 101, t1: 102, text: 'hi' }]);
            assert.equal(runs, 1);
            assert.equal(b.stats().cached, 1);
            // The holder's run fails: the waiting worker takes over at once, not after the whole wait.
            let n = 0, fail;
            const failing = new Promise((_, rej) => { fail = rej; }); failing.catch(() => {});
            const c = createPieceWords({ valkey: fake(), log: quiet, run: async () => { n++; await failing; } });
            const d = createPieceWords({ valkey: fake(), log: quiet, run: async () => { n++; return [{ t0: 0, t1: 5, text: 'ok' }]; } });
            const other = Buffer.from('another piece');
            const holder = c.of({ t0: 0, bytes: other }, { model: 'm' }).catch((e) => e);
            const waiter = d.of({ t0: 0, bytes: other }, { model: 'm' });
            await until(1000);
            const failedAt = now();
            fail(new Error('upstream 502'));
            assert.match((await holder).message, /upstream 502/);
            assert.deepEqual(await waiter, [{ t0: 0, t1: 5, text: 'ok' }]);
            assert.ok(now() - failedAt <= 200, `the waiter took over within a few polls, not after the whole wait: ${now() - failedAt} ms`);
            assert.equal(n, 2);
            // The holder stops renewing (its process hangs or died): its lock runs out after lockMs and a waiter runs.
            let hung = 0, took = 0;
            const e = createPieceWords({ valkey: fake({ renews: false }), log: quiet, run: async () => { hung++; return new Promise(() => {}); } });
            const f = createPieceWords({ valkey: fake(), log: quiet, run: async () => { took++; return [{ t0: 0, t1: 5, text: 'late' }]; } });
            const third = Buffer.from('a third piece');
            e.of({ t0: 0, bytes: third }, { model: 'm' });
            const from = now();
            assert.deepEqual(await f.of({ t0: 0, bytes: third }, { model: 'm' }), [{ t0: 0, t1: 5, text: 'late' }]);
            assert.equal(hung, 1);
            assert.equal(took, 1);
            assert.ok(now() - from >= 120_000 && now() - from <= 120_200, `taken over when the lock ran out: ${now() - from} ms`);
        } finally { restore(); }
    }],
    ['words: a run that never settles while its worker stays healthy is cut off at runMs and a waiter takes over', async () => {
        const { fake, until, now, kv, restore } = virtualValkey();
        try {
            // Healthy Valkey: the holder renews its lock all along. Its run never answers.
            let signal = null, took = 0;
            const e = createPieceWords({ valkey: fake(), log: quiet, run: async (_, o) => { signal = o.signal; return new Promise(() => {}); } });
            const f = createPieceWords({ valkey: fake(), log: quiet, run: async () => { took++; return [{ t0: 0, t1: 5, text: 'late' }]; } });
            const piece = Buffer.from('a stalled piece');
            const from = now();
            const holder = e.of({ t0: 0, bytes: piece }, { model: 'm' }).catch((err) => err);
            let answer = null;
            f.of({ t0: 0, bytes: piece }, { model: 'm' }).then((v) => { answer = v; });
            await until(590_000);
            assert.equal(took, 0, 'within runMs the waiter follows the renewed lock');
            assert.ok([...kv.keys()].some((k) => k.includes(':lock:')), 'the holder kept its lock');
            await until(30_000);
            assert.ok(answer, 'the waiter has an answer once runMs is past');
            assert.deepEqual(answer, [{ t0: 0, t1: 5, text: 'late' }]);
            assert.equal(took, 1);
            const err = await holder;
            assert.equal(err.code, 'timed_words.timeout');
            assert.ok(signal && signal.aborted, 'the stalled run was told to stop');
            assert.ok(now() - from >= 600_000 && now() - from <= 600_200, `taken over when runMs ran out: ${now() - from} ms`);
            assert.equal(e.stats().failed, 1);
            // A cache passed in with no deadline of its own that renews forever: runMs still cuts its run off, so the
            // waiter takes over at runMs.
            const custom = createCache({ valkey: fake(), namespace: 'timed-pieces', lockMs: 120_000, followLock: true, log: quiet });
            let gSignal = null;
            const g = createPieceWords({ valkey: fake(), log: quiet, cache: custom, run: async (_, o) => { gSignal = o.signal; return new Promise(() => {}); } });
            let ranAt = null;
            const h = createPieceWords({ valkey: fake(), log: quiet, run: async () => { ranAt = now(); return [{ t0: 0, t1: 5, text: 'own' }]; } });
            const other = Buffer.from('a piece held forever');
            const gave = g.of({ t0: 0, bytes: other }, { model: 'm' }).catch((err) => err);
            const since = now();
            let own = null;
            h.of({ t0: 0, bytes: other }, { model: 'm' }).then((v) => { own = v; });
            await until(610_000);
            assert.deepEqual(own, [{ t0: 0, t1: 5, text: 'own' }], 'the waiter ran once runMs had passed');
            assert.ok(ranAt - since >= 600_000 && ranAt - since <= 600_200, `ran when runMs had passed: ${ranAt - since} ms`);
            assert.equal((await gave).code, 'timed_words.timeout');
            assert.ok(gSignal && gSignal.aborted, 'the run under the given cache was told to stop');
            // A holder from a release before runMs (no deadline, renews forever): the waiter stops following at
            // runMs + waitMs.
            const before = createCache({ valkey: fake(), namespace: 'timed-pieces', lockMs: 120_000, followLock: true, log: quiet });
            const oldRelease = createPieceWords({ valkey: fake(), log: quiet, cache: { getOrSet: (key, ttl) => before.getOrSet(key, ttl, () => new Promise(() => {})) }, run: async () => [] });
            let lateAt = null, late = null;
            const i = createPieceWords({ valkey: fake(), log: quiet, run: async () => { lateAt = now(); return [{ t0: 0, t1: 5, text: 'mine' }]; } });
            const third = Buffer.from('a piece an old release holds');
            oldRelease.of({ t0: 0, bytes: third }, { model: 'm' });
            const start = now();
            i.of({ t0: 0, bytes: third }, { model: 'm' }).then((v) => { late = v; });
            await until(730_000);
            assert.deepEqual(late, [{ t0: 0, t1: 5, text: 'mine' }], 'the waiter ran once runMs + waitMs had passed');
            assert.ok(lateAt - start >= 720_000 && lateAt - start <= 720_200, `ran when runMs + waitMs had passed: ${lateAt - start} ms`);
        } finally { restore(); }
    }],
    ['words: runMs holds with a cache passed in: a stalled run is cut off and its retry runs', async () => {
        const { until, now, restore } = virtualValkey();
        try {
            let n = 0, signal = null, err = null;
            const words = createPieceWords({ cache: createCache({ log: quiet }), runMs: 20, log: quiet, run: async (_, o) => {
                n++;
                if (n === 1) { signal = o.signal; return new Promise(() => {}); }
                return [{ t0: 0, t1: 5, text: 'retried' }];
            } });
            const piece = { t0: 0, bytes: Buffer.from('a stalled piece') };
            const from = now();
            words.of(piece, { model: 'm' }).catch((e) => { err = e; });
            await until(1000);
            assert.ok(err, 'the stalled call settled');
            assert.equal(err.code, 'timed_words.timeout');
            assert.ok(now() - from >= 20 && now() - from <= 100, `cut off at runMs: ${now() - from} ms`);
            assert.ok(signal && signal.aborted, 'the stalled run was told to stop');
            let retry = null;
            words.of(piece, { model: 'm' }).then((v) => { retry = v; });
            await until(1000);
            assert.deepEqual(retry, [{ t0: 0, t1: 5, text: 'retried' }], 'the retry ran, not waited on the stalled call');
            assert.equal(n, 2);
            assert.equal(words.stats().failed, 1);
        } finally { restore(); }
    }],
    ['words: a cache passed in that times out first takes the run\'s own timer with it', async () => {
        const { until, now, restore } = virtualValkey();
        try {
            // The given cache gives up at 20 ms; runMs is 500 ms and the run ignores its signal. The clock moves only
            // when a timer fires, so where it stops is when the last timer ran: one left at runMs would keep Node alive
            // after the caller had its error.
            let signal = null, err = null;
            const words = createPieceWords({ cache: createCache({ loadMs: 20, log: quiet }), runMs: 500, log: quiet, run: async (_, o) => {
                signal = o.signal;
                return new Promise(() => {});
            } });
            const from = now();
            words.of({ t0: 0, bytes: Buffer.from('a piece the cache gave up on') }, { model: 'm' }).catch((e) => { err = e; });
            await until(10_000);
            assert.equal(err && err.code, 'timed_words.timeout');
            assert.ok(signal && signal.aborted, 'the run was told to stop');
            assert.ok(now() - from >= 20 && now() - from < 100, `no timer ran on after the error: the last fired at ${now() - from} ms`);
        } finally { restore(); }
    }],
    ['cache: a slow read of the holder\'s token does not use up the wait before the first look for its value', async () => {
        const { fake, kv, restore } = virtualValkey();
        try {
            const opts = { namespace: 'n', lockMs: 1000, waitMs: 5, followLock: true, loadMs: 1000, log: quiet };
            const a = createCache({ valkey: fake(), ...opts });
            const b = createCache({ valkey: fake({ lockReadMs: 6 }), ...opts });
            // a takes the lock and answers 'A' 30 ms later; b's read of a's token takes 6 ms, longer than waitMs.
            const first = a.getOrSet('k', 60, () => new Promise((r) => setTimeout(() => r('A'), 30)));
            for (let i = 0; i < 1000 && ![...kv.keys()].some((k) => k.includes(':lock:')); i++) await Promise.resolve();
            assert.ok([...kv.keys()].some((k) => k.includes(':lock:')), 'a holds the lock');
            let ranB = 0;
            const second = b.getOrSet('k', 60, async () => { ranB++; return 'B'; });
            assert.equal(await first, 'A');
            assert.equal(await second, 'A', 'b took the holder\'s value');
            assert.equal(ranB, 0, 'b did not load while a held the lock');
        } finally { restore(); }
    }],
    ['words: two waiters behind a stalled holder: one takes over, the other waits for its answer', async () => {
        const { fake, until, now, restore } = virtualValkey();
        try {
            let runs = 0;
            const piece = Buffer.from('three workers, one piece');
            const a = createPieceWords({ valkey: fake(), log: quiet, run: async () => { runs++; return new Promise(() => {}); } });
            // b and c each take 5 min to answer, each with words of its own, so two runs would show.
            const slow = (text) => createPieceWords({ valkey: fake(), log: quiet, run: async () => {
                runs++;
                await new Promise((r) => setTimeout(r, 300_000));
                return [{ t0: 0, t1: 5, text }];
            } });
            const b = slow('b'), c = slow('c');
            const held = a.of({ t0: 0, bytes: piece }, { model: 'm' }).catch((err) => err);
            await until(1000);
            const from = now();
            const answers = [];
            b.of({ t0: 0, bytes: piece }, { model: 'm' }).then((v) => answers.push(v));
            c.of({ t0: 0, bytes: piece }, { model: 'm' }).then((v) => answers.push(v));
            // a is cut off at runMs (10 min); one of b and c takes over and answers 5 min later.
            await until(1_000_000);
            assert.equal((await held).code, 'timed_words.timeout');
            assert.equal(answers.length, 2, `both waiters answered by ${now() - from} ms`);
            assert.deepEqual(answers[0], answers[1], 'b and c answer the same words');
            assert.equal(runs, 2, 'a, then one run of b or c');
            assert.equal(b.stats().ran + c.stats().ran, 1);
            assert.equal(b.stats().cached + c.stats().cached, 1);
        } finally { restore(); }
    }],
    ['words: a worker that paused past its lock never renews or deletes the lock its successor took', async () => {
        const { fake, until, kv, alive, restore } = virtualValkey();
        try {
            let releaseA, releaseB;
            const gateA = new Promise((r) => { releaseA = r; }), gateB = new Promise((r) => { releaseB = r; });
            const logA = [];
            const a = createPieceWords({ valkey: fake({ log: logA }), log: quiet, run: async () => { await gateA; return [{ t0: 0, t1: 5, text: 'a' }]; } });
            const b = createPieceWords({ valkey: fake(), log: quiet, run: async () => { await gateB; return [{ t0: 0, t1: 5, text: 'b' }]; } });
            const piece = Buffer.from('a piece two workers ran');
            const first = a.of({ t0: 0, bytes: piece }, { model: 'm' });
            await until(1000);
            const lock = [...kv.keys()].find((k) => k.includes(':lock:'));
            assert.ok(lock, 'a holds the lock');
            const tokenA = kv.get(lock).v;
            // a's process pauses past lockMs: its lock runs out and b takes it.
            kv.delete(lock);
            logA.length = 0;   // a's renewals of its own lock until now were fine
            const second = b.of({ t0: 0, bytes: piece }, { model: 'm' });
            // a resumes: its renewals come due (every lockMs / 3) and its run answers.
            await until(100_000);
            assert.ok(alive(lock), 'b holds the lock');
            assert.deepEqual(logA, [], 'a did not renew the lock b holds');
            releaseA();
            assert.deepEqual(await first, [{ t0: 0, t1: 5, text: 'a' }]);
            assert.deepEqual(logA, [], 'a did not delete the lock b holds');
            assert.ok(alive(lock) && kv.get(lock).v !== tokenA, 'b still holds its own lock');
            releaseB();
            await second;
            assert.ok(!alive(lock), 'b let go of its own lock');
        } finally { restore(); }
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
