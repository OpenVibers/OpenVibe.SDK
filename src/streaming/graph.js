'use strict';

/**
 * openvibe-sdk/streaming/graph — the shared codec graph (plan-streaming-core-1218, design 4).
 *
 * Given one ingest run's tracks (the streaming.part@1 view: codecs + container) and the outputs it has to feed,
 * choose the cheapest path for each output:
 *   passthrough  the part's codecs fit and the container is the same (no work)
 *   remux        the part's codecs fit and only the container changes
 *   transcode    at least one track needs a different codec, and the server's transcode policy permits that target
 *   null         no permitted path (reason: transcode_disabled | target_not_allowed | no_codec_for_track)
 *
 * An output names what the destination needs: { id?, container?, codecs? }. When codecs is omitted the destination
 * takes the part's own codecs; when present, a part codec in the list is kept, otherwise the first listed codec of
 * that track's media type that the transcode policy permits is the target (every listed accepted codec is tried).
 * A server's `transcode: { allowed, targets }` policy is captured once, the same policy shape the streaming registry
 * takes; an invalid policy never enables transcoding.
 *
 * Source track identity (`track_id`) and input layout (`input`) are preserved through the plan. Outputs are the
 * destinations watching or recording right now: a destination that is not passed creates no node. One transcode node
 * is returned per (source track, source codec, target codec), listing every output it feeds, so one encode serves
 * that source track's outputs but two separate source tracks never collapse into one encoder. A split-input part must
 * be muxed for an output's single stream, so matching codecs/container is a remux rather than a raw passthrough. A
 * node targeting AV1 or H.265 lists ['gpu'] in `hardware`; availability is checked by the caller's placement, never
 * assumed here. This module does no I/O and does not mutate its inputs.
 */

const CODEC = /^[a-z0-9][a-z0-9.+-]{0,31}$/;
const CONTAINER = /^[a-z0-9][a-z0-9.+-]{0,23}$/;
const TYPES = new Set(['video', 'audio', 'data']);
const VIDEO = new Set(['h264', 'h265', 'vp8', 'vp9', 'av1', 'mpeg1']);
const AUDIO = new Set(['opus', 'aac', 'mp2', 'mp3', 'pcm']);
const GPU_TARGETS = new Set(['av1', 'h265']);
const MAX_TRACKS = 16;
const MAX_OUTPUTS = 64;

const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
const codecKind = (codec) => VIDEO.has(codec) ? 'video' : AUDIO.has(codec) ? 'audio' : null;

function validCodecs(input, label) {
    if (!Array.isArray(input)) throw new TypeError(`streaming.graph: ${label} must be an array of codecs`);
    const out = [];
    for (const raw of input) {
        if (typeof raw !== 'string') throw new TypeError(`streaming.graph: ${label} codecs must be strings`);
        const codec = norm(raw);
        if (!CODEC.test(codec)) throw new TypeError(`streaming.graph: invalid codec in ${label}: ${raw}`);
        if (!out.includes(codec)) out.push(codec);
    }
    return out;
}
function containerOf(value, label) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string') throw new TypeError(`streaming.graph: ${label} container must be a string`);
    const c = norm(value);
    if (!CONTAINER.test(c)) throw new TypeError(`streaming.graph: invalid container in ${label}: ${value}`);
    return c;
}

const TRACK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function normalizePart(part) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) throw new TypeError('streaming.graph: part must be an object');
    if (!Array.isArray(part.tracks) || !part.tracks.length) throw new TypeError('streaming.graph: part.tracks must be a non-empty array');
    if (part.tracks.length > MAX_TRACKS) throw new TypeError(`streaming.graph: a part has at most ${MAX_TRACKS} tracks`);
    const tracks = part.tracks.map((t, i) => {
        if (!t || typeof t !== 'object' || Array.isArray(t)) throw new TypeError(`streaming.graph: track ${i} must be an object`);
        const type = norm(t.type);
        if (!TYPES.has(type)) throw new TypeError(`streaming.graph: track ${i} type must be video, audio or data`);
        if (typeof t.codec !== 'string') throw new TypeError(`streaming.graph: track ${i} needs a codec`);
        const codec = norm(t.codec);
        if (!CODEC.test(codec)) throw new TypeError(`streaming.graph: track ${i} has an invalid codec: ${t.codec}`);
        let track_id = null;
        if (t.track_id !== undefined) {
            if (typeof t.track_id !== 'string' || !TRACK_ID.test(t.track_id)) throw new TypeError(`streaming.graph: track ${i} has an invalid track_id`);
            track_id = t.track_id;
        }
        let input = null;
        if (t.input !== undefined) {
            if (!Number.isInteger(t.input) || t.input < 0 || t.input > 15) throw new TypeError(`streaming.graph: track ${i} input must be an integer from 0 to 15`);
            input = t.input;
        }
        return { index: i, type, codec, track_id, input };
    });
    return { container: containerOf(part.container, 'part'), tracks };
}

