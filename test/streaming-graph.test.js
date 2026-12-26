'use strict';
/**
 * openvibe-sdk/streaming/graph (plan-streaming-core-1218 design 4): the shared codec graph picks the cheapest path
 * for each output of a part — passthrough, remux, or transcode when the server's policy allows that target — and
 * returns shared transcode nodes, GPU hints and the reason a path is not permitted.
 */
const assert = require('node:assert/strict');
const { plan } = require('../src/streaming/graph');

const rtc = { container: 'rtp', tracks: [{ type: 'video', codec: 'h264' }, { type: 'audio', codec: 'opus' }] };
const hls = { container: 'fmp4', tracks: [{ type: 'video', codec: 'h264' }, { type: 'audio', codec: 'aac' }] };

// Same codecs and container: passthrough, no nodes, no policy needed.
let p = plan(rtc, [{ id: 'same', container: 'rtp', codecs: ['h264', 'opus'] }]);
assert.deepStrictEqual(p, {
    outputs: [{ id: 'same', path: 'passthrough', container: 'rtp', tracks: [
        { type: 'video', from: 'h264', to: 'h264', path: 'passthrough' },
        { type: 'audio', from: 'opus', to: 'opus', path: 'passthrough' },
    ] }],
    nodes: [],
});
assert.deepStrictEqual(plan(rtc, []), { outputs: [], nodes: [] });
assert.deepStrictEqual(plan(rtc, [{ container: 'mp4' }]).outputs[0], {
    id: null, path: 'remux', container: 'mp4', tracks: [
        { type: 'video', from: 'h264', to: 'h264', path: 'passthrough' },
        { type: 'audio', from: 'opus', to: 'opus', path: 'passthrough' },
    ],
}, 'no codec list takes the part codecs; a new container is a remux');

// WebRTC H.264/Opus → LL-HLS: codecs fit, only the container changes, so no transcode is needed.
p = plan(rtc, [{ id: 'llhls', container: 'fmp4', codecs: ['h264', 'opus'] }]);
assert.equal(p.outputs[0].path, 'remux');
assert.deepStrictEqual(p.nodes, [], 'matching codecs never create a transcode node');
assert.equal(p.outputs[0].container, 'fmp4');

// A codec list that includes a matching codec keeps it even when another codec comes first.
p = plan(rtc, [{ codecs: ['vp8', 'h264', 'aac', 'opus'] }]);
assert.equal(p.outputs[0].path, 'passthrough');

// Transcode is denied by default and with any invalid policy; nothing is silently transcoded.
for (const transcode of [undefined, null, { allowed: false, targets: ['mpeg1', 'mp2'] }, { allowed: true, targets: 'mpeg1' }, { allowed: true, targets: ['bad codec!'] }]) {
    p = plan(rtc, [{ id: 'jsmpeg', container: 'mpegts', codecs: ['mpeg1', 'mp2'] }], { transcode });
    assert.deepStrictEqual(p.outputs[0], { id: 'jsmpeg', path: null, reason: 'transcode_disabled', container: null, tracks: [] }, JSON.stringify(transcode));
    assert.deepStrictEqual(p.nodes, [], 'a denied transcode creates no node');
}

// Policy allows the targets: JSMPEG out of a WebRTC part is the two transcodes it needs, shared across outputs.
p = plan(rtc, [
    { id: 'js1', container: 'mpegts', codecs: ['mpeg1', 'mp2'] },
    { id: 'js2', container: 'mpegts', codecs: ['mpeg1', 'mp2'] },
    { id: 'copy', container: 'rtp' },
], { transcode: { allowed: true, targets: ['mpeg1', 'mp2'] } });
assert.deepStrictEqual(p.outputs.map((o) => [o.id, o.path, o.container]), [['js1', 'transcode', 'mpegts'], ['js2', 'transcode', 'mpegts'], ['copy', 'passthrough', 'rtp']]);
assert.deepStrictEqual(p.outputs[0].tracks, [
    { type: 'video', from: 'h264', to: 'mpeg1', path: 'transcode' },
    { type: 'audio', from: 'opus', to: 'mp2', path: 'transcode' },
]);
assert.deepStrictEqual(p.nodes, [
    { kind: 'transcode', type: 'video', from: 'h264', to: 'mpeg1', hardware: [], outputs: [0, 1] },
    { kind: 'transcode', type: 'audio', from: 'opus', to: 'mp2', hardware: [], outputs: [0, 1] },
], 'one node per target codec feeds every output that needs it; the copied output creates none');

