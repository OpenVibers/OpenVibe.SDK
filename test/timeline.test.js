'use strict';
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const OTHER = 'med_11111111111111111111111111';
const T0 = '2026-12-17T10:00:00.000Z';
const T1 = '2026-12-17T10:02:00.000Z';
const snapshot = {
    object_id: OBJECT, started_at: T0, snapshot_at: T1, revision: 3, live_edge_at: null, live_edge_ms: null,
    ranges: [{ from_ms: 0, to_ms: 120000, sources: ['ram', 'disk'], from: T0, to: T1 }],
    gaps: [{ from_ms: 120000, to_ms: 125000, reason: 'restart' }],
    markers: [{ id: 'chapter_open', at_ms: 1000, kind: 'chapter', at: T0 }],
    hls: { url: `https://openvibe.media/v1/timelines/${OBJECT}/hls.m3u8` },
    thumbnails: { vtt_url: `https://openvibe.media/v1/timelines/${OBJECT}/storyboard.vtt`, interval_seconds: 5 },
    chapters: { status: 'ready', revision: 2, items: [{
        id: 'chapter_open', from_ms: 1000, to_ms: 30000, title: 'Building the robot arm', badges: ['device', 'topic'],
        event_ids: ['evt_00000000000000000000000000'], playback: { from_ms: 1000, to_ms: 30000 },
    }] },
};
const eventPage = {
    object_id: OBJECT, head_revision: 14,
    events: [
        { event_id: 'evt_00000000000000000000000000', object_id: OBJECT, revision: 5, source: { kind: 'ingest', event_id: 'part_1' },
            part_id: 'part_1', at_ms: 0, at: T0, playback: { state: 'playable', at_ms: 0 }, provenance: 'declared', kind: 'part_boundary',
            payload: { device: 'desktop', client: 'studio' } },
        { event_id: 'evt_11111111111111111111111111', object_id: OBJECT, revision: 6, source: { kind: 'ingest', event_id: 'gap_1' },
            at_ms: 120000, playback: { state: 'gap' }, provenance: 'confirmed', kind: 'gap', payload: { to_ms: 125000, reason: 'restart' } },
        { event_id: 'evt_22222222222222222222222222', object_id: OBJECT, revision: 7, source: { kind: 'vision', event_id: 'scene_1' },
            at_ms: 126000, playback: { state: 'playable', at_ms: 126000 }, provenance: 'detected', kind: 'frame_scene',
            payload: { frame_id: 'frame_9', score: 0.87 } },
        { event_id: 'evt_33333333333333333333333333', object_id: OBJECT, revision: 8, source: { kind: 'creator', event_id: 'switch_1' },
            at_ms: 130000, playback: { state: 'playable', at_ms: 130000 }, provenance: 'declared', kind: 'part_boundary',
            payload: { device: 'phone', orientation: 'portrait', os_family: 'android', client: 'studio', capture: 'back_camera', network: 'cellular' } },
        { event_id: 'evt_44444444444444444444444444', object_id: OBJECT, revision: 9, source: { kind: 'vision', event_id: 'app_1' },
            at_ms: 140000, playback: { state: 'playable', at_ms: 140000 }, provenance: 'detected', kind: 'app', payload: { kind: 'game', label: 'Scraplandia' } },
        { event_id: 'evt_55555555555555555555555555', object_id: OBJECT, revision: 10, source: { kind: 'rundown', event_id: 'topic_1' },
            at_ms: 150000, playback: { state: 'unavailable' }, provenance: 'detected', kind: 'rundown_topic', payload: { label: 'Building the robot arm' } },
        { event_id: 'evt_66666666666666666666666666', object_id: OBJECT, revision: 11, source: { kind: 'chat', event_id: 'voice_1' },
            at_ms: 160000, playback: { state: 'playable', at_ms: 160000 }, provenance: 'detected', kind: 'speaker', payload: { ordinal: 2, label: 'Alex' } },
        { event_id: 'evt_77777777777777777777777777', object_id: OBJECT, revision: 12, source: { kind: 'chat', event_id: 'raid_1' },
            at_ms: 170000, playback: { state: 'playable', at_ms: 170000 }, provenance: 'confirmed', kind: 'raid', payload: { count: 42 } },
        { event_id: 'evt_88888888888888888888888888', object_id: OBJECT, revision: 13, source: { kind: 'media', event_id: 'brb_1' },
            at_ms: 180000, playback: { state: 'gap' }, provenance: 'declared', kind: 'brb', payload: { state: 'start' } },
        { event_id: 'evt_99999999999999999999999999', object_id: OBJECT, revision: 14, source: { kind: 'media', event_id: 'health_1' },
            at_ms: 190000, playback: { state: 'playable', at_ms: 190000 }, provenance: 'detected', kind: 'health', payload: { state: 'degraded' } },
    ],
    next_cursor: 'abc12345.def-6789',
};
const AT_WALL = '2026-12-17T10:00:02.500Z';
const AT_MS = Date.parse(AT_WALL);
const atFound = {
    object_id: OBJECT, at: AT_WALL, elapsed_ms: 2500, in_gap: false,
    range: { from_ms: 0, to_ms: 9000, from: '2026-12-17T10:00:00.000Z', to: '2026-12-17T10:00:09.000Z' },
    revision: 3,
};
const atGap = { object_id: OBJECT, at: '2026-12-17T10:00:15.000Z', elapsed_ms: null, in_gap: true, range: null, revision: 3 };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const text = (body, type = 'text/plain') => new Response(body, { status: 200, headers: { 'content-type': `${type}; charset=utf-8` } });

