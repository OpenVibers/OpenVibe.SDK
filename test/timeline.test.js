'use strict';
// openvibe-sdk/timeline + client.media(object): one canonical Media object bound to its verified
// timeline snapshot, on-demand frames and transcript clients. Runs against the CommonJS core and
// the checked-in browser bundle; a wrong object echo or malformed snapshot is sdk.bad_response.
const assert = require('assert');
const timelineModule = require('../src/timeline');

const OBJECT = 'med_00000000000000000000000000';
const frame = (at) => ({
    id: `f_${at}`, at_ms: at, width: 640, height: 360, mime: 'image/webp',
    url: `/v1/frames/${OBJECT}/assets/f_${at}.webp`, score: 0.5, reasons: ['scene'], source: 'sampled',
});
const snapshot = (over = {}) => ({
    object_id: OBJECT, revision: 3, snapshot_at: '2026-12-19T10:00:00.000Z',
    ranges: [{ from_ms: 0, to_ms: 60000, from: '2026-12-19T10:00:00.000Z', to: '2026-12-19T10:01:00.000Z' }],
    gaps: [], markers: [{ id: 'm1', at_ms: 1000, kind: 'chapter', title: 'Intro' }],
    live_edge_ms: 60000, started_at: '2026-12-19T10:00:00.000Z', hls: { url: 'https://media.example/hls.m3u8' }, thumbnails: null,
    ...over,
});
const doc = () => ({ object_id: OBJECT, app_id: 'live', kind: 'vod', duration_ms: 60000, language: 'en', segments: [], text: '', sound_events: [] });
const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8' },
});

async function runSuite(mod, label) {
    const { createClient, OpenVibeError } = mod;
    const createTimelineClient = (mod.timeline && mod.timeline.createTimelineClient) || timelineModule.createTimelineClient;
    const makeClient = (reply) => {
        const seen = [];
        const client = createClient({
            baseUrls: { media: 'https://media.example' },
            audiences: { media: 'openvibe.media' },
            token: 'owner-token', retries: 0,
            fetch: async (url, init) => {
                seen.push({ url: String(url), init });
                return typeof reply === 'function' ? reply(seen[seen.length - 1]) : reply;
            },
        });
        return { client, seen };
    };

    // client.media(): one object, all three clients bound; timeline().get() reads the snapshot.
    {
        const { client, seen } = makeClient((req) => {
            if (req.url.includes('/v1/timelines/')) return json(snapshot());
            if (req.url.includes('/v1/frames/')) return json({ object_id: OBJECT, at_ms: 1200, frame: frame(1200) });
            return json(doc());
        });
        assert.strictEqual(typeof client.media, 'function');
        const media = client.media(OBJECT);
        assert.ok(Object.isFrozen(media));
        assert.strictEqual(media.objectId, OBJECT);
        assert.strictEqual(media.frames.objectId, OBJECT);
        assert.strictEqual(media.transcript.objectId, OBJECT);
        assert.strictEqual(media.timeline().objectId, OBJECT);

        const got = await media.timeline().get();
        assert.deepStrictEqual(got, snapshot());
        const timelineUrl = new URL(seen[0].url);
        assert.strictEqual(timelineUrl.origin + timelineUrl.pathname, `https://media.example/v1/timelines/${OBJECT}`);
        assert.strictEqual(timelineUrl.search, '');
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer owner-token');

        const at = await media.frames.at(1200);
        assert.strictEqual(at.frame.at_ms, 1200);
        assert.strictEqual(new URL(seen[1].url).pathname, `/v1/frames/${OBJECT}`);
        const tdoc = await media.transcript.get();
        assert.strictEqual(tdoc.object_id, OBJECT);
        assert.strictEqual(new URL(seen[2].url).pathname, `/v1/transcripts/${OBJECT}`);
        assert.strictEqual(seen.length, 3);
    }

    // Direct timeline client: validation refuses a wrong object echo and malformed snapshots.
    {
        const { client } = makeClient(json(snapshot({ object_id: 'med_11111111111111111111111111' })));
        await assert.rejects(client.media(OBJECT).timeline().get(), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        for (const bad of [
            snapshot({ revision: -1 }), snapshot({ revision: '3' }), snapshot({ snapshot_at: 12 }),
            snapshot({ ranges: null }), snapshot({ gaps: {} }), snapshot({ markers: 'x' }),
            snapshot({ ranges: [{ from_ms: 10, to_ms: 5 }] }),
            snapshot({ gaps: [{ from_ms: -1, to_ms: 5, reason: 'restart' }] }),
            snapshot({ markers: [{ id: 7, at_ms: 0, kind: 'chapter' }] }),
            snapshot({ live_edge_ms: -5 }), snapshot({ hls: { url: 7 } }), snapshot({ thumbnails: 1 }),
        ]) {
            const { client: c } = makeClient(() => json(bad));
            await assert.rejects(c.media(OBJECT).timeline().get(), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response', JSON.stringify(bad));
        }
        const { client: c404 } = makeClient(() => json({ detail: 'not found' }, 404));
        await assert.rejects(c404.media(OBJECT).timeline().get(), (err) => err instanceof OpenVibeError && err.status === 404);
    }

    // Malformed ids are refused before any network call.
    {
        const { client, seen } = makeClient(() => json(snapshot()));
        for (const id of ['med_bad', '', null, undefined, `m${OBJECT}`]) {
            assert.throws(() => client.media(id), TypeError);
            assert.throws(() => createTimelineClient(client, id), TypeError);
        }
        assert.throws(() => createTimelineClient({}, OBJECT), TypeError);
        assert.strictEqual(seen.length, 0);
    }

    console.log(`timeline sdk (${label}): media(object) facade, timeline GET, validation of snapshots/ids, shared clients pass`);
}

(async () => {
    await runSuite(require('../src/core'), 'cjs');
    const browser = await import('../browser/openvibe-sdk.mjs');
    await runSuite(browser, 'browser');
})().catch((err) => { console.error(err); process.exit(1); });