// A target not in the policy is refused with its own reason, while an already-matching output still plans.
p = plan(rtc, [
    { id: 'ok', container: 'rtp' },
    { id: 'av1', container: 'fmp4', codecs: ['av1', 'opus'] },
    { id: 'aac', container: 'fmp4', codecs: ['h264', 'aac'] },
], { transcode: { allowed: true, targets: ['mpeg1'] } });
assert.equal(p.outputs[0].path, 'passthrough');
assert.deepStrictEqual(p.outputs[1], { id: 'av1', path: null, reason: 'target_not_allowed', container: null, tracks: [] });
assert.deepStrictEqual(p.outputs[2], { id: 'aac', path: null, reason: 'target_not_allowed', container: null, tracks: [] },
    'h264 is kept but aac is not an allowed target: the output still cannot be served');

// A GPU target is flagged for placement, never assumed available.
p = plan({ tracks: [{ type: 'video', codec: 'vp9' }, { type: 'audio', codec: 'opus' }] },
    [{ container: 'fmp4', codecs: ['av1', 'opus'] }], { transcode: { allowed: true, targets: ['av1'] } });
assert.equal(p.outputs[0].path, 'transcode');
assert.deepStrictEqual(p.nodes, [{ kind: 'transcode', type: 'video', from: 'vp9', to: 'av1', hardware: ['gpu'], outputs: [0] }]);

p = plan({ tracks: [{ type: 'video', codec: 'h264' }] }, [{ codecs: ['h265'] }], { transcode: { allowed: true, targets: ['h265'] } });
assert.deepStrictEqual(p.nodes[0].hardware, ['gpu'], 'H.265 lists the GPU hint too');
p = plan({ tracks: [{ type: 'video', codec: 'h264' }] }, [{ codecs: ['vp8'] }], { transcode: { allowed: true, targets: ['vp8'] } });
assert.deepStrictEqual(p.nodes[0].hardware, []);

// Unknown target codecs cannot be matched to a track's media type; nothing is guessed.
p = plan(rtc, [{ id: 'unknown', codecs: ['newcodec'] }], { transcode: { allowed: true, targets: ['newcodec'] } });
assert.deepStrictEqual(p.outputs[0], { id: 'unknown', path: null, reason: 'no_codec_for_track', container: null, tracks: [] });
// A data track can be copied when its codec is accepted; converting it needs an explicit target of its type.
p = plan({ tracks: [{ type: 'data', codec: 'json' }] }, [{ codecs: ['json'] }, { codecs: ['other'] }], { transcode: { allowed: true, targets: ['other'] } });
assert.strictEqual(p.outputs[0].path, 'passthrough');
assert.equal(p.outputs[1].reason, 'no_codec_for_track');

// Missing part container: an existing codec still only needs repackaging into the requested container.
p = plan({ tracks: [{ type: 'video', codec: 'h264' }] }, [{ container: 'mp4' }]);
assert.equal(p.outputs[0].path, 'remux');

// Inputs are validated and never mutated.
const input = { container: 'MP4', tracks: [{ type: 'Video', codec: 'H264' }] };
const outs = [{ id: 'one', container: 'MP4', codecs: ['H264'] }];
const snapshot = JSON.stringify({ input, outs });
p = plan(input, outs);
assert.equal(p.outputs[0].path, 'passthrough');
assert.deepStrictEqual(p.outputs[0].tracks[0], { type: 'video', from: 'h264', to: 'h264', path: 'passthrough' });
assert.equal(JSON.stringify({ input, outs }), snapshot, 'the plan does not mutate the caller');
for (const bad of [null, {}, { tracks: [] }, { tracks: [{ type: 'title', codec: 'h264' }] }, { tracks: [{ type: 'video', codec: 'bad codec' }] }, { container: 'bad container', tracks: [{ type: 'video', codec: 'h264' }] }]) {
    assert.throws(() => plan(bad, []), TypeError);
}
for (const bad of [null, 'x']) assert.throws(() => plan({ tracks: [{ type: 'video', codec: 'h264' }] }, bad), TypeError);
assert.throws(() => plan({ tracks: [{ type: 'video', codec: 'h264' }] }, [{ codecs: 'h264' }]), TypeError);
assert.throws(() => plan({ tracks: [{ type: 'video', codec: 'h264' }] }, [{ codecs: [1] }]), TypeError);
assert.throws(() => plan({ tracks: [{ type: 'video', codec: 'h264' }] }, [{ container: 'a b' }]), TypeError);
assert.throws(() => plan({ tracks: [{ type: 'video', codec: 'h264' }] }, [{ id: {} }]), TypeError);
assert.throws(() => plan({ tracks: Array.from({ length: 17 }, () => ({ type: 'video', codec: 'h264' })) }, []), TypeError);
assert.throws(() => plan({ tracks: [{ type: 'video', codec: 'h264' }] }, Array.from({ length: 65 }, (_, i) => ({ id: `o${i}` }))), /at most 64 outputs/, 'a huge outputs list is refused');
assert.equal(plan({ tracks: [{ type: 'video', codec: 'h264' }] }, Array.from({ length: 64 }, (_, i) => ({ id: `o${i}` }))).outputs.length, 64, '64 outputs stay allowed');

