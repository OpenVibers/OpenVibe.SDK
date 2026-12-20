'use strict';
// sdk.timeline(id).search() (plan-media-brain-1217 §3; server in Media #729): consent-aware
// search over transcript text, sound events and markers. The strict validator mirrors the
// server answer exactly, including its singular 'marker' match kind and track availability.
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const answer = {
    object_id: OBJECT, revision: 7, query: 'launch countdown', from_ms: 0, to_ms: 60000,
    tracks: {
        transcript: { available: true },
        sound: { available: false, reason: 'transcript_missing' },
        markers: { available: true },
    },
    matches: [
        { kind: 'transcript', at_ms: 1200, end_ms: 3400, text: 'we begin the launch countdown now' },
        { kind: 'marker', at_ms: 5000, marker_kind: 'chapter', label: 'Launch' },
    ],
    truncated: false,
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
    assert.strictEqual(typeof timeline.search, 'function', 'timeline.search exists');

    seen.length = 0;
    assert.deepStrictEqual(await timeline.search({ q: 'launch countdown', kinds: ['transcript', 'markers'], from: 0, to: 60000, limit: 10 }), answer);
    assert.ok(seen[0].url.includes(`/v1/timelines/${OBJECT}/search?q=launch+countdown&kinds=transcript%2Cmarkers&from=0&to=60000&limit=10`), `query: ${seen[0].url}`);
    assert.deepStrictEqual(await timeline.search({ q: 'launch countdown' }), answer);

    // Bad inputs are refused client-side.
    for (const bad of [
        {}, { q: '' }, { q: '  ' }, { q: 'x'.repeat(121) }, { q: 42 },
        { q: 'a', kinds: 'transcript' }, { q: 'a', kinds: [] }, { q: 'a', kinds: ['vision'] },
        { q: 'a', kinds: ['sound', 'sound'] }, { q: 'a', from: -1 }, { q: 'a', from: 1.5 },
        { q: 'a', from: 100, to: 100 }, { q: 'a', from: 0, to: 31 * 24 * 3600 * 1000 },
        { q: 'a', limit: 0 }, { q: 'a', limit: 51 },
    ]) {
        await assert.rejects(timeline.search(bad), TypeError, `search(${JSON.stringify(bad)?.slice(0, 60)}) refused`);
    }

    // Malformed answers are bad responses: a tracks list instead of the track map, a 'markers'
    // match kind (the server sends singular 'marker'), a transcript match without its text, an
    // unavailable track without a reason, and another object's answer.
    for (const badBody of [
        { ...answer, tracks: [{ kind: 'transcript', available: true, values: [] }] },
        { ...answer, matches: [{ kind: 'markers', at_ms: 5000, marker_kind: 'chapter' }] },
        { ...answer, matches: [{ kind: 'transcript', at_ms: 1, end_ms: 2 }] },
        { ...answer, tracks: { ...answer.tracks, sound: { available: false } } },
        { ...answer, object_id: 'med_11111111111111111111111111' },
    ]) {
        reply = () => json(badBody);
        await assert.rejects(timeline.search({ q: 'launch' }), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response', `malformed search answer refused: ${JSON.stringify(badBody).slice(0, 80)}`);
    }

    // Browser bundle parity: the same search on the browser build's timeline client.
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
        assert.strictEqual(typeof btimeline.search, 'function', 'browser timeline.search exists');
        assert.deepStrictEqual(await btimeline.search({ q: 'launch countdown', kinds: ['transcript', 'markers'], from: 0, to: 60000, limit: 10 }), answer);
        assert.ok(bseen[0].url.includes(`/v1/timelines/${OBJECT}/search?q=launch+countdown&kinds=transcript%2Cmarkers&from=0&to=60000&limit=10`), `browser query: ${bseen[0].url}`);
        await assert.rejects(btimeline.search({ q: '' }), TypeError, 'browser search refuses empty q');
        await assert.rejects(btimeline.search({ q: 'a', limit: 51 }), TypeError, 'browser search refuses limit > 50');
    }

    console.log('timeline-search.test.js passed');
})().catch((err) => { console.error(err); process.exit(1); });
