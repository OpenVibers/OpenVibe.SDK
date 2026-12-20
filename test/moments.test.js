'use strict';
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const OTHER = 'med_11111111111111111111111111';
const moment = (over = {}) => ({ id: 'hl_0123456789abcdef0123', object_id: OBJECT, from_ms: 5000, to_ms: 35000, score: 72, reasons: ['speech 80%', '2 timeline markers'], ...over });
const document = (over = {}) => ({
    object_id: OBJECT, revision: 9, from_ms: 0, to_ms: 60000, bucket_ms: 5000, window_ms: 30000,
    tracks: { speech: { available: true }, sound: { available: true }, markers: { available: true } },
    moments: [moment()], ...over,
});
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

async function runSuite(mod, label) {
    const { createClient } = mod;
    const isErr = (e, code, status) => e && e.name === 'OpenVibeError' && e.code === code && (status === undefined || e.status === status);
    const createMomentsClient = (mod.moments && mod.moments.createMomentsClient) || require('../src/moments').createMomentsClient;
    const momentsOf = (c) => createMomentsClient(c, OBJECT);
    const seen = [];
    const make = (reply) => createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token', retries: 0,
        fetch: async (url, init) => { seen.push({ url: String(url), init }); return typeof reply === 'function' ? reply(seen[seen.length - 1]) : reply; },
    });

    {
        seen.length = 0;
        const client = make(json(document()));
        const out = await momentsOf(client).get();
        assert.deepStrictEqual(out, document());
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, `https://media.example/v1/moments/${OBJECT}`);
        assert.strictEqual(url.search, '');
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer owner-token');
        assert.strictEqual(seen[0].init.headers.get('accept'), 'application/json');
    }
    {
        seen.length = 0;
        const client = make(() => json(document()));
        await momentsOf(client).get({ limit: 5, windowMs: 45000, minScore: 10, fromMs: 1000, toMs: 20000 });
        const url = new URL(seen[0].url);
        assert.strictEqual(url.searchParams.get('limit'), '5');
        assert.strictEqual(url.searchParams.get('window_ms'), '45000');
        assert.strictEqual(url.searchParams.get('min_score'), '10');
        assert.strictEqual(url.searchParams.get('from'), '1000');
        assert.strictEqual(url.searchParams.get('to'), '20000');
        await momentsOf(client).get({ limit: 1 });
        assert.strictEqual(new URL(seen[1].url).search, '?limit=1');
    }
    {
        seen.length = 0;
        const client = make(new Response('', { status: 500 }));
        for (const badId of ['med_bad', 'x', null, undefined, 12]) assert.throws(() => createMomentsClient(client, badId), TypeError);
        assert.throws(() => createMomentsClient(null, OBJECT), TypeError);
        const m = momentsOf(client);
        const bad = [{ limit: 0 }, { limit: 21 }, { limit: 1.5 }, { limit: '3' }, { windowMs: 4999 }, { windowMs: 300001 }, { minScore: -1 }, { minScore: 101 }, { fromMs: -1 }, { fromMs: 1.5 }, { toMs: -5 }, { fromMs: 10, toMs: 10 }, { fromMs: 20, toMs: 10 }];
        for (const opts of bad) await assert.rejects(() => m.get(opts), TypeError, JSON.stringify(opts));
        assert.strictEqual(seen.length, 0, 'argument checks run before any network call');
    }
    {
        const good = document();
        const bad = [
            json(document({ object_id: OTHER })),
            json(document({ revision: -1 })),
            json(document({ from_ms: 500, to_ms: 500 })),
            json(document({ bucket_ms: 500 })),
            json(document({ window_ms: 1000 })),
            json(document({ tracks: { speech: { available: true }, sound: { available: true } } })),
            json(document({ tracks: { speech: { available: 'yes' }, sound: { available: true }, markers: { available: true } } })),
            json(document({ tracks: { speech: { available: true, reason: '' }, sound: { available: true }, markers: { available: true } } })),
            json(document({ moments: [moment({ object_id: OTHER })] })),
            json(document({ moments: [moment({ id: 'bad' })] })),
            json(document({ moments: [moment({ score: 101 })] })),
            json(document({ moments: [moment({ from_ms: 35000, to_ms: 35000 })] })),
            json(document({ moments: [moment({ from_ms: 0, to_ms: 90000 })] })),
            json(document({ moments: [moment({ reasons: 'speech' })] })),
            json(document({ moments: [moment({ extra: 1 })] })),
            json(document({ extra: 1 })),
            json(document({ moments: Array.from({ length: 21 }, (_, i) => moment({ id: `hl_${String(i).padStart(20, '0')}` })) })),
            json(good, 201),
            new Response(JSON.stringify(good), { status: 200, headers: { 'content-type': 'text/plain' } }),
            new Response('{nope', { status: 200, headers: { 'content-type': 'application/json' } }),
        ];
        for (const reply of bad) {
            const client = make(reply);
            await assert.rejects(() => momentsOf(client).get(), (err) => isErr(err, 'sdk.bad_response'));
        }
    }
    {
        const good = document({ tracks: { speech: { available: false, reason: 'transcript_missing' }, sound: { available: false, reason: 'transcript_missing' }, markers: { available: true } }, moments: [] });
        const client = make(json(good));
        assert.deepStrictEqual(await momentsOf(client).get({ minScore: 0 }), good);
    }
    {
        const client = make(json({ status: 404, title: 'Not found', code: 'resource.not_found', detail: 'Moments not found' }, 404));
        await assert.rejects(() => momentsOf(client).get(), (err) => isErr(err, 'resource.not_found', 404));
    }
    console.log(`moments sdk (${label}): query bounds/serialization, validated document (tracks/moments/bounds), refusals and browser bundle pass`);
}

(async () => {
    await runSuite(require('../src/core'), 'cjs');
    const browser = await import('../browser/openvibe-sdk.mjs');
    await runSuite(browser, 'browser');
})().catch((err) => { console.error(err); process.exit(1); });
