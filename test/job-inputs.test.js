'use strict';
/**
 * job-inputs: bytes outside the job row. put → open gives the same bytes; expired bytes, another caller's ref and a
 * removed input are all job_input.gone; a wrong hash or size is job_input.mismatch; a store that fails throws its own
 * error, not "gone"; two puts at once cannot both pass a caller's limit; identity() ignores the ref. The same cases
 * run against Valkey when OV_TEST_VALKEY_URL is set (scripts/test-services.sh up).
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const util = require('node:util');
const { run } = require('./helpers');
const { createJobInputs, identity, isInput, TTL_SEC } = require('../src/job-inputs');
const { createValkey } = require('../src/valkey');

const quiet = { log() {}, warn() {}, error() {} };
const code = (c) => (err) => { assert.equal(err.name, 'OpenVibeError'); assert.equal(err.code, c); return true; };
const sound = (n = 4000) => crypto.randomBytes(n);

function cases(label, make) {
    return [
        [`${label}: put then open gives the same bytes, checked`, async () => {
            const { inputs } = make();
            const wav = sound();
            const input = await inputs.put(wav, { scope: 'svc:live', type: 'audio/wav' });
            assert.ok(isInput(input));
            assert.equal(input.sha256, crypto.createHash('sha256').update(wav).digest('hex'));
            assert.equal(input.bytes, wav.length);
            assert.ok(JSON.stringify(input).length < 300, 'the job carries a small descriptor');
            assert.deepEqual(await inputs.open(input, { scope: 'svc:live' }), wav);
            assert.equal(await inputs.remove(input, { scope: 'svc:live' }), true);
            await assert.rejects(inputs.open(input, { scope: 'svc:live' }), code('job_input.gone'));
        }],
        [`${label}: a buffer the caller reuses while put works is stored and described as it was`, async () => {
            const { inputs } = make();
            const ring = sound(8000);
            const wav = Buffer.from(ring.subarray(0, 4000));
            const pending = inputs.put(ring.subarray(0, 4000), { scope: 'svc:live', type: 'audio/wav' });
            ring.fill(0);   // the ring of sound moves on before put answers
            const input = await pending;
            assert.equal(input.sha256, crypto.createHash('sha256').update(wav).digest('hex'));
            assert.deepEqual(await inputs.open(input, { scope: 'svc:live' }), wav);
        }],
        [`${label}: expired bytes are gone, never empty`, async () => {
            const { inputs, clock, wait } = make({ ttlSec: 1 });
            const input = await inputs.put(sound(), { scope: 'svc:live', ttlSec: 3600 });
            assert.ok(Date.parse(input.expires_at) - clock() <= 1000, 'a longer ttl than the store allows is cut to it');
            await wait(1100);
            await assert.rejects(inputs.open(input, { scope: 'svc:live' }), code('job_input.gone'));
        }],
        [`${label}: a wrong hash or size is refused`, async () => {
            const { inputs } = make();
            const input = await inputs.put(sound(), { scope: 'svc:live' });
            const other = crypto.createHash('sha256').update('another piece').digest('hex');
            await assert.rejects(inputs.open({ ...input, sha256: other }, { scope: 'svc:live' }), code('job_input.mismatch'));
            await assert.rejects(inputs.open({ ...input, bytes: input.bytes + 1 }, { scope: 'svc:live' }), code('job_input.mismatch'));
            await assert.rejects(inputs.open({ ...input, sha256: 'x' }, { scope: 'svc:live' }), code('job_input.invalid'));
        }],
        [`${label}: another caller's ref answers like a gone one`, async () => {
            const { inputs } = make();
            const input = await inputs.put(sound(), { scope: 'svc:live' });
            await assert.rejects(inputs.open(input, { scope: 'svc:bot' }), code('job_input.gone'));
            assert.equal(await inputs.remove(input, { scope: 'svc:bot' }), false, 'another caller cannot remove it');
            assert.ok(await inputs.open(input, { scope: 'svc:live' }), 'still there for its caller');
            await assert.rejects(inputs.open(input, {}), code('job_input.invalid'));
        }],
        [`${label}: a caller's limit holds for two puts at once, and frees on remove and expiry`, async () => {
            const { inputs, wait } = make({ scopeBytes: 10_000, ttlSec: 1 });
            const me = `svc:limit:${crypto.randomBytes(4).toString('hex')}`;
            const [a, b] = await Promise.allSettled([inputs.put(sound(6000), { scope: me }), inputs.put(sound(6000), { scope: me })]);
            assert.deepEqual([a.status, b.status].sort(), ['fulfilled', 'rejected']);
            const held = a.status === 'fulfilled' ? a.value : b.value;
            assert.equal((a.status === 'rejected' ? a.reason : b.reason).code, 'job_input.limit');
            assert.ok(await inputs.put(sound(6000), { scope: `${me}:other` }), 'another caller has its own limit');
            await inputs.remove(held, { scope: me });
            assert.ok(await inputs.put(sound(6000), { scope: me }));
            await wait(1100);
            assert.ok(await inputs.put(sound(6000), { scope: me }), 'expired inputs no longer count');
        }],
    ];
}

let t = 1_800_000_000_000;
const memory = (opts = {}) => ({ inputs: createJobInputs({ now: () => t, ...opts }), clock: () => t, wait: async (ms) => { t += ms; } });

const tests = [
    ...cases('memory', memory),
    ['memory: bad puts are refused', async () => {
        const { inputs } = memory({ maxBytes: 100 });
        await assert.rejects(inputs.put(sound(101), { scope: 's' }), code('job_input.too_large'));
        await assert.rejects(inputs.put(sound(10)), code('job_input.invalid'));
        await assert.rejects(inputs.put('text', { scope: 's' }), code('job_input.invalid'));
        await assert.rejects(inputs.put(Buffer.alloc(0), { scope: 's' }), code('job_input.invalid'));
        assert.equal(TTL_SEC, 7200);
    }],
    ['memory: a ttlSec above two hours is cut to two hours, however it is configured or asked', async () => {
        const { inputs, clock, wait } = memory({ ttlSec: 10_800 });
        const input = await inputs.put(sound(), { scope: 'svc:live' });
        assert.equal(Date.parse(input.expires_at) - clock(), TTL_SEC * 1000);
        const asked = await inputs.put(sound(), { scope: 'svc:live', ttlSec: 20_000 });
        assert.equal(Date.parse(asked.expires_at) - clock(), TTL_SEC * 1000);
        await wait(TTL_SEC * 1000 - 1000);
        assert.ok(await inputs.open(input, { scope: 'svc:live' }));
        await wait(1000);
        await assert.rejects(inputs.open(input, { scope: 'svc:live' }), code('job_input.gone'));
        await assert.rejects(inputs.open(asked, { scope: 'svc:live' }), code('job_input.gone'));
    }],
    ['a store that fails is its own error, not "gone"', async () => {
        const down = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
        const inputs = createJobInputs({ store: { put: async () => true, get: async () => { throw down; }, del: async () => { throw down; } } });
        const input = await inputs.put(sound(), { scope: 'svc:live' });
        await assert.rejects(inputs.open(input, { scope: 'svc:live' }), (err) => err === down);
        await assert.rejects(inputs.remove(input, { scope: 'svc:live' }), (err) => err === down);
    }],
    ['a store that reads the bytes later (a queued write) still gets them as put was given them', async () => {
        const kept = new Map();
        const store = {
            put: async (id, ref, buf) => { await new Promise(setImmediate); kept.set(ref, Buffer.from(buf)); return true; },
            get: async (id, ref) => kept.get(ref) || null,
            del: async (id, ref) => kept.delete(ref),
        };
        const inputs = createJobInputs({ store });
        const ring = sound(4000);
        const wav = Buffer.from(ring);
        const pending = inputs.put(ring, { scope: 'svc:live' });
        ring.fill(0);
        const input = await pending;
        assert.equal(input.sha256, crypto.createHash('sha256').update(wav).digest('hex'));
        assert.deepEqual(await inputs.open(input, { scope: 'svc:live' }), wav);
    }],
    ['identity: an input by its hash, size and type, never its ref; long texts by digest', async () => {
        const { inputs } = memory();
        const wav = sound();
        const first = await inputs.put(wav, { scope: 'svc:live', type: 'audio/wav' });
        const retry = await inputs.put(wav, { scope: 'svc:live', type: 'audio/wav' });
        assert.notEqual(first.ref, retry.ref);
        assert.deepEqual(identity({ audio: first, threads: 4 }), identity({ audio: retry, threads: 4 }), 'the retry is the same request');
        const other = await inputs.put(sound(), { scope: 'svc:live', type: 'audio/wav' });
        assert.notDeepEqual(identity({ audio: first }), identity({ audio: other }));
        const long = 'a'.repeat(5000);
        const sha = crypto.createHash('sha256').update(long).digest('hex');
        assert.deepEqual(identity({ audio_b64: long }), { audio_b64: { text: { sha256: sha, bytes: 5000 } } });
        assert.deepEqual(identity({}, { audio_b64: { sha256: sha, bytes: '5000' } }), identity({ audio_b64: long }), 'an ended row is the same request');
        assert.deepEqual(identity({ audio_b64: { sha256: sha, bytes: 5000 } }), { audio_b64: { json: { sha256: sha, bytes: 5000 } } }, 'a digest-shaped value is not the text');
        assert.deepEqual(identity(null), {});
    }],
    ['identity: an argument named __proto__ is compared like any other, in the row and once it ended', async () => {
        const { inputs } = memory();
        const argsOf = (v) => JSON.parse(`{"__proto__":${JSON.stringify(v)},"w":1}`);   // JSON keeps it a plain key
        const same = (a, b) => util.isDeepStrictEqual(identity(...a), identity(...b));
        assert.ok(!same([argsOf('mine')], [argsOf('theirs')]), 'a short value');
        const long = (c) => c.repeat(5000);
        assert.ok(!same([argsOf(long('a'))], [argsOf(long('b'))]), 'a long text');
        const one = await inputs.put(sound(), { scope: 'svc:live', type: 'audio/wav' });
        const two = await inputs.put(sound(), { scope: 'svc:live', type: 'audio/wav' });
        const again = await inputs.put(await inputs.open(one, { scope: 'svc:live' }), { scope: 'svc:live', type: 'audio/wav' });
        assert.ok(!same([argsOf(one)], [argsOf(two)]), 'an input with other bytes');
        assert.ok(same([argsOf(one)], [argsOf(again)]), 'the same bytes under a new ref');
        const ended = (c) => JSON.parse(`{"__proto__":${JSON.stringify({ sha256: crypto.createHash('sha256').update(long(c)).digest('hex'), bytes: 5000 })}}`);
        assert.ok(same([{ w: 1 }, ended('a')], [argsOf(long('a'))]), 'an ended row is still the same request');
        assert.ok(!same([{ w: 1 }, ended('a')], [argsOf(long('b'))]), 'an ended row is not another text');
        assert.ok(!same([{ w: 1 }, ended('a')], [{ w: 1 }]), 'an ended row is not a request without the text');
        assert.deepEqual(Object.keys(identity(argsOf('mine'))), ['__proto__', 'w']);
        assert.equal(Object.getPrototypeOf(identity(argsOf('mine'))), Object.prototype, 'still a plain object');
    }],
];

const URL = process.env.OV_TEST_VALKEY_URL;
if (!URL) console.log('job-inputs on valkey: skipped (OV_TEST_VALKEY_URL not set; scripts/test-services.sh up)');
else {
    const prefix = `ovsdk:test:${crypto.randomBytes(3).toString('hex')}:`;
    const opened = [];
    const valkey = () => { const v = createValkey({ url: URL, prefix, log: quiet }); opened.push(v); return v; };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    tests.push(...cases('valkey', (opts = {}) => ({ inputs: createJobInputs({ valkey: valkey(), ...opts }), clock: Date.now, wait: sleep })));
    tests.push(['valkey: another process opens it; every key stays inside the prefix', async () => {
        const a = createJobInputs({ valkey: valkey() }), b = createJobInputs({ valkey: valkey() });
        const wav = sound();
        const input = await a.put(wav, { scope: 'svc:live' });
        assert.deepEqual(await b.open(input, { scope: 'svc:live' }), wav);
        const keys = await opened[0].client.keys(`${prefix}*`);
        assert.ok(keys.length > 0 && keys.every((k) => k.startsWith(`${prefix}job-inputs:`)));
        assert.ok(keys.every((k) => !k.includes('svc:live')), 'the scope is hashed in key names');
        await opened[0].client.del(...keys);
        for (const v of opened) await v.close();
    }]);
}

run(tests).then(() => process.exit(0));
