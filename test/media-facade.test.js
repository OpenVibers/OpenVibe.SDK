'use strict';
// The unified per-object Media facade (plan-media-brain-1217 §3: "sdk.media(object) wraps
// all of it"): one binding carries the timeline, frames and transcript clients for a single
// canonical object, each validating its id exactly as its own factory does.
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const T0 = '2026-12-17T10:00:00.000Z';
const T1 = '2026-12-17T10:02:00.000Z';
const snapshot = {
    object_id: OBJECT, started_at: T0, snapshot_at: T1, revision: 3, live_edge_at: null, live_edge_ms: null,
    ranges: [{ from_ms: 0, to_ms: 120000, sources: ['ram', 'disk'], from: T0, to: T1 }],
    gaps: [{ from_ms: 120000, to_ms: 125000, reason: 'restart' }],
    markers: [{ id: 'chapter_open', at_ms: 1000, kind: 'chapter', at: T0 }],
    hls: { url: `https://openvibe.media/v1/timelines/${OBJECT}/hls.m3u8` },
    thumbnails: { vtt_url: `https://openvibe.media/v1/timelines/${OBJECT}/storyboard.vtt`, interval_seconds: 5 },
};

(async () => {
    const { createClient } = require('../src/core');
    const seen = [];
    const client = createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token',
        retries: 0,
        fetch: async (url, init) => {
            seen.push({ url: String(url), init });
            return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });
        },
    });

    assert.strictEqual(typeof client.media, 'function', 'client.media(objectId) exists');
    assert.throws(() => client.media('not-an-object'), TypeError, 'a bad object id is refused by the bound factories');

    const media = client.media(OBJECT);
    assert.strictEqual(media.objectId, OBJECT);
    assert.ok(Object.isFrozen(media), 'the facade is frozen like the per-object clients');
    assert.strictEqual(media.timeline.objectId, OBJECT);
    assert.strictEqual(media.frames.objectId, OBJECT);
    assert.strictEqual(media.transcript.objectId, OBJECT);
    assert.strictEqual(typeof media.timeline.get, 'function');
    assert.strictEqual(typeof media.timeline.hls, 'function');
    assert.strictEqual(typeof media.frames.at, 'function');
    assert.strictEqual(typeof media.frames.strip, 'function');
    assert.strictEqual(typeof media.frames.search, 'function');
    assert.strictEqual(typeof media.transcript.get, 'function');
    assert.strictEqual(typeof media.transcript.captions, 'function');
    assert.strictEqual(typeof media.transcript.audioEvents, 'function');

    // The bound timeline is the real client: its read goes to this object's timeline path.
    const out = await media.timeline.get();
    assert.deepStrictEqual(out, snapshot);
    assert.ok(seen[0].url.includes(`/v1/timelines/${OBJECT}`), `timeline read hits the object path: ${seen[0].url}`);

    console.log('media-facade.test.js passed');
})().catch((err) => { console.error(err); process.exit(1); });