async function runSuite(mod, label) {
    const { createClient, OpenVibeError } = mod;
    const createTimelineClient = mod.timeline && mod.timeline.createTimelineClient;
    assert.strictEqual(typeof createTimelineClient, 'function');
    const seen = [];
    const make = (reply) => createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token',
        retries: 0,
        fetch: async (url, init) => {
            seen.push({ url: String(url), init });
            return typeof reply === 'function' ? reply(seen[seen.length - 1]) : reply;
        },
    });

    // Snapshot read: canonical object in the path, owner token, manual redirect, validated media.timeline@1.
    {
        seen.length = 0;
        const client = make(() => json(snapshot));
        assert.strictEqual(typeof client.timeline, 'function');
        const out = await client.timeline(OBJECT).get();
        assert.deepStrictEqual(out, snapshot);
        assert.deepStrictEqual(await client.timeline(OBJECT).snapshot(), snapshot, 'snapshot is an alias of get');
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, `https://media.example/v1/timelines/${OBJECT}`);
        assert.strictEqual(url.search, '');
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(seen[0].init.redirect, 'manual');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer owner-token');
        assert.strictEqual(seen[0].init.headers.get('accept'), 'application/json');
    }

    // Verified events page: the timeline twin route, limit/cursor passed as query, owner token, strict page validation.
    {
        seen.length = 0;
        const client = make(() => json(eventPage));
        const api = client.timeline(OBJECT);
        assert.strictEqual(typeof api.events, 'function');
        const out = await api.events({ limit: 2, cursor: 'abc12345.def-6789' });
        assert.deepStrictEqual(out, eventPage);
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, `https://media.example/v1/timelines/${OBJECT}/events`);
        assert.strictEqual(url.searchParams.get('limit'), '2');
        assert.strictEqual(url.searchParams.get('cursor'), 'abc12345.def-6789');
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(seen[0].init.redirect, 'manual');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer owner-token');
        // null next_cursor and an empty page are valid contracts too.
        const empty = make(() => json({ object_id: OBJECT, head_revision: 1, events: [], next_cursor: null }));
        assert.deepStrictEqual(await empty.timeline(OBJECT).events(), { object_id: OBJECT, head_revision: 1, events: [], next_cursor: null });
        // Bad inputs are refused before any request leaves.
        const callsBefore = seen.length;
        await assert.rejects(api.events({ limit: 0 }), TypeError);
        await assert.rejects(api.events({ limit: 101 }), TypeError);
        await assert.rejects(api.events({ limit: 1.5 }), TypeError);
        await assert.rejects(api.events({ cursor: 'short' }), TypeError);
        await assert.rejects(api.events({ cursor: 'has space in it ok' }), TypeError);
        assert.strictEqual(seen.length, callsBefore, 'invalid events input must not fetch');
        // Malformed pages are bad responses, never data: extra envelope key, foreign object, bad event kind, gap with playback position.
        const bad = (mutate) => { const page = JSON.parse(JSON.stringify(eventPage)); mutate(page); return page; };
        for (const reply of [
            bad((x) => { x.extra = 1; }),
            bad((x) => { x.object_id = OTHER; }),
            bad((x) => { x.events[0].kind = 'mystery'; }),
            bad((x) => { x.events[1].playback = { state: 'gap', at_ms: 5 }; }),
            bad((x) => { x.events[2].payload.score = 1.5; }),
            bad((x) => { x.next_cursor = 42; }),
            bad((x) => { x.events[3].payload.device = 'toaster'; }),
            bad((x) => { x.events[4].payload.label = ''; }),
            bad((x) => { x.events[6].payload.ordinal = 0; }),
            bad((x) => { x.events[7].payload.count = 0; }),
            bad((x) => { x.events[8].payload.state = 'pause'; }),
            bad((x) => { x.events[9].payload.state = 'fine'; }),
            bad((x) => { x.head_revision = 0; }),
        ]) {
            const c = make(() => json(reply));
            await assert.rejects(c.timeline(OBJECT).events(), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        }
    }

    // Wall-clock locator: epoch ms, RFC 3339 and Date forms canonicalise to one /at query; gaps and bad shapes refuse.
    {
        seen.length = 0;
        const client = make((req) => json(new URL(req.url).searchParams.get('at') === String(Date.parse(atGap.at)) ? atGap : atFound));
        const api = client.timeline(OBJECT);
        assert.strictEqual(typeof api.at, 'function');
        assert.deepStrictEqual(await api.at(AT_MS), atFound);
        assert.deepStrictEqual(await api.at(AT_WALL), atFound, 'RFC 3339 form locates the same instant');
        assert.deepStrictEqual(await api.at(new Date(AT_MS)), atFound, 'Date form locates the same instant');
        assert.deepStrictEqual(await api.at('2026-12-17T12:00:02.500+02:00'), atFound, 'offset form locates the same instant');
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, `https://media.example/v1/timelines/${OBJECT}/at`);
        assert.strictEqual(url.searchParams.get('at'), String(AT_MS));
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer ' + 'owner-token');
        assert.deepStrictEqual(await api.at(Date.parse(atGap.at)), atGap, 'a gap instant answers in_gap with no position');
        const callsBefore = seen.length;
        for (const bad of [-1, 1.5, NaN, 'banana', '2026-02-30T00:00:00Z', '2026-12-17T25:00:00Z', '2026-12-17', null, undefined, new Date('nope')]) {
            await assert.rejects(api.at(bad), TypeError);
        }
        assert.strictEqual(seen.length, callsBefore, 'invalid at input must not fetch');
        const bad = (mutate) => { const v = JSON.parse(JSON.stringify(atFound)); mutate(v); return v; };
        for (const reply of [
            bad((x) => { x.extra = 1; }),
            bad((x) => { x.object_id = OTHER; }),
            bad((x) => { x.at = '2026-12-17T10:00:03.000Z'; }),
            bad((x) => { x.range = null; }),
            bad((x) => { x.elapsed_ms = null; }),
            bad((x) => { x.elapsed_ms = 9000; }),
            bad((x) => { x.elapsed_ms = -1; }),
            bad((x) => { x.in_gap = 'yes'; }),
            bad((x) => { x.in_gap = true; }),
            bad((x) => { x.revision = 0; }),
            bad((x) => { x.range.from = x.range.to; }),
        ]) {
            const c = make(() => json(reply));
            await assert.rejects(c.timeline(OBJECT).at(AT_MS), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        }
        const nullRevision = make(() => json({ ...atFound, revision: null }));
        assert.deepStrictEqual(await nullRevision.timeline(OBJECT).at(AT_MS), { ...atFound, revision: null });
    }

    // Ranges projection: the watchable ranges, gaps and live edge out of the validated snapshot, nothing else.
    {
        seen.length = 0;
        const client = make(() => json(snapshot));
        const api = client.timeline(OBJECT);
        assert.strictEqual(typeof api.ranges, 'function');
        const out = await api.ranges();
        assert.deepStrictEqual(out, {
            object_id: snapshot.object_id, revision: snapshot.revision, snapshot_at: snapshot.snapshot_at,
            started_at: snapshot.started_at, live_edge_at: snapshot.live_edge_at, live_edge_ms: snapshot.live_edge_ms,
            ranges: snapshot.ranges, gaps: snapshot.gaps,
        });
        assert.strictEqual(new URL(seen[0].url).pathname, `/v1/timelines/${OBJECT}`, 'ranges reads the snapshot route');
        const noEdge = make(() => json({ ...snapshot, started_at: null, live_edge_at: null, live_edge_ms: null, ranges: [], gaps: [] }));
        assert.deepStrictEqual(await noEdge.timeline(OBJECT).ranges(), {
            object_id: OBJECT, revision: snapshot.revision, snapshot_at: snapshot.snapshot_at,
            started_at: null, live_edge_at: null, live_edge_ms: null, ranges: [], gaps: [],
        }, 'no live edge and no ranges project honestly');
        const broken = make(() => json({ ...snapshot, ranges: [{ from_ms: 5, to_ms: 5, sources: ['ram'] }] }));
        await assert.rejects(broken.timeline(OBJECT).ranges(), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
    }

    // Playback text: HLS playlist and storyboard VTT are text responses with the matching Accept headers.
    {
        seen.length = 0;
        const client = make((seenReq) => seenReq.url.endsWith('/hls.m3u8')
            ? text('#EXTM3U\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl')
            : text('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nframe\n', 'text/vtt'));
        const playlist = await client.timeline(OBJECT).hls();
        assert.match(playlist, /^#EXTM3U/);
        assert.strictEqual(new URL(seen[0].url).pathname, `/v1/timelines/${OBJECT}/hls.m3u8`);
        assert.strictEqual(seen[0].init.headers.get('accept'), 'application/vnd.apple.mpegurl');
        assert.strictEqual(seen[0].init.redirect, 'manual');
        const vtt = await client.timeline(OBJECT).storyboard();
        assert.match(vtt, /^WEBVTT/);
        assert.strictEqual(new URL(seen[1].url).pathname, `/v1/timelines/${OBJECT}/storyboard.vtt`);
        assert.strictEqual(seen[1].init.headers.get('accept'), 'text/vtt');
    }

    // Creator markers: PUT creates/updates and DELETE removes, both validated against this object's timeline.
    {
        seen.length = 0;
        const marker = { at_ms: 1500, kind: 'highlight' };
        const client = make((seenReq) => seenReq.init.method === 'PUT'
            ? json({ marker: { id: 'best_bit', at_ms: 1500, kind: 'highlight' }, created: true, revision: 4 }, 201)
            : json({ marker_id: 'best_bit', removed: true, revision: 5 }));
        const created = await client.timeline(OBJECT).markers.set('best_bit', marker);
        assert.deepStrictEqual(created, { marker: { id: 'best_bit', at_ms: 1500, kind: 'highlight' }, created: true, revision: 4 });
        assert.strictEqual(new URL(seen[0].url).pathname, `/v1/timelines/${OBJECT}/markers/best_bit`);
        assert.strictEqual(seen[0].init.method, 'PUT');
        assert.deepStrictEqual(JSON.parse(seen[0].init.body), marker);
        const removed = await client.timeline(OBJECT).markers.remove('best_bit');
        assert.deepStrictEqual(removed, { marker_id: 'best_bit', removed: true, revision: 5 });
        assert.strictEqual(new URL(seen[1].url).pathname, `/v1/timelines/${OBJECT}/markers/best_bit`);
        assert.strictEqual(seen[1].init.method, 'DELETE');
    }

    // Marker writes never retry (they emit timeline events) and select the clip write capability scope.
    {
        const writeSeen = [];
        const writer = createClient({
            baseUrls: { media: 'https://media.example' }, audiences: { media: 'openvibe.media' },
            token: 'owner-token', retries: 2, retryDelayMs: 1,
            fetch: async (url, init) => {
                writeSeen.push({ url: String(url), init });
                return json({ ok: false, error: 'busy' }, 503);
            },
        });
        await assert.rejects(writer.timeline(OBJECT).markers.set('best_bit', { at_ms: 1, kind: 'highlight' }),
            (err) => err instanceof OpenVibeError && err.status === 503);
        assert.strictEqual(writeSeen.length, 1, 'a marker PUT is never retried');
        await assert.rejects(writer.timeline(OBJECT).markers.remove('best_bit'),
            (err) => err instanceof OpenVibeError && err.status === 503);
        assert.strictEqual(writeSeen.length, 2, 'a marker DELETE is never retried');
        assert.strictEqual(writeSeen[0].init.method, 'PUT');
        assert.strictEqual(writeSeen[1].init.method, 'DELETE');
    }
    {
        const tokenCtx = [];
        const scoped = createClient({
            baseUrls: { media: 'https://media.example' }, audiences: { media: 'openvibe.media' },
            retries: 0, getToken: async (ctx) => { tokenCtx.push(ctx); return 'scoped-token'; },
            fetch: async (url) => url.endsWith('/markers/best_bit')
                ? json({ marker: { id: 'best_bit', at_ms: 1, kind: 'highlight' }, created: true, revision: 2 }, 201)
                : json({ ...snapshot, markers: [] }),
        });
        await scoped.timeline(OBJECT).get();
        assert.strictEqual(tokenCtx[0].scope, 'media.timeline.read');
        await scoped.timeline(OBJECT).markers.set('best_bit', { at_ms: 1, kind: 'highlight' });
        assert.strictEqual(tokenCtx[1].scope, 'media.timeline.clip.create', 'marker writes request the clip create scope');
        assert.strictEqual(tokenCtx[1].audience, 'openvibe.media');
    }

    // Public storyboards are anonymous and omit inherited credentials/cookies.
    {
        const authSeen = [];
        const anon = createClient({
            baseUrls: { media: 'https://media.example' }, audiences: { media: 'openvibe.media' },
            token: 'owner-token', retries: 0, headers: { Authorization: 'Bearer inherited', Cookie: 'sid=inherited' }, credentials: 'include',
            fetch: async (url, init) => { authSeen.push({ url: String(url), init }); return text('WEBVTT\n', 'text/vtt'); },
        });
        const vtt = await anon.timeline(OBJECT).storyboard();
        assert.match(vtt, /^WEBVTT/);
        assert.strictEqual(authSeen[0].init.headers.get('authorization'), null, 'storyboards do not send a bearer');
        assert.strictEqual(authSeen[0].init.headers.get('cookie'), null, 'storyboards do not inherit cookies');
        assert.strictEqual(authSeen[0].init.credentials, 'omit');
    }

    // A ready frames preview is validated strictly (sheets/tiles/recent URLs and timing), not by shallow status.
    {
        const preview = {
            status: 'ready', max_distance_ms: 10000,
            sheets: [{ url: `/v1/frames/${OBJECT}/assets/s000.webp`, from_ms: 0, to_ms: 12000, cols: 10, rows: 1, tile_w: 160, tile_h: 90,
                tiles: [{ index: 0, at_ms: 0 }, { index: 1, at_ms: 4800 }] }],
            recent: [{ at_ms: 11900, url: `/v1/frames/${OBJECT}/assets/f27.webp` }],
            frame_url_template: `/v1/frames/${OBJECT}/image?at_ms={at_ms}`,
        };
        const ok = make(() => json({ ...snapshot, frames: preview }));
        assert.deepStrictEqual((await ok.timeline(OBJECT).get()).frames, preview);
        const reject = async (frames) => {
            const c = make(() => json({ ...snapshot, frames }));
            await assert.rejects(c.timeline(OBJECT).get(), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        };
        await reject({ ...preview, sheets: [], recent: [] });
        await reject({ ...preview, sheets: [{ ...preview.sheets[0], url: `/v1/frames/${OTHER}/assets/s000.webp` }] });
        await reject({ ...preview, sheets: [{ ...preview.sheets[0], tiles: [{ index: 0, at_ms: 0 }, { index: 0, at_ms: 4800 }] }] });
        await reject({ ...preview, sheets: [{ ...preview.sheets[0], tiles: [{ index: 10, at_ms: 0 }] }] });
        await reject({ ...preview, sheets: [{ ...preview.sheets[0], tiles: [{ index: 0, at_ms: 12000 }] }] });
        await reject({ ...preview, sheets: [{ ...preview.sheets[0], tiles: [{ index: 0, at_ms: 4800 }, { index: 1, at_ms: 0 }] }] });
        await reject({ ...preview, sheets: [{ ...preview.sheets[0], extra: true }] });
        await reject({ ...preview, recent: [{ at_ms: 11900, url: `/v1/frames/${OTHER}/assets/f27.webp` }] });
        await reject({ ...preview, recent: [{ at_ms: 11900, url: preview.recent[0].url }, { at_ms: 11900, url: preview.recent[0].url }] });
    }

    // Invalid arguments never reach the network.
    {
        seen.length = 0;
        const client = make(() => json(snapshot));
        assert.throws(() => client.timeline('med_bad'), TypeError);
        assert.throws(() => createTimelineClient(client, OTHER.slice(0, 8)), TypeError);
        const api = client.timeline(OBJECT);
        await assert.rejects(api.markers.set('bad id', { at_ms: 1, kind: 'chapter' }), TypeError);
        await assert.rejects(api.markers.set('ok', { at_ms: -1, kind: 'chapter' }), TypeError);
        await assert.rejects(api.markers.set('ok', { at_ms: 1.5, kind: 'chapter' }), TypeError);
        await assert.rejects(api.markers.set('ok', { at_ms: 1, kind: 'scene' }), TypeError);
        await assert.rejects(api.markers.set('ok', { at_ms: 1, kind: 'chapter', extra: 1 }), TypeError);
        await assert.rejects(api.markers.remove('bad id'), TypeError);
        assert.strictEqual(seen.length, 0);
    }

    // Wrong-object echoes, malformed snapshots and malformed marker results are bad responses.
    {
        const rejectWith = async (reply, call) => {
            await assert.rejects(call(make(reply)), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        };
        await rejectWith(json({ ...snapshot, object_id: OTHER }), (c) => c.timeline(OBJECT).get());
        await rejectWith(json({ ...snapshot, extra: true }), (c) => c.timeline(OBJECT).get());
        await rejectWith(json({ ...snapshot, gaps: [{ from_ms: 5, to_ms: 5, reason: 'restart' }] }), (c) => c.timeline(OBJECT).get());
        await rejectWith(json({ ...snapshot, markers: [{ id: 'bad id', at_ms: 0, kind: 'chapter' }] }), (c) => c.timeline(OBJECT).get());
        await rejectWith(json({ ...snapshot, hls: { url: 'http://insecure.example/hls.m3u8' } }), (c) => c.timeline(OBJECT).get());
        await rejectWith(json({ ...snapshot, thumbnails: { vtt_url: 'https://media.example/vtt', interval_seconds: 4 } }), (c) => c.timeline(OBJECT).get());
        await rejectWith(json({ ...snapshot, frames: { status: 'pending', sheets: [] } }), (c) => c.timeline(OBJECT).get());
        await rejectWith(json({ ...snapshot, chapters: { status: 'ready', revision: 0, items: [] } }), (c) => c.timeline(OBJECT).get());
        await rejectWith(json({ marker: { id: 'wrong', at_ms: 1500, kind: 'highlight' }, created: true, revision: 4 }, 201),
            (c) => c.timeline(OBJECT).markers.set('best_bit', { at_ms: 1500, kind: 'highlight' }));
        await rejectWith(json({ marker_id: 'best_bit', removed: 'yes', revision: 5 }),
            (c) => c.timeline(OBJECT).markers.remove('best_bit'));
        await rejectWith(text('#EXTM3U\n', 'text/vtt'), (c) => c.timeline(OBJECT).hls());
        await rejectWith(json(snapshot), (c) => c.timeline(OBJECT).storyboard());
    }

    console.log(`timeline sdk (${label}): snapshot, hls/storyboard, marker set/remove, validation and argument checks pass`);
}

async function typeCheck() {
    const ts = require('typescript');
    const os = require('node:os');
    const path = require('node:path');
    const fs = require('node:fs');
    const ROOT = path.join(__dirname, '..');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-timeline-types-'));
    try {
        const fixture = path.join(dir, 'fixture.ts');
        const imp = path.join(ROOT, 'types', 'timeline').split(path.sep).join('/');
        fs.writeFileSync(fixture, [
            `import { createTimelineClient, TimelineSnapshot } from '${imp}';`,
            `declare const c: Parameters<typeof createTimelineClient>[0];`,
            `const api = createTimelineClient(c, 'med_00000000000000000000000000');`,
            `const p: Promise<TimelineSnapshot> = api.get();`,
            `const h: Promise<string> = api.hls();`,
            `const s: Promise<string> = api.storyboard();`,
            `const m = api.markers.set('best_bit', { at_ms: 10, kind: 'highlight' });`,
            `const r = api.markers.remove('best_bit');`,
            `// @ts-expect-error marker kind is limited to the three wire kinds`,
            `api.markers.set('best_bit', { at_ms: 10, kind: 'scene' });`,
            `api.markers.remove('best_bit');`,
            `void [p, h, s, m, r];`,
        ].join('\n'));
        const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
        const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        assert.deepStrictEqual(diags, [], 'the timeline declarations compile as the runtime behaves');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

(async () => {
    await runSuite({ ...require('../src/core'), timeline: require('../src/timeline') }, 'cjs');
    const browser = await import('../browser/openvibe-sdk.mjs');
    await runSuite(browser, 'browser');
    await typeCheck();
    const esm = await import('../esm/timeline.mjs');
    assert.strictEqual(esm.createTimelineClient, require('../src/timeline').createTimelineClient, 'the ESM timeline entry shares the CJS client');
    console.log('timeline types: declarations compile for snapshot, playback text and markers');
})().catch((err) => { console.error(err); process.exit(1); });
