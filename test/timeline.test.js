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
const stream = fixture.request.stream;
const range = { from: fixture.request.from, to: fixture.request.to };
const clipId = fixture.acceptance.clip.id;
const tpath = `/v1/timelines/${stream}`;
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
            assert.equal(fixture.snapshot.stream, fixture.request.stream);
            assert.equal(fixture.acceptance.stream, fixture.request.stream);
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
            const bound = entry.createClient({ ...options, fetch: noNetwork }).timeline(String(stream));
            assert.equal(bound.stream, stream);
            assert.equal(typeof bound.get, 'function');
            assert.equal(typeof bound.createClip, 'function');
            assert.equal(typeof entry.timeline.createTimelineClient, 'function');
        }
        assert.equal(createTimelineClient(sdk, stream).stream, sdk.timeline(stream).stream);
    }],
    ['each real HTTP read uses the canonical Media path, read scope, and inherited context', async () => {
        const seen = [];
        const hls = '#EXTM3U\n#EXT-X-VERSION:9\n';
        const vtt = 'WEBVTT\n\n';
        const up = await stubServer((req, res) => {
            if (req.url === tpath) return send(res, 200, fixture.snapshot);
            if (req.url === tpath + '/hls.m3u8') return send(res, 200, hls, { 'Content-Type': 'application/vnd.apple.mpegurl' });
            if (req.url === tpath + '/thumbnails.vtt') return send(res, 200, vtt, { 'Content-Type': 'text/vtt; charset=utf-8' });
            if (req.url === location) return send(res, 200, fixture.acceptance);
            return send(res, 404);
        });
        const sdk = createClient({
            ...options, baseUrls: { media: up.url },
            getToken(context) { seen.push(context); return 'test-read-token'; },
        }).withContext({ requestId: 'req_timeline_fixture' }).timeline(stream);
        try {
            assert.deepEqual(await sdk.get(), fixture.snapshot);
            assert.equal(await sdk.hls(), hls);
            assert.equal(await sdk.thumbnails(), vtt);
            assert.deepEqual(await sdk.clipStatus(clipId), fixture.acceptance);
            assert.deepEqual(up.requests.map((r) => [r.method, r.url]), [
                ['GET', tpath], ['GET', tpath + '/hls.m3u8'], ['GET', tpath + '/thumbnails.vtt'], ['GET', location],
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
            }).timeline(stream);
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
    ['wrong status, stream, tenant, out-of-window bounds, and Location fail closed', async () => {
        let reply;
        const sdk = createClient({ ...options, fetch: async (_url, init) => {
            assert.equal(init.redirect, 'manual');
            return reply();
        } }).timeline(stream);
        const bad = (err) => isOpenVibeError(err) && err.code === 'sdk.bad_response';
        reply = () => json({ ...fixture.snapshot, stream: stream + 1 });
        await assert.rejects(sdk.get(), bad);
        reply = () => json({ ...fixture.snapshot, hls: { url: 'http://media.example.invalid/watch.m3u8' } });
        await assert.rejects(sdk.get(), bad);
        reply = () => json(fixture.acceptance);
        await assert.rejects(sdk.createClip(range, { idempotencyKey: key }), bad);
        for (const wrongLocation of [undefined, '/api/v1/clips/' + clipId, '/v1/clips/' + (clipId + 1), root + location]) {
            reply = () => json(fixture.acceptance, 202, wrongLocation ? { Location: wrongLocation } : {});
            await assert.rejects(sdk.createClip(range, { idempotencyKey: key }), bad);
        }
        reply = () => json({ ...fixture.acceptance, clip: { ...fixture.acceptance.clip, app_id: 'another' } });
        await assert.rejects(sdk.clipStatus(clipId), bad);
        reply = () => json({ ...fixture.acceptance, clip: { ...fixture.acceptance.clip, status: 'ready' } });
        await assert.rejects(sdk.clipStatus(clipId), bad);
        reply = () => json({
            ...fixture.acceptance, actual: { ...range, to: '2026-12-17T09:12:21Z' },
            clip: { ...fixture.acceptance.clip, status: 'ready' },
        });
        await assert.rejects(sdk.clipStatus(clipId), bad);
        const ready = { ...fixture.acceptance, actual: range, clip: { ...fixture.acceptance.clip, status: 'ready' } };
        reply = () => json(ready);
        assert.deepEqual(await sdk.clipStatus(clipId), ready);
    }],
    ['a real HTTP redirect is reported without forwarding the clip body or changing routes', async () => {
        const up = await stubServer((req, res) => send(res, 307, undefined, { Location: '/api/v1/clips' }));
        try {
            const sdk = createClient({ ...options, baseUrls: { media: up.url } }).timeline(stream);
            await assert.rejects(sdk.createClip(range, { idempotencyKey: key }), { status: 307 });
            assert.deepEqual(up.requests.map((r) => r.url), ['/v1/clips']);
            assert.equal(up.requests[0].headers['idempotency-key'], key, 'the key is still present with retries=0');
        } finally { await up.close(); }
    }],
    ['bad identifiers, invalid calendar dates, uniform half-open bounds and key rules do not call Media', async () => {
        const sdk = createClient({ ...options, fetch: noNetwork });
        for (const id of [0, -1, 1.2, Infinity, Number.MAX_SAFE_INTEGER + 1, '01', '2/3', '3\n']) {
            assert.throws(() => sdk.timeline(id), TypeError);
        }
        const bound = sdk.timeline(stream);
        for (const from of ['2026-02-30T09:12:00Z', '2026-12-17T09:12:00+00:00', '2026-12-17T09:12:00.0000Z',
            '2026-12-17T09:12:20.000Z', '2026-12-17T09:12:20.001Z']) {
            await assert.rejects(bound.createClip({ from, to: range.to }, { idempotencyKey: key }), TypeError);
        }
        for (const k of [undefined, false, 'short', 'not ascii ∞', 'eightttt\n', 'long'.repeat(51)]) {
            await assert.rejects(bound.createClip(range, { idempotencyKey: k }), TypeError);
        }
        await assert.rejects(bound.clipStatus('../23'), TypeError);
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
        }).timeline(stream);
        await assert.rejects(failing.get(), { status: 404, code: 'timeline.not_found' });
        assert.deepEqual(scopes, [['token', read], ['invalidate', read], ['token', read]]);
        for (const [status, code] of [[409, 'idempotency.conflict'], [422, 'timeline.window_unavailable'], [503, 'timeline.unavailable']]) {
            const sdk = createClient({ ...options, fetch: async () => json({ title: 'Failed', status, code }, status) }).timeline(stream);
            await assert.rejects(sdk.createClip(range, { idempotencyKey: key }), { status, code });
        }
        const aborted = createClient({ ...options, fetch: async (_url, init) => {
            assert.equal(init.signal.aborted, true);
            throw new Error('fetch aborted');
        } }).timeline(stream);
        await assert.rejects(aborted.get({ signal: AbortSignal.abort() }), { code: 'sdk.aborted' });
    }],
]);