function normalizeOutput(output, i) {
    if (!output || typeof output !== 'object' || Array.isArray(output)) throw new TypeError(`streaming.graph: output ${i} must be an object`);
    if (output.id !== undefined && output.id !== null && typeof output.id !== 'string' && typeof output.id !== 'number') {
        throw new TypeError(`streaming.graph: output ${i} id must be a string or number`);
    }
    return {
        id: output.id === undefined ? null : output.id,
        container: containerOf(output.container, `output ${i}`),
        codecs: output.codecs === undefined ? null : validCodecs(output.codecs, `output ${i}`),
    };
}

function normalizePolicy(transcode) {
    if (transcode === undefined) return { allowed: false, targets: [] };
    if (!transcode || typeof transcode !== 'object' || Array.isArray(transcode)) return { allowed: false, targets: [] };
    if (transcode.allowed !== true) return { allowed: false, targets: [] };
    try { return { allowed: true, targets: validCodecs(transcode.targets === undefined ? [] : transcode.targets, 'transcode.targets') }; }
    catch { return { allowed: false, targets: [] }; }
}

/** Plan the cheapest permitted path for every output of one part. */
function plan(part, outputs, options = {}) {
    const src = normalizePart(part);
    if (!Array.isArray(outputs)) throw new TypeError('streaming.graph: outputs must be an array');
    if (outputs.length > MAX_OUTPUTS) throw new TypeError(`streaming.graph: at most ${MAX_OUTPUTS} outputs`);
    const outs = outputs.map(normalizeOutput);
    const policy = normalizePolicy(options && options.transcode);
    const targetSet = new Set(policy.targets);
    const splitInput = new Set(src.tracks.map((t) => t.input).filter((x) => x != null)).size > 1;
    const nodes = new Map(); // `${source track}:${from}>${to}` → node; never share an encoder across distinct source tracks
    const sourceFields = (track) => ({
        ...(track.track_id != null ? { track_id: track.track_id } : {}),
        ...(track.input != null ? { input: track.input } : {}),
    });
    const addNode = (track, to, outputIndex) => {
        const key = `${track.index}:${track.type}:${track.codec}>${to}`;
        let node = nodes.get(key);
        if (!node) {
            node = { kind: 'transcode', type: track.type, ...sourceFields(track), from: track.codec, to, hardware: GPU_TARGETS.has(to) ? ['gpu'] : [], outputs: [] };
            nodes.set(key, node);
        }
        if (!node.outputs.includes(outputIndex)) node.outputs.push(outputIndex);
    };
    const planned = outs.map((out, index) => {
        const tracks = [];
        const pendingNodes = [];
        let failure = null;
        for (const track of src.tracks) {
            let to = track.codec;
            if (out.codecs && !out.codecs.includes(track.codec)) {
                // Try every codec of this track's media type the policy allows; the first listed permitted target wins.
                const accepted = out.codecs.filter((c) => codecKind(c) === track.type);
                if (!accepted.length) { failure ||= 'no_codec_for_track'; continue; }
                if (!policy.allowed) { failure ||= 'transcode_disabled'; continue; }
                const wanted = accepted.find((c) => targetSet.has(c));
                if (!wanted) { failure ||= 'target_not_allowed'; continue; }
                to = wanted;
                pendingNodes.push({ track, to });
            }
            tracks.push({ type: track.type, ...sourceFields(track), from: track.codec, to, path: to === track.codec ? 'passthrough' : 'transcode' });
        }
        if (failure) return { id: out.id, path: null, reason: failure, container: null, tracks: [] };
        for (const { track, to } of pendingNodes) addNode(track, to, index);
        const outContainer = out.container || src.container;
        const containerChanged = !!(out.container && (!src.container || out.container !== src.container));
        // Split source inputs must be muxed into an output's single stream, so matching codecs/container is not a raw
        // passthrough even when the container name is unchanged.
        const path = pendingNodes.length ? 'transcode' : (containerChanged || splitInput) ? 'remux' : 'passthrough';
        return { id: out.id, path, container: outContainer, tracks };
    });
    return { outputs: planned, nodes: [...nodes.values()] };
}

module.exports = { plan };
