'use strict';
// openvibe-sdk/streaming (0.219.0; plan-streaming-core-1218 step 4): one registry of a streaming server's ingest and
// egress adapters, answering streaming.capabilities@1 and a stream's streaming.offer@1. Checks registration rules,
// describable ingest URLs, offer URL hygiene (no query, fragment or user info; https/wss only), adapters that throw or
// decline, audience/authorization from the caller only, and (when openvibe-contracts is installed) the contracts.
const assert = require('assert');
const { createStreamingRegistry } = require('../src/streaming');

const live = createStreamingRegistry({ service: 'live' });
let whipOn = false;
live.ingest({ kind: 'webrtc', codecs: () => ['opus', 'VP8', 'h264', 'h264'], url: 'wss://openvibe.live/ws/broadcast' })
    .ingest({ kind: 'whip', codecs: ['opus', 'vp8', 'h264'], url: () => 'https://openvibe.live/whip', enabled: () => whipOn })
    .ingest({ kind: 'rtmp', codecs: ['h264', 'aac'], url: 'rtmp://ingest.openvibe.live/live' })
    .ingest({ kind: 'jsmpeg', codecs: ['mpeg1', 'mp2'], url: 'http://127.0.0.1:9710/push' });
live.egress({ tech: 'webrtc', codecs: ['opus', 'vp8', 'h264'], latencyClass: 'realtime',
    offer: (s) => (s.protocol === 'webrtc' ? { url: 'wss://openvibe.live/ws/broadcast', path: 'passthrough', container: 'rtp', dvr: false } : null) });
