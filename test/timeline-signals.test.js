'use strict';
// sdk.timeline(id).signals() (plan-media-brain-1217 §3 endpoint table; server in Media #725):
// downsampled chart buckets per kind over a half-open elapsed window. The strict validator
// mirrors the server answer {object_id, revision, from_ms, to_ms, bucket_ms, tracks[]} —
// unlike the loose broadcasts.signals passthrough, a shape drift fails here, not in callers.
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const answer = {
    object_id: OBJECT, revision: 7, from_ms: 0, to_ms: 60000, bucket_ms: 5000,
    tracks: [
        { kind: 'speech', available: true, values: [{ from_ms: 0, to_ms: 5000, value: 0.5 }, { from_ms: 5000, to_ms: 10000, value: 1 }] },
        { kind: 'sound', available: false, reason: 'transcript_unavailable', values: [] },
        { kind: 'markers', available: true, values: [{ from_ms: 0, to_ms: 5000, value: 0 }] },
    ],
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

(async () => {
    const { createClient, OpenVibeError } = require('../src/core');
    const seen = [];
    let reply = () => json(answer);
    const client = createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token',
        retries: 0,
        fetch: async (url, init) => { seen.push({ url: String(url), init }); return reply(String(url)); },
    });
    const timeline = client.timeline(OBJECT);
    assert.strictEqual(typeof timeline.signals, 'function', 'timeline.signals exists');

    seen.length = 0;
    assert.deepStrictEqual(await timeline.signals({ kinds: ['speech', 'markers'], from: 0, to: 60000, bucket_ms: 5000 }), answer);
    assert.ok(seen[0].url.includes(`/v1/timelines/${OBJECT}/signals?kinds=speech%2Cmarkers&from=0&to=60000&bucket_ms=5000`), `query: ${seen[0].url}`);

    // Bad inputs are refused client-side.
    for (const bad of [{ kinds: ['vision'] }, { kinds: 'speech' }, { kinds: [] }, { from: -1 }, { from: 1.5 }, { to: 10, from: 10 }, { bucket_ms: 999 }, { bucket_ms: 'x' }]) {
        await assert.rejects(timeline.signals(bad), TypeError, `signals(${JSON.stringify(bad)}) refused`);
    }

    // Malformed answers are bad responses: object-shaped tracks (the loose mock shape), a speech
    // value above 1, a bucket outside the window, an unavailable track without its reason, a
    // duplicated kind, and another object's answer.
    for (const badBody of [
        { ...answer, tracks: { speech: { available: true, values: [] } } },
        { ...answer, tracks: [{ kind: 'speech', available: true, values: [{ from_ms: 0, to_ms: 5000, value: 1.5 }] }] },
        { ...answer, tracks: [{ kind: 'markers', available: true, values: [{ from_ms: 0, to_ms: 99000, value: 1 }] }] },
        { ...answer, tracks: [{ kind: 'speech', available: false, values: [] }] },
        { ...answer, tracks: [answer.tracks[0], answer.tracks[0]] },
        { ...answer, object_id: 'med_11111111111111111111111111' },
    ]) {
        reply = () => json(badBody);
        await assert.rejects(timeline.signals({}), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response', `malformed signals answer refused: ${JSON.stringify(badBody).slice(0, 80)}`);
    }

    // Browser bundle parity: the same signals call on the browser build's timeline client.
    {
        const browser = await import('../browser/openvibe-sdk.mjs');
        const bseen = [];
        const bclient = browser.createClient({
            baseUrls: { media: 'https://media.example' },
            audiences: { media: 'openvibe.media' },
            token: 'owner-token',
            retries: 0,
            fetch: async (url, init) => { bseen.push({ url: String(url), init }); return json(answer); },
        });
        const btimeline = bclient.timeline(OBJECT);
        assert.strictEqual(typeof btimeline.signals, 'function', 'browser timeline.signals exists');
        assert.deepStrictEqual(await btimeline.signals({ kinds: ['speech', 'markers'], from: 0, to: 60000, bucket_ms: 5000 }), answer);
        assert.ok(bseen[0].url.includes(`/v1/timelines/${OBJECT}/signals?`), `browser query: ${bseen[0].url}`);
        await assert.rejects(btimeline.signals({ kinds: ['vision'] }), TypeError, 'browser signals refuses unknown kind');
        await assert.rejects(btimeline.signals({ from: -1 }), TypeError, 'browser signals refuses negative from');
    }

    console.log('timeline-signals.test.js passed');
})().catch((err) => { console.error(err); process.exit(1); });
