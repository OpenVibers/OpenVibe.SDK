'use strict';
// openvibe-sdk/clip + client.clips: wall-clock and elapsed Media clip create (POST /v1/clips, 202)
// and status (GET /v1/clips/:id), local request validation, generated Idempotency-Key, and strict
// response validation. Runs against the CommonJS core and the checked-in browser bundle.
const assert = require('assert');
const clipModule = require('../src/clip');

const OBJECT = 'med_00000000000000000000000000';
const CLIP = 'med_11111111111111111111111111';
const clipView = (over = {}) => ({
    id: 12, app_id: 'media-hub', title: 'Clip', status: 'processing', visibility: 'private', is_public: false,
    playback_url: '', start_time: 0, end_time: 5, duration_seconds: 5, created_at: '2026-12-19T10:00:00Z', ...over,
});
const accepted = (over = {}) => ({ object_id: OBJECT, from_ms: 0, to_ms: 5000, clip_object_id: CLIP, actual: null, clip: clipView(), ...over });
const ready = (over = {}) => ({
    object_id: OBJECT, from_ms: 0, to_ms: 5000, clip_object_id: CLIP, actual: { from_ms: 100, to_ms: 5000 },
    clip: clipView({ status: 'ready', playback_url: 'https://media.example/c/12', watch_id: 'w1', vod_id: 7 }), ...over,
});
const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8' },
});