live.egress({ tech: 'mse', codecs: ['h264', 'aac'], latencyClass: 'low',
    offer: (s) => (s.protocol === 'rtmp' ? { url: `https://openvibe.live/api/streams/rtmp-proxy/${s.id}.flv`, path: 'remux', container: 'flv', mime: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"', codecs: ['h264', 'aac'] } : null) });
live.egress({ tech: 'jsmpeg', codecs: ['mpeg1', 'mp2'], latencyClass: 'low',
    offer: (s) => (s.protocol === 'jsmpeg' ? { url: 'wss://openvibe.live:9711', path: 'transcode', container: 'mpegts', codecs: ['mpeg1', 'mp2'], dvr: false } : null) });

// Registration rules.
assert.throws(() => createStreamingRegistry({ service: 'Live!' }), /service/);
assert.throws(() => live.ingest({ kind: 'RTMP' }), /bad kind/);
assert.throws(() => live.ingest({ kind: 'rtmp' }), /already registered/);
assert.throws(() => live.egress({ tech: 'hls', latencyClass: 'slow', offer: () => null }), /latencyClass/);
assert.throws(() => live.egress({ tech: 'hls', latencyClass: 'standard' }), /offer/);
assert.deepStrictEqual(live.kinds(), ['webrtc', 'whip', 'rtmp', 'jsmpeg']);
assert.deepStrictEqual(live.techs(), ['webrtc', 'mse', 'jsmpeg']);

// Capabilities: codecs lower-cased and once each; enabled follows the switch; an http URL is left out.
let caps = live.capabilities();
assert.deepStrictEqual(caps.ingest[0], { kind: 'webrtc', codecs: ['opus', 'vp8', 'h264'], url: 'wss://openvibe.live/ws/broadcast', enabled: true });
assert.strictEqual(caps.ingest[1].enabled, false, 'WHIP off says so');
whipOn = true;
caps = live.capabilities();
assert.strictEqual(caps.ingest[1].enabled, true, 'and follows the switch at answer time');
assert.deepStrictEqual(caps.ingest[3], { kind: 'jsmpeg', codecs: ['mpeg1', 'mp2'], enabled: true }, 'an http URL is not describable: left out');
assert.deepStrictEqual(caps.egress.map((e) => `${e.tech}:${e.latency_class}`), ['webrtc:realtime', 'mse:low', 'jsmpeg:low']);
assert.deepStrictEqual(caps.transcode, { allowed: false, targets: [] });
assert.deepStrictEqual(live.capabilities({ transcode: { allowed: true, targets: ['H264', 'mpeg1'] } }).transcode, { allowed: true, targets: ['h264', 'mpeg1'] });

// Offers: each adapter that serves the stream adds one; public and anonymous by default.
const rtmp = live.offers({ id: 9, protocol: 'rtmp' });
assert.deepStrictEqual(rtmp, { stream_id: '9', live: true, audience: 'public', offers: [{ tech: 'mse', url: 'https://openvibe.live/api/streams/rtmp-proxy/9.flv', latency_class: 'low', path: 'remux', container: 'flv', mime: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"', codecs: ['h264', 'aac'], audience: 'public', authorization: 'anonymous', delivery: 'direct' }] });
assert.strictEqual(live.offers({ id: 5, protocol: 'webrtc' }).offers[0].dvr, false);
assert.deepStrictEqual(live.offers({ id: 1, protocol: 'carrier-pigeon' }).offers, []);

// Offer URL hygiene and broken adapters.
const odd = createStreamingRegistry({ service: 'openre' });
odd.egress({ tech: 'leaky', latencyClass: 'low', offer: () => ({ url: 'https://x.example/p?token=abc' }) });
odd.egress({ tech: 'userinfo', latencyClass: 'low', offer: () => ({ url: 'https://u:p@x.example/p' }) });
odd.egress({ tech: 'plain', latencyClass: 'low', offer: () => ({ url: 'http://x.example/p' }) });
odd.egress({ tech: 'thrower', latencyClass: 'low', offer: () => { throw new Error('boom'); } });
odd.egress({ tech: 'off', latencyClass: 'low', enabled: false, offer: () => ({ url: 'https://x.example/off' }) });
odd.egress({ tech: 'good', latencyClass: 'standard', offer: () => ({ url: 'https://x.example/live.m3u8', path: 'weird', audience: 'private', authorization: 'session', delivery: 'authorized_exchange' }) });
const o = odd.offers({ id: 'abc' });
assert.deepStrictEqual(o.offers.map((x) => x.tech), ['good'], 'a query, user info, http, a throw and a switched-off adapter all drop out');
assert.deepStrictEqual([o.offers[0].path, o.offers[0].audience, o.offers[0].authorization, o.offers[0].delivery], ['passthrough', 'public', 'anonymous', 'direct'], 'an adapter cannot widen access or choose its delivery');

// Audience and authorization come from the caller, and must fit together.
const unlisted = odd.offers({ id: 'abc' }, { audience: 'unlisted', authorization: 'exact_link' });
assert.deepStrictEqual([unlisted.audience, unlisted.offers[0].audience, unlisted.offers[0].authorization], ['unlisted', 'unlisted', 'exact_link']);
assert.strictEqual(odd.offers({ id: 'abc' }, { audience: 'private' }).offers[0].authorization, 'session', 'a private stream defaults to a session');
assert.throws(() => odd.offers({ id: 'abc' }, { audience: 'private', authorization: 'anonymous' }), /does not fit/);
assert.throws(() => odd.offers({ id: 'abc' }, { audience: 'everyone' }), /does not fit/);

// The contracts, when openvibe-contracts with the streaming contracts is installed (a dev dependency elsewhere).
let contracts = null;
try { contracts = require('openvibe-contracts'); contracts.schema('streaming.offer@1'); } catch { contracts = null; }
if (contracts) {
    for (const d of [live.offers({ id: 9, protocol: 'rtmp' }), live.offers({ id: 5, protocol: 'webrtc' }), live.offers({ id: 3, protocol: 'jsmpeg' })]) {
        const r = contracts.validate('streaming.offer@1', d); assert.ok(r.valid, JSON.stringify(r.errors).slice(0, 300));
    }
    const r = contracts.validate('streaming.capabilities@1', live.capabilities()); assert.ok(r.valid, JSON.stringify(r.errors).slice(0, 300));
}
console.log(`streaming: registry rules, capabilities, offers, URL hygiene, caller-only access${contracts ? ', contracts valid' : ''}`);
