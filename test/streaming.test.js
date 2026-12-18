'use strict';
const assert = require('node:assert/strict');
const contracts = require('openvibe-contracts');
const { createStreamingRegistry } = require('../src/streaming');

const OFFER = 'streaming.offer@1', CAPS = 'streaming.capabilities@1';
assert.ok(contracts.schema(OFFER), 'the released offer schema is installed in CI');
assert.ok(contracts.schema(CAPS), 'the released capabilities schema is installed in CI');
function valid(id, doc) {
    const check = contracts.validate(id, doc);
    assert.ok(check.valid, JSON.stringify(check.errors));
    return doc;
}
const PUBLIC = { audience: 'public' };
const STREAM = { id: 's-9' };
const direct = (props = {}) => ({ url: 'https://stream.example.test/watch', path: 'passthrough', ...props });
const register = (r, tech, props) => r.egress({ tech, latencyClass: 'low', offer: () => direct(), ...props });

const live = createStreamingRegistry({ service: 'live' });
let whipOn = false;
live.ingest({ kind: 'webrtc', codecs: () => ['opus', 'VP8', 'h264', 'h264'], url: 'wss://live.example.test/broadcast' })
    .ingest({ kind: 'whip', codecs: ['opus', 'vp8', 'h264'], url: () => 'https://live.example.test/whip', enabled: () => whipOn })
    .ingest({ kind: 'rtmp', codecs: ['h264', 'aac'], url: 'rtmp://ingest.example.test/live' })
    .ingest({ kind: 'jsmpeg', codecs: ['mpeg1', 'mp2'], url: 'http://127.0.0.1:9710/push' })
    .ingest({ kind: 'rtsp', url: 'rtsps://[2001:db8::1]:7443/path' })
    .ingest({ kind: 'srt', url: 'srt://ingest.example.test:9000' });
register(live, 'webrtc', { latencyClass: 'realtime',
    offer: (s) => s.protocol === 'webrtc' ? direct({ url: 'wss://live.example.test/broadcast', container: 'rtp', dvr: false }) : null });