async function runSuite(mod, label) {
    const { createClient, OpenVibeError } = mod;
    const createClipClient = (mod.clip && mod.clip.createClipClient) || clipModule.createClipClient;
    const makeClient = (reply) => {
        const seen = [];
        const client = createClient({
            baseUrls: { media: 'https://media.example' }, audiences: { media: 'openvibe.media' },
            token: 'owner-token', retries: 0,
            fetch: async (url, init) => { seen.push({ url: String(url), init }); return typeof reply === 'function' ? reply(seen[seen.length - 1]) : reply; },
        });
        return { client, seen };
    };

    // client.clips is a cached, frozen client: create with elapsed ms and UTC, then status.
    {
        const { client, seen } = makeClient((req) => json(req.url.endsWith('/v1/clips') ? accepted() : ready(), req.url.endsWith('/v1/clips') ? 202 : 200));
        assert.strictEqual(typeof client.clips.create, 'function');
        assert.strictEqual(client.clips, client.clips, 'client.clips is cached');
        assert.ok(Object.isFrozen(client.clips));
        const out = await client.clips.create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 });
        assert.deepStrictEqual(out, accepted());
        assert.strictEqual(new URL(seen[0].url).origin + new URL(seen[0].url).pathname, 'https://media.example/v1/clips');
        assert.strictEqual(seen[0].init.method, 'POST');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer owner-token');
        assert.strictEqual(seen[0].init.headers.get('idempotency-key'), seen[0].init.headers.get('Idempotency-Key'));
        assert.match(String(seen[0].init.headers.get('Idempotency-Key') || ''), /^[!-~]{8,200}$/, 'an Idempotency-Key is generated');
        assert.deepStrictEqual(JSON.parse(seen[0].init.body), { object_id: OBJECT, from_ms: 0, to_ms: 5000 });

        const utcAccepted = { object_id: OBJECT, from: '2026-12-19T10:00:00.000Z', to: '2026-12-19T10:00:05.500Z', clip_object_id: CLIP, actual: null, clip: clipView() };
        const { client: uc, seen: useen } = makeClient(() => json(utcAccepted, 202));
        const uout = await uc.clips.create({ object_id: OBJECT, from: '2026-12-19T10:00:00.000Z', to: '2026-12-19T10:00:05.500Z' }, { idempotencyKey: 'custom-key-1234' });
        assert.deepStrictEqual(uout, utcAccepted);
        assert.strictEqual(useen[0].init.headers.get('Idempotency-Key'), 'custom-key-1234');
        assert.deepStrictEqual(JSON.parse(useen[0].init.body), { object_id: OBJECT, from: '2026-12-19T10:00:00.000Z', to: '2026-12-19T10:00:05.500Z' });

        const { client: sc, seen: sseen } = makeClient(() => json(ready()));
        const status = await sc.clips.status(CLIP);
        assert.deepStrictEqual(status, ready());
        assert.strictEqual(new URL(sseen[0].url).pathname, `/v1/clips/${CLIP}`);
        assert.strictEqual(sseen[0].init.method, 'GET');
        assert.strictEqual(sseen[0].init.headers.get('authorization'), 'Bearer owner-token');
    }

    // Local validation refuses bad windows and keys before any network call.
    {
        const { client, seen } = makeClient(() => json(accepted(), 202));
        const bad = [
            null, [], {},
            { object_id: 'med_bad', from_ms: 0, to_ms: 10 },
            { object_id: OBJECT, from_ms: 0, to_ms: 10, from: '2026-12-19T10:00:00Z' },
            { object_id: OBJECT, from_ms: 0, to_ms: 10, extra: 1 },
            { object_id: OBJECT, from_ms: 10, to_ms: 10 },
            { object_id: OBJECT, from_ms: -1, to_ms: 10 },
            { object_id: OBJECT, from_ms: 0.5, to_ms: 10 },
            { object_id: OBJECT, from: '2026-12-19T10:00:00+00:00', to: '2026-12-19T10:00:05Z' },
            { object_id: OBJECT, from: '2026-02-30T10:00:00Z', to: '2026-03-01T10:00:00Z' },
            { object_id: OBJECT, from: '2026-12-19T10:00:05Z', to: '2026-12-19T10:00:05Z' },
        ];
        for (const req of bad) await assert.rejects(client.clips.create(req), TypeError, JSON.stringify(req));
        await assert.rejects(client.clips.create({ object_id: OBJECT, from_ms: 0, to_ms: 10 }, { idempotencyKey: 'short' }), TypeError);
        await assert.rejects(client.clips.create({ object_id: OBJECT, from_ms: 0, to_ms: 10 }, { idempotencyKey: 'has space inside' }), TypeError);
        await assert.rejects(client.clips.status('med_bad'), TypeError);
        assert.throws(() => createClipClient(null), TypeError);
        assert.strictEqual(seen.length, 0, 'invalid input never reaches the network');
    }

    // Malformed or mismatched server answers are sdk.bad_response, never accepted.
    {
        for (const bad of [
            accepted({ object_id: 'med_22222222222222222222222222' }),
            accepted({ from_ms: 0, to_ms: 9999 }),
            accepted({ actual: { from_ms: 10 } }),
            accepted({ clip: clipView({ status: 'weird' }) }),
            accepted({ clip: null }),
            accepted({ clip_object_id: 'bad' }),
        ]) {
            const { client } = makeClient(() => json(bad, 202));
            await assert.rejects(client.clips.create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 }), (e) => e instanceof OpenVibeError && e.code === 'sdk.bad_response', JSON.stringify(bad));
        }
        const { client: wrongStatus } = makeClient(() => json(accepted(), 200));
        await assert.rejects(wrongStatus.clips.create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 }), (e) => e instanceof OpenVibeError && e.code === 'sdk.bad_response');
        const { client: mismatched } = makeClient(() => json(ready({ clip_object_id: 'med_22222222222222222222222222' })));
        await assert.rejects(mismatched.clips.status(CLIP), (e) => e instanceof OpenVibeError && e.code === 'sdk.bad_response');
        const { client: html } = makeClient(() => new Response('<html>', { status: 202, headers: { 'content-type': 'text/html' } }));
        await assert.rejects(html.clips.create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 }), (e) => e instanceof OpenVibeError && e.code === 'sdk.bad_response');
    }

    // Server refusals surface as the client's normal OpenVibeError with status preserved.
    {
        const { client } = makeClient(() => json({ type: 'https://openvibe.media/problems/timeline.window_unavailable', status: 422, code: 'timeline.window_unavailable', detail: 'no verified window' }, 422));
        await assert.rejects(client.clips.create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 }), (e) => e instanceof OpenVibeError && e.status === 422 && e.code === 'timeline.window_unavailable');
    }

    console.log(`clip sdk (${label}): client.clips create(ELAPSED/UTC)+status, generated Idempotency-Key, local validation, strict response checks pass`);
}

(async () => {
    await runSuite(require('../src/core'), 'cjs');
    const browser = await import('../browser/openvibe-sdk.mjs');
    await runSuite(browser, 'browser');
})().catch((err) => { console.error(err); process.exit(1); });
