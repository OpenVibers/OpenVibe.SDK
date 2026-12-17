'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createClient, isOpenVibeError } = require('openvibe-sdk');
const { createTimelineClient } = require('openvibe-sdk/timeline');
const { stubServer, send, problem, run } = require('./helpers');
const fixture = {
    snapshot: require('../testdata/timeline/snapshot.json'),
    request: require('../testdata/timeline/request.json'),
    acceptance: require('../testdata/timeline/acceptance.json'),
};
const objectId = fixture.request.object_id;
const range = { from: fixture.request.from, to: fixture.request.to };
const clipId = fixture.acceptance.clip_object_id;
const tpath = `/v1/timelines/${objectId}`;
const location = `/v1/clips/${clipId}`;
const key = 'timeline-user-intent-01';
const root = 'https://media.example.invalid';
const read = 'media.timeline.read';
const write = 'media.timeline.clip.create';
const options = { baseUrls: { media: root }, autoDiscover: false, retries: 0 };
const noNetwork = () => { throw new Error('Unexpected fetch'); };
const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers });

run([
    ['fixtures can be checked against the exact reviewed Contracts tree, without a pinned unreleased package', async () => {
        const source = process.env.OV_TIMELINE_CONTRACT_FIXTURES;
        if (!source) {
            assert.equal(fixture.snapshot.object_id, fixture.request.object_id);
            assert.equal(fixture.acceptance.object_id, fixture.request.object_id);
            return;
        }
        const names = {
            snapshot: 'media.timeline', request: 'media.timeline-clip-request', acceptance: 'media.timeline-clip-result',
        };
        for (const [name, contract] of Object.entries(names)) {
            const copy = path.join(__dirname, '..', 'testdata', 'timeline', name + '.json');
            const original = path.join(source, contract, 'valid', 'example.json');
            assert.deepEqual(fs.readFileSync(copy), fs.readFileSync(original));
        }
    }],
    ['the browser, standalone bundle, CJS and ESM bind the same passed-in request client', async () => {
        const sdk = createClient({ ...options, fetch: noNetwork });
        const browser = require('../browser');
        const bundled = await import('../browser/openvibe-sdk.mjs');
        const esm = await import('openvibe-sdk/timeline');
        const esmRoot = await import('openvibe-sdk');
        assert.equal(esm.createTimelineClient, createTimelineClient);
        assert.equal(esmRoot.createClient, createClient);
        for (const entry of [browser, bundled]) {
            const bound = entry.createClient({ ...options, fetch: noNetwork }).timeline(objectId);
            assert.equal(bound.objectId, objectId);
            assert.equal(typeof bound.get, 'function');
            assert.equal(typeof bound.createClip, 'function');
            assert.equal(typeof entry.timeline.createTimelineClient, 'function');
        }
        assert.equal(createTimelineClient(sdk, objectId).objectId, sdk.timeline(objectId).objectId);
    }],
    ['each real HTTP read uses the canonical Media path, read scope, and inherited context', async () => {
        const seen = [];
        const hls = '#EXTM3U\n#EXT-X-VERSION:9\n';
        const vtt = 'WEBVTT\n\n';
        const up = await stubServer((req, res) => {
            if (req.url === tpath) return send(res, 200, fixture.snapshot);
            if (req.url === tpath + '/hls.m3u8') return send(res, 200, hls, { 'Content-Type': 'application/vnd.apple.mpegurl' });
            if (req.url === tpath + '/thumbs.vtt') return send(res, 200, vtt, { 'Content-Type': 'text/vtt; charset=utf-8' });
            if (req.url === location) return send(res, 200, fixture.acceptance);
            return send(res, 404);
        });
        const sdk = createClient({
            ...options, baseUrls: { media: up.url },
            getToken(context) { seen.push(context); return 'test-read-token'; },
        }).withContext({ requestId: 'req_timeline_fixture' }).timeline(objectId);
        try {
            assert.deepEqual(await sdk.get(), fixture.snapshot);
            assert.equal(await sdk.hls(), hls);
            assert.deepEqual(await sdk.thumbnails(), { state: 'ready', text: vtt });
            assert.deepEqual(await sdk.clipStatus(clipId), fixture.acceptance);
            assert.deepEqual(up.requests.map((r) => [r.method, r.url]), [
                ['GET', tpath], ['GET', tpath + '/hls.m3u8'], ['GET', tpath + '/thumbs.vtt'], ['GET', location],
            ]);
            for (const req of up.requests) {
                assert.equal(req.headers.authorization, 'Bearer test-read-token');
                assert.equal(req.headers['x-openvibe-request-id'], 'req_timeline_fixture');
                assert.match(req.headers.traceparent, /^00-/);
            }
            assert.deepEqual(up.requests.map((r) => r.headers.accept), [
                'application/json', 'application/vnd.apple.mpegurl', 'text/vtt', 'application/json',
            ]);
            assert.deepEqual(seen, Array.from({ length: 4 }, () => ({ service: 'media', audience: 'openvibe.media', scope: read })));
        } finally { await up.close(); }
    }],
    ['real clip acceptance uses only write scope, stable explicit idempotency and the exact UTC body', async () => {
        const seen = [];
        const up = await stubServer((req, res, _body, attempt) => {
            if (attempt === 1) return problem(res, 503, 'timeline.unavailable', 'Try after verification');
            return send(res, 202, fixture.acceptance, { Location: location });
        });
        try {
            const sdk = createClient({
                ...options, baseUrls: { media: up.url }, retries: 1, retryDelayMs: 0,
                getToken(c) { seen.push(c.scope); return 'test-create-token'; },
            }).timeline(objectId);
            const accepted = await sdk.createClip(range, { idempotencyKey: key });
            assert.deepEqual(accepted, { result: fixture.acceptance, location });
            assert.equal(accepted.result.clip.status, 'processing');
            assert.equal(accepted.result.actual, null);
            assert.deepEqual(seen, [write, write]);
            assert.equal(up.requests.length, 2);
            for (const req of up.requests) {
                assert.equal(req.method, 'POST');
                assert.equal(req.url, '/v1/clips');
                assert.equal(req.headers['idempotency-key'], key);
                assert.equal(req.headers.authorization, 'Bearer test-create-token');
                assert.deepEqual(JSON.parse(req.body), fixture.request);
            }
        } finally { await up.close(); }
    }],
    ['an upload without a UTC anchor can use elapsed coverage and request an elapsed clip', async () => {
        const elapsed = { from_ms: 0, to_ms: 2200 };
        const { from: _from, to: _to, ...clip } = fixture.acceptance;
        const acceptance = { ...clip, ...elapsed, clip: { ...clip.clip, app_id: 'media-hub' } };
        const snapshot = {
            object_id: objectId, revision: 1, snapshot_at: fixture.snapshot.snapshot_at, started_at: null,
            live_edge_at: null, live_edge_ms: 4200, ranges: [{ from_ms: 0, to_ms: 4200, sources: ['disk'] }],
            gaps: [], markers: [{ id: 'elapsed', at_ms: 200, kind: 'chapter' }], hls: null, thumbnails: null,
        };
        const fetch = async (url, init) => {
            if (init.method === 'GET') {
                assert.equal(url, root + tpath);
                return json(snapshot);
            }
            assert.equal(url, root + '/v1/clips');
            assert.deepEqual(JSON.parse(init.body), { object_id: objectId, ...elapsed });
            return json(acceptance, 202, { Location: location });
        };
        const sdk = createClient({ ...options, fetch }).timeline(objectId);
        assert.deepEqual(await sdk.get(), snapshot, 'no invented UTC anchor or markers');
        assert.deepEqual(await sdk.createClip(elapsed, { idempotencyKey: key }), { result: acceptance, location });
    }],
    ['pending thumbnail derivation returns Retry-After without polling or interpreting opaque sprite URLs', async () => {
        const vtt = 'WEBVTT\n\n00:00:10.000 --> 00:00:20.000\nhttps://media.example.invalid/opaque/sprite2.webp#xywh=20,10,40,20\n';
        let reply;
        let reads = 0;
        const sdk = createClient({ ...options, fetch: async (url, init) => {
            assert.equal(url, root + tpath + '/thumbs.vtt');
            assert.equal(init.headers.get('accept'), 'text/vtt');
            reads++;
            return reply();
        } }).timeline(objectId);
        reply = () => new Response(null, { status: 202, headers: { 'retry-after': '10', 'cache-control': 'no-store' } });
        assert.deepEqual(await sdk.thumbnails(), { state: 'pending', retryAfter: '10' });
        assert.equal(reads, 1);
        reply = () => new Response(null, { status: 202, headers: { 'cache-control': 'no-store' } });
        await assert.rejects(sdk.thumbnails(), { code: 'sdk.bad_response' });
        reply = () => new Response(null, { status: 202, headers: { 'retry-after': '10', 'cache-control': 'public' } });
        await assert.rejects(sdk.thumbnails(), { code: 'sdk.bad_response' });
        reply = () => new Response(vtt, { status: 200, headers: { 'content-type': 'text/vtt' } });
        assert.deepEqual(await sdk.thumbnails(), { state: 'ready', text: vtt });
    }],
    ['wrong status, source object, clip object, out-of-window bounds, and Location fail closed', async () => {
        let reply;
        const sdk = createClient({ ...options, fetch: async (_url, init) => {
            assert.equal(init.redirect, 'manual');
            return reply();
        } }).timeline(objectId);
        const bad = (err) => isOpenVibeError(err) && err.code === 'sdk.bad_response';
        reply = () => json({ ...fixture.snapshot, object_id: clipId });
        await assert.rejects(sdk.get(), bad);
        reply = () => json({ ...fixture.snapshot, hls: { url: 'http://media.example.invalid/watch.m3u8' } });
        await assert.rejects(sdk.get(), bad);
        reply = () => json(fixture.acceptance);
        await assert.rejects(sdk.createClip(range, { idempotencyKey: key }), bad);
        for (const wrongLocation of [undefined, '/api/v1/clips/' + clipId, '/v1/clips/' + fixture.acceptance.clip.id, root + location]) {
            reply = () => json(fixture.acceptance, 202, wrongLocation ? { Location: wrongLocation } : {});
            await assert.rejects(sdk.createClip(range, { idempotencyKey: key }), bad);
        }
        reply = () => json({ ...fixture.acceptance, clip_object_id: 'med_01K9WC28KB3AXPVD0C9W3E7Y6H' });
        await assert.rejects(sdk.clipStatus(clipId), bad);
        reply = () => json({ ...fixture.acceptance, clip: { ...fixture.acceptance.clip, status: 'ready' } });
        await assert.rejects(sdk.clipStatus(clipId), bad);
        reply = () => json({
            ...fixture.acceptance, actual: { ...range, to: '2026-12-17T09:12:21Z' },
            clip: { ...fixture.acceptance.clip, status: 'ready' },
        });
        await assert.rejects(sdk.clipStatus(clipId), bad);
        reply = () => json({
            ...fixture.acceptance, actual: { from_ms: 0, to_ms: 1 },
            clip: { ...fixture.acceptance.clip, status: 'ready' },
        });
        await assert.rejects(sdk.clipStatus(clipId), bad);
        const ready = { ...fixture.acceptance, actual: range, clip: { ...fixture.acceptance.clip, app_id: 'media-hub', status: 'ready' } };
        reply = () => json(ready);
        assert.deepEqual(await sdk.clipStatus(clipId), ready);
    }],
    ['a real HTTP redirect is reported without forwarding the clip body or changing routes', async () => {
        const up = await stubServer((req, res) => send(res, 307, undefined, { Location: '/api/v1/clips' }));
        try {
            const sdk = createClient({ ...options, baseUrls: { media: up.url } }).timeline(objectId);
            await assert.rejects(sdk.createClip(range, { idempotencyKey: key }), { status: 307 });
            assert.deepEqual(up.requests.map((r) => r.url), ['/v1/clips']);
            assert.equal(up.requests[0].headers['idempotency-key'], key, 'the key is still present with retries=0');
        } finally { await up.close(); }
    }],
    ['bad identifiers, invalid calendar dates, uniform half-open bounds and key rules do not call Media', async () => {
        const sdk = createClient({ ...options, fetch: noNetwork });
        for (const id of [0, 3222, '3222', 'med_', '01', objectId.toUpperCase(), objectId + '/child', objectId + '\n']) {
            assert.throws(() => sdk.timeline(id), TypeError);
        }
        const bound = sdk.timeline(objectId);
        for (const from of ['2026-02-30T09:12:00Z', '2026-12-17T09:12:00+00:00', '2026-12-17T09:12:00.0000Z',
            '2026-12-17T09:12:20.000Z', '2026-12-17T09:12:20.001Z']) {
            await assert.rejects(bound.createClip({ from, to: range.to }, { idempotencyKey: key }), TypeError);
        }
        for (const k of [undefined, false, 'short', 'not ascii ∞', 'eightttt\n', 'long'.repeat(51)]) {
            await assert.rejects(bound.createClip(range, { idempotencyKey: k }), TypeError);
        }
        await assert.rejects(bound.clipStatus(fixture.acceptance.clip.id), TypeError);
        await assert.rejects(bound.clipStatus('../23'), TypeError);
        for (const invalid of [{ ...range, from_ms: 0, to_ms: 5 }, { from_ms: 5 }, { from_ms: -1, to_ms: 2 },
            { from_ms: 0.5, to_ms: 2 }, { from_ms: 0, to_ms: Number.MAX_SAFE_INTEGER + 1 }, { from_ms: 5, to_ms: 5 }]) {
            await assert.rejects(bound.createClip(invalid, { idempotencyKey: key }), TypeError);
        }
    }],
    ['error codes, scope of reauthentication, and cold cancellation do not become a different request', async () => {
        const scopes = [];
        let calls = 0;
        const failing = createClient({
            ...options,
            tokenProvider: {
                getToken(c) { scopes.push(['token', c.scope]); return 'test-token'; },
                invalidate(c) { scopes.push(['invalidate', c.scope]); },
            },
            fetch: async (_url, init) => {
                calls++;
                assert.equal(init.headers.get('authorization'), 'Bearer test-token');
                if (calls === 1) return json({ title: 'Expired', status: 401, code: 'auth.expired' }, 401);
                return json({ title: 'Not found', status: 404, code: 'timeline.not_found' }, 404);
            },
        }).timeline(objectId);
        await assert.rejects(failing.get(), { status: 404, code: 'timeline.not_found' });
        assert.deepEqual(scopes, [['token', read], ['invalidate', read], ['token', read]]);
        for (const [status, code] of [[409, 'idempotency.conflict'], [422, 'timeline.window_unavailable'], [503, 'timeline.unavailable']]) {
            const sdk = createClient({ ...options, fetch: async () => json({ title: 'Failed', status, code }, status) }).timeline(objectId);
            await assert.rejects(sdk.createClip(range, { idempotencyKey: key }), { status, code });
        }
        const aborted = createClient({ ...options, fetch: async (_url, init) => {
            assert.equal(init.signal.aborted, true);
            throw new Error('fetch aborted');
        } }).timeline(objectId);
        await assert.rejects(aborted.get({ signal: AbortSignal.abort() }), { code: 'sdk.aborted' });
    }],
]);