// Two separate source audio tracks keep their identity and never collapse into one AAC encoder; a split input
// feeding a single muxed output is a remux, not a raw passthrough.
const dualAudio = { container: 'rtp', tracks: [
    { type: 'audio', codec: 'opus', track_id: 'opus-left', input: 0 },
    { type: 'audio', codec: 'opus', track_id: 'opus-right', input: 2 },
    { type: 'video', codec: 'h264', track_id: 'cam', input: 1 },
] };
p = plan(dualAudio, [{ container: 'mp4', codecs: ['h264', 'aac'] }], { transcode: { allowed: true, targets: ['aac'] } });
assert.equal(p.outputs[0].path, 'transcode');
assert.deepStrictEqual(p.outputs[0].tracks, [
    { type: 'audio', track_id: 'opus-left', input: 0, from: 'opus', to: 'aac', path: 'transcode' },
    { type: 'audio', track_id: 'opus-right', input: 2, from: 'opus', to: 'aac', path: 'transcode' },
    { type: 'video', track_id: 'cam', input: 1, from: 'h264', to: 'h264', path: 'passthrough' },
]);
assert.equal(p.nodes.length, 2, 'two source audio tracks need two encoders');
assert.deepStrictEqual(p.nodes.map((n) => [n.type, n.track_id, n.input, n.from, n.to, n.outputs]), [
    ['audio', 'opus-left', 0, 'opus', 'aac', [0]],
    ['audio', 'opus-right', 2, 'opus', 'aac', [0]],
]);
p = plan({ tracks: [{ type: 'audio', codec: 'opus', track_id: 'a1' }] },
    [{ container: 'mp4', codecs: ['aac'] }, { container: 'fmp4', codecs: ['aac'] }],
    { transcode: { allowed: true, targets: ['aac'] } });
assert.deepStrictEqual(p.nodes, [{ kind: 'transcode', type: 'audio', track_id: 'a1', from: 'opus', to: 'aac', hardware: [], outputs: [0, 1] }],
    'the same source track shares its encoder across outputs');
const splitPart = { container: 'mpegts', tracks: [
    { type: 'video', codec: 'h264', track_id: 'v', input: 0 },
    { type: 'audio', codec: 'opus', track_id: 'a', input: 1 },
] };
p = plan(splitPart, [{ id: 'mux', container: 'mpegts', codecs: ['h264', 'opus'] }]);
assert.strictEqual(p.outputs[0].path, 'remux', 'split inputs must be muxed into one output stream');
assert.strictEqual(p.outputs[0].container, 'mpegts');
assert.deepStrictEqual(p.outputs[0].tracks, [
    { type: 'video', track_id: 'v', input: 0, from: 'h264', to: 'h264', path: 'passthrough' },
    { type: 'audio', track_id: 'a', input: 1, from: 'opus', to: 'opus', path: 'passthrough' },
]);
assert.deepStrictEqual(p.nodes, []);
p = plan({ container: 'rtp', tracks: [
    { type: 'video', codec: 'h264', track_id: 'v', input: 0 },
    { type: 'audio', codec: 'opus', track_id: 'a', input: 0 },
] }, [{ container: 'rtp', codecs: ['h264', 'opus'] }]);
assert.strictEqual(p.outputs[0].path, 'passthrough', 'one shared input stays a passthrough');

// Every accepted codec the policy allows is tried, whatever the output codec order.
for (const order of [['av1', 'mp2', 'h265', 'aac'], ['h265', 'aac', 'av1', 'mp2']]) {
    p = plan(rtc, [{ id: 'pick', container: 'fmp4', codecs: order }], { transcode: { allowed: true, targets: ['h265', 'aac'] } });
    assert.strictEqual(p.outputs[0].path, 'transcode', JSON.stringify(order));
    assert.deepStrictEqual(p.outputs[0].tracks.map((t) => [t.type, t.to]), [['video', 'h265'], ['audio', 'aac']]);
    assert.deepStrictEqual(p.nodes.map((n) => [n.type, n.from, n.to]), [['video', 'h264', 'h265'], ['audio', 'opus', 'aac']]);
    assert.deepStrictEqual(p.nodes[0].hardware, ['gpu']);
}
p = plan(rtc, [{ codecs: ['av1', 'mp2'] }], { transcode: { allowed: true, targets: ['h265', 'aac'] } });
assert.strictEqual(p.outputs[0].reason, 'target_not_allowed', 'no accepted listed codec is permitted');

console.log('streaming-graph: cheapest path per output (passthrough/remux/transcode), policy-gated targets, shared nodes, GPU hints and reasons');