register(live, 'mse', {
    offer: (s) => s.protocol === 'rtmp' ? direct({ url: `https://live.example.test/play/${s.id}.flv`, path: 'remux', container: 'flv',
        mime: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"', codecs: ['h264', 'aac'] }) : null });
register(live, 'jsmpeg', { offer: (s) => s.protocol === 'jsmpeg' ? direct({
    url: 'wss://live.example.test/jsmpeg', container: 'mpegts', codecs: ['mpeg1', 'mp2'], dvr: false }) : null });

assert.throws(() => createStreamingRegistry({ service: 'Live!' }), /service/);
assert.throws(() => live.ingest({ kind: 'RTMP' }), /kind/);
assert.throws(() => live.ingest({ kind: 'rtmp' }), /already registered/);
assert.throws(() => live.egress({ tech: 'hls', latencyClass: 'slow', offer: () => null }), /latencyClass/);
assert.throws(() => live.egress({ tech: 'hls', latencyClass: 'standard' }), /offer/);
assert.deepEqual(live.kinds(), ['webrtc', 'whip', 'rtmp', 'jsmpeg', 'rtsp', 'srt']);
assert.deepEqual(live.techs(), ['webrtc', 'mse', 'jsmpeg']);

let caps = valid(CAPS, live.capabilities());
assert.deepEqual(caps.ingest[0], { kind: 'webrtc', codecs: ['opus', 'vp8', 'h264'], url: 'wss://live.example.test/broadcast', enabled: true });
assert.equal(caps.ingest[1].enabled, false);
assert.deepEqual(caps.ingest[3], { kind: 'jsmpeg', codecs: ['mpeg1', 'mp2'], enabled: true });
assert.deepEqual(caps.ingest.slice(4).map((a) => a.url), ['rtsps://[2001:db8::1]:7443/path', 'srt://ingest.example.test:9000']);
assert.deepEqual(caps.transcode, { allowed: false, targets: [] });
whipOn = true;
caps = valid(CAPS, live.capabilities());
assert.equal(caps.ingest[1].enabled, true);
assert.deepEqual(caps.transcode, { allowed: false, targets: [] });

// A transcoding path is selectable only when the same registry reports it enabled.
// An adapter or request cannot override server policy; remux/pass-through still work.
function transcodeRegistry(transcode) {
    const r = createStreamingRegistry({ service: 'live', transcode });
    register(r, 'hls', { offer: () => direct({ path: 'transcode', container: 'fmp4', codecs: ['h264'] }) });
    register(r, 'mp4', { offer: () => direct({ container: 'mp4' }) });
    return r;
}
for (const policy of [undefined, { allowed: false, targets: ['h264'] }, { allowed: true, targets: 'invalid' }]) {
    const r = transcodeRegistry(policy);
    assert.deepEqual(valid(CAPS, r.capabilities()).transcode, { allowed: false, targets: [] });
    assert.deepEqual(valid(OFFER, r.offers(STREAM, { ...PUBLIC, transcode: { allowed: true } })).offers.map(a => a.path), ['passthrough']);
}
const optedIn = { allowed: true, targets: ['H264', 'mpeg1'] };
const transcodes = transcodeRegistry(optedIn);
const advertised = valid(CAPS, transcodes.capabilities());
assert.deepEqual(advertised.transcode, { allowed: true, targets: ['h264', 'mpeg1'] });
advertised.transcode.targets.push('vp8');
optedIn.allowed = false;
assert.deepEqual(valid(CAPS, transcodes.capabilities()).transcode, { allowed: true, targets: ['h264', 'mpeg1'] });
assert.deepEqual(valid(OFFER, transcodes.offers(STREAM, PUBLIC)).offers.map(a => a.path), ['transcode', 'passthrough']);

const rtmp = valid(OFFER, live.offers({ id: 9, protocol: 'rtmp' }, PUBLIC));
assert.deepEqual(rtmp, { stream_id: '9', live: true, audience: 'public', offers: [{
    tech: 'mse', url: 'https://live.example.test/play/9.flv', latency_class: 'low', path: 'remux',
    container: 'flv', mime: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"', codecs: ['h264', 'aac'],
    audience: 'public', authorization: 'anonymous', delivery: 'direct',
}] });
assert.equal(valid(OFFER, live.offers({ id: 5, protocol: 'webrtc' }, PUBLIC)).offers[0].dvr, false);
assert.equal(valid(OFFER, live.offers({ id: 5, protocol: 'jsmpeg' }, PUBLIC)).offers[0].container, 'mpegts');
assert.deepEqual(valid(OFFER, live.offers({ id: 1, protocol: 'unsupported' }, PUBLIC)).offers, []);

const endpointChecks = createStreamingRegistry({ service: 'openre' });
const malformed = ['http://stream.example.test/watch', 'https://stream.example.test:0/watch', 'https://stream.example.test/path?',
    'https://stream.example.test/path#', ' https://stream.example.test/path', 'https://stream.example.test/path?setting=preview',
    'https://stream.example.test/path#chapter', 'https://viewer@stream.example.test/path', 'https://stream.example.test/%zz',
    'https://stream.example.test/' + 'a'.repeat(2048)];
for (const [i, url] of malformed.entries()) register(endpointChecks, 'invalid-' + i, { offer: () => direct({ url }) });
register(endpointChecks, 'hls', { offer: () => direct({ url: 'wss://stream.example.test/playlist' }) });
register(endpointChecks, 'whep', { offer: () => direct({ url: 'wss://stream.example.test/whep' }) });
register(endpointChecks, 'mp4', { offer: () => direct({ url: 'wss://stream.example.test/clip.mp4' }) });
register(endpointChecks, 'webrtc', { offer: () => direct({ container: 'flv' }) });
register(endpointChecks, 'mse', { offer: () => direct({ container: 'flv', mime: 'video/webm; codecs="vp8"' }) });
register(endpointChecks, 'jsmpeg', { offer: () => direct({ url: 'wss://stream.example.test/jsmpeg', codecs: ['h264'] }) });
register(endpointChecks, 'wrong-path', { offer: () => direct({ path: 'unknown' }) });
register(endpointChecks, 'dvr', { offer: () => direct({ dvr: false }) });
register(endpointChecks, 'seek-claim', { offer: () => direct({ dvr: true, seek_ranges: [{ from_ms: 0, to_ms: 1000 }] }) });
register(endpointChecks, 'bare-ranges', { offer: () => direct({ seek_ranges: [{ from_ms: 0, to_ms: 1000 }] }) });
register(endpointChecks, 'exchange', { offer: () => direct({ delivery: 'authorized_exchange' }) });
register(endpointChecks, 'good');
const clean = valid(OFFER, endpointChecks.offers(STREAM, PUBLIC));
assert.deepEqual(clean.offers.map((a) => a.tech), ['good']);
assert.ok(!valid(CAPS, endpointChecks.capabilities()).egress.some((a) => a.tech === 'dvr'));
assert.equal(contracts.validate(OFFER, { ...clean, offers: [{ ...clean.offers[0], dvr: true, seek_ranges: [{ from_ms: 0, to_ms: 1000 }] }] }).valid, false,
    'the released schema actually rejects a DVR claim without the observed clock');
const wrongIngest = createStreamingRegistry({ service: 'openre' });
wrongIngest.ingest({ kind: 'whip', url: 'wss://ingest.example.test/whip' })
    .ingest({ kind: 'rtmp', url: 'rtmp://ingest.example.test/publish?setting=preview' })
    .ingest({ kind: 'rtsp', url: 'rtsp://viewer@ingest.example.test/publish' })
    .ingest({ kind: 'new', url: 'wss://ingest.example.test/publish' });
assert.deepEqual(valid(CAPS, wrongIngest.capabilities()).ingest.map((a) => a.url), [undefined, undefined, undefined, 'wss://ingest.example.test/publish']);

const failure = () => { throw new Error('adapter unavailable'); };
const resilient = createStreamingRegistry({ service: 'live' });
resilient.ingest({ kind: 'webrtc', url: failure })
    .ingest({ kind: 'rtmp', codecs: failure })
    .ingest({ kind: 'rtsp', enabled: failure })
    .ingest({ kind: 'srt', codecs: ['h264'] });
register(resilient, 'broken-enable', { enabled: failure });
register(resilient, 'broken-codecs', { codecs: failure, offer: () => direct({ codecs: {} }) });
register(resilient, 'broken-result', { offer: () => ({ get url() { return failure(); } }) });
register(resilient, 'broken-offer', { offer: failure });
register(resilient, 'off', { enabled: false });
register(resilient, 'good');
const resilientCaps = valid(CAPS, resilient.capabilities());
assert.deepEqual(resilientCaps.ingest.map((a) => a.kind), ['srt']);
assert.ok(!resilientCaps.egress.some((a) => ['broken-enable', 'broken-codecs'].includes(a.tech)));
assert.deepEqual(valid(OFFER, resilient.offers(STREAM, PUBLIC)).offers.map((a) => a.tech), ['good']);

const authorized = createStreamingRegistry({ service: 'chat' });
const caller = { audience: 'private', authorization: 'session', live: false, marker: 'one' };
register(authorized, 'read-only', { offer(_stream, c) {
    assert.ok(Object.isFrozen(c));
    assert.equal(c.marker, 'one');
    assert.equal(c.authorization, 'session');
    return direct();
} });
register(authorized, 'conflicting-access', { offer: () => direct({ audience: 'public', authorization: 'anonymous' }) });
assert.throws(() => authorized.offers(STREAM), /supply the current audience/);
for (const audience of ['private', 'unlisted']) assert.throws(() => authorized.offers(STREAM, { audience }), /explicit authorization/);
assert.throws(() => authorized.offers(STREAM, { audience: 'private', authorization: 'anonymous' }), /fit/);
assert.throws(() => authorized.offers(STREAM, { audience: 'public', authorization: null }), /fit/);
assert.throws(() => authorized.offers(STREAM, { audience: 'everyone' }), /supply/);
assert.throws(() => authorized.offers({}, PUBLIC), /stream id/);
assert.throws(() => authorized.offers({ id: '???' }, PUBLIC), /stream id/);
assert.throws(() => authorized.offers({ id: 0 }, PUBLIC), /stream id/);
const scoped = valid(OFFER, authorized.offers(STREAM, caller));
assert.deepEqual(scoped.offers.map((o) => [o.tech, o.audience, o.authorization, o.delivery]), [['read-only', 'private', 'session', 'direct']]);
assert.equal(scoped.live, false);
const directUnlisted = valid(OFFER, resilient.offers(STREAM, { audience: 'unlisted', authorization: 'exact_link' }));
assert.equal(directUnlisted.offers[0].authorization, 'exact_link');

const bounded = createStreamingRegistry({ service: 'live' });
for (let i = 0; i < 40; i++) {
    bounded.ingest({ kind: 'input-' + i });
    register(bounded, 'output-' + i);
}
caps = valid(CAPS, bounded.capabilities());
assert.equal(caps.ingest.length, 32);
assert.equal(caps.egress.length, 32);
const choices = valid(OFFER, bounded.offers(STREAM, PUBLIC)).offers;
assert.deepEqual(choices.map((a) => a.tech), Array.from({ length: 16 }, (_, i) => 'output-' + i));

console.log('streaming: released Contracts validation, truthful bounded direct paths, caller classification, and adapter isolation');
