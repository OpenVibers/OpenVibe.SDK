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
