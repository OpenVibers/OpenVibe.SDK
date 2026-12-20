'use strict';
const assert = require('node:assert/strict');
const contracts = require('openvibe-contracts');
const { createStreamingRegistry, capabilities, validateCapabilities, CAPABILITIES_PATH } = require('../src/streaming');

const CAPS = 'streaming.capabilities@1';
assert.ok(contracts.schema(CAPS), 'the released capabilities schema is installed in CI');

// A registry-produced document validates against the contract AND round-trips
// through the strict wire validator unchanged (bar codec dedupe, already unique).
const registry = createStreamingRegistry({ service: 'live', transcode: { allowed: true, targets: ['h264', 'vp9'] } });
registry.ingest({ kind: 'webrtc', url: 'wss://live.example.test/ws/broadcast', codecs: ['h264', 'opus'], enabled: true });
registry.ingest({ kind: 'whip', url: 'https://whip.example.test/whip', codecs: ['h264'] });
registry.egress({ tech: 'webrtc', latencyClass: 'realtime', codecs: ['h264', 'opus'], offer: () => null });
registry.egress({ tech: 'hls', latencyClass: 'standard', offer: () => null });
const own = registry.capabilities();
assert.ok(contracts.validate(CAPS, own).valid, 'registry document still matches the contract');
assert.deepEqual(validateCapabilities(own), own);
assert.deepEqual(validateCapabilities(JSON.parse(JSON.stringify(own))), own);

// The fetch half: fixed discovery path appended, no credential sent, body validated.
const seen = [];
const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(own)) };
};
(async () => {
    const got = await capabilities('https://live.example.test/', { fetchImpl });
    assert.deepEqual(got, own);
    assert.equal(seen[0].url, 'https://live.example.test' + CAPABILITIES_PATH);
    assert.equal(seen[0].init.method, 'GET');
    assert.deepEqual(Object.keys(seen[0].init.headers), ['accept'], 'public discovery sends no credential');
    assert.equal(seen[0].init.credentials, 'omit', 'credentials explicitly omitted');
    assert.equal(seen[0].init.redirect, 'manual', 'redirects are not followed off the requested origin');

    const bad = (mutate, pattern) => {
        const doc = JSON.parse(JSON.stringify(own));
        mutate(doc);
        assert.throws(() => validateCapabilities(doc), pattern);
    };
    bad((d) => { d.service = 'Live!'; }, /service/);
    bad((d) => { d.extra = 1; }, /unknown property/);
    bad((d) => { delete d.egress; }, /egress/);
    bad((d) => { d.ingest[0].url = 'http://live.example.test/ws'; }, /ingest\[0\] url/, 'webrtc ingest cannot be plain http');
    bad((d) => { d.ingest[1].url = 'wss://whip.example.test/whip'; }, /ingest\[1\] url/, 'whip ingest must be https');
    bad((d) => { d.ingest[0].kind = 'WebRTC'; }, /kind/);
    bad((d) => { d.ingest[0].codecs = ['H264']; }, /codec/, 'contract codec pattern is lower-case only');
    bad((d) => { d.ingest[0].stream_key = 'secret'; }, /unknown property/, 'no credential-shaped fields ride along');
    bad((d) => { d.egress[0].latency_class = 'instant'; }, /latency_class/);
    bad((d) => { d.egress[0].url = 'https://live.example.test/playlist.m3u8'; }, /unknown property/, 'egress entries carry no url in this contract');
    bad((d) => { d.egress[0].enabled = 'yes'; }, /enabled/);
    bad((d) => { d.transcode = { allowed: true, targets: ['h264'], extra: 1 }; }, /transcode/);
    bad((d) => { d.ingest = Array(33).fill(d.ingest[0]); }, /ingest/, 'over the 32-entry cap');

    // Unknown ingest kinds stay open-ended (a new adapter needs no contract
    // change) but their URLs still must be well-formed absolute endpoints.
    const future = validateCapabilities({ service: 'live', ingest: [{ kind: 'novastream', url: 'srt://ingest.example.test:9000' }], egress: [] });
    assert.equal(future.ingest[0].kind, 'novastream');
    assert.throws(() => validateCapabilities({ service: 'live', ingest: [{ kind: 'novastream', url: 'not a url' }], egress: [] }), /url/);

    // Fetch-level failures surface distinctly.
    await assert.rejects(capabilities('https://live.example.test', { fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) }), /HTTP 503/);
    await assert.rejects(capabilities('https://live.example.test', { fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('nope'); } }) }), /not JSON/);
    await assert.rejects(capabilities('https://live.example.test/path', { fetchImpl }), /no path/);
    await assert.rejects(capabilities('https://user:pass@live.example.test', { fetchImpl }), /credentials/);
    await assert.rejects(capabilities('ftp://live.example.test', { fetchImpl }), /origin/);
    // The deadline stays armed through body decoding: a slow json() under a 7 ms timeout rejects instead of completing.
    const slowJson = async (url, init) => ({
        ok: true, status: 200,
        json: () => new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve(JSON.parse(JSON.stringify(own))), 60);
            init.signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
        }),
    });
    await assert.rejects(capabilities('https://live.example.test', { fetchImpl: slowJson, timeoutMs: 7 }), /not JSON|abort/i);
    // A streamed byte cap bounds the body before parsing: an oversized stream (or text) rejects as too large,
    // while a legitimately chunked small document still validates.
    const enc = new TextEncoder();
    const chunked = (text, at) => ({
        ok: true, status: 200,
        body: { getReader: () => {
            const bytes = enc.encode(text);
            let pos = 0;
            return {
                read: async () => pos >= bytes.length ? { done: true, value: undefined } : { done: false, value: bytes.subarray(pos, (pos = Math.min(bytes.length, pos + at))) },
                cancel: async () => {},
            };
        } },
    });
    assert.deepEqual(await capabilities('https://live.example.test', { fetchImpl: async () => chunked(JSON.stringify(own), 17) }), own);
    await assert.rejects(capabilities('https://live.example.test', { fetchImpl: async () => chunked('x'.repeat(300 * 1024), 65536) }), /too large/);
    await assert.rejects(capabilities('https://live.example.test', { fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'x'.repeat(300 * 1024) }) }), /too large/);

    console.log('streaming-capabilities: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
