'use strict';

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const WRITE = 'media.timeline.clip.create';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const PRINTABLE = /^[!-~]+$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const STATUSES = new Set(['ready', 'failed', 'processing']);
const MAX = Number.MAX_SAFE_INTEGER;

const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isObjectId = (value) => typeof value === 'string' && MEDIA_ID.exec(value)?.[0] === value;
const isOffset = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX;
const codePoints = (value) => Array.from(value).length;

function objectId(value) {
    if (!isObjectId(value)) throw new TypeError('clips requires a canonical Media object ID');
    return value;
}
function exact(value, required, optional = []) {
    if (!record(value)) return false;
    const allowed = new Set([...required, ...optional]);
    return required.every((key) => Object.hasOwn(value, key))
        && Object.keys(value).every((key) => allowed.has(key));
}
function invalid(response, what) {
    throw new OpenVibeError({
        code: 'sdk.bad_response',
        message: `Media returned an invalid ${what}`,
        status: response && response.status,
        requestId: response && response.requestId,
        traceId: response && response.traceId,
    });
}
/** Millisecond epoch for a canonical UTC instant, or null (mirrors Media's parseUtc round-trip). */
function parseUtc(text) {
    if (typeof text !== 'string' || !ISO.test(text)) return null;
    const ms = Date.parse(text);
    if (!Number.isSafeInteger(ms)) return null;
    const [seconds, fraction = ''] = text.slice(0, -1).split('.');
    return new Date(ms).toISOString() === `${seconds}.${fraction.padEnd(3, '0')}Z` ? ms : null;
}
function idempotencyKeyOf(value) {
    if (typeof value !== 'string' || codePoints(value) < 8 || codePoints(value) > 200 || !PRINTABLE.test(value)) {
        throw new TypeError('clips.create needs an idempotencyKey of 8 to 200 printable non-space ASCII characters');
    }
    return value;
}
/** One clip window: { object_id, from, to } in UTC, or { object_id, from_ms, to_ms } elapsed. */
function windowOf(request) {
    if (!record(request)) throw new TypeError('clip request needs { object_id, from, to } or { object_id, from_ms, to_ms }');
    const object = objectId(request.object_id);
    const keys = Object.keys(request).sort().join(',');
    if (keys === 'from,object_id,to') {
        const from = parseUtc(request.from);
        const to = parseUtc(request.to);
        if (from === null || to === null || from >= to) throw new TypeError('clip from must be before to (UTC instants)');
        return { axis: 'utc', object, from, to, body: { object_id: object, from: request.from, to: request.to } };
    }
    if (keys === 'from_ms,object_id,to_ms') {
        if (!isOffset(request.from_ms) || !isOffset(request.to_ms) || request.from_ms >= request.to_ms) {
            throw new TypeError('clip from_ms must be before to_ms (elapsed millisecond offsets)');
        }
        return { axis: 'elapsed', object, from: request.from_ms, to: request.to_ms,
            body: { object_id: object, from_ms: request.from_ms, to_ms: request.to_ms } };
    }
    throw new TypeError('clip request needs { object_id, from, to } or { object_id, from_ms, to_ms }');
}
/** The response window on one axis: keys, types and order, in epoch milliseconds. */
function validWindow(data, axis) {
    if (axis === 'utc') {
        if (!exact(data, ['from', 'to'])) return null;
        const from = parseUtc(data.from);
        const to = parseUtc(data.to);
        return from === null || to === null || from >= to ? null : { from, to };
    }
    if (!exact(data, ['from_ms', 'to_ms']) || !isOffset(data.from_ms) || !isOffset(data.to_ms) || data.from_ms >= data.to_ms) return null;
    return { from: data.from_ms, to: data.to_ms };
}
function validClip(clip) {
    if (!exact(clip, ['id', 'app_id', 'title', 'status', 'visibility', 'is_public', 'playback_url',
        'start_time', 'end_time', 'duration_seconds', 'created_at'], ['watch_id', 'vod_id'])) return false;
    if (!Number.isSafeInteger(clip.id) || clip.id < 1) return false;
    if (typeof clip.app_id !== 'string' || !PRINTABLE.test(clip.app_id) || codePoints(clip.app_id) > 256) return false;
    if (typeof clip.title !== 'string' || codePoints(clip.title) < 1 || codePoints(clip.title) > 1024) return false;
    if (!STATUSES.has(clip.status) || clip.visibility !== 'private' || clip.is_public !== false) return false;
    if (typeof clip.playback_url !== 'string') return false;
    if (clip.status === 'ready' ? !clip.playback_url.endsWith(`/c/${clip.id}`) : clip.playback_url !== '') return false;
    if (!Number.isFinite(clip.start_time) || clip.start_time < 0 || !Number.isFinite(clip.end_time) || clip.end_time < clip.start_time) return false;
    if (!Number.isFinite(clip.duration_seconds) || clip.duration_seconds < 0) return false;
    if (!(typeof clip.created_at === 'string' && clip.created_at) && !(Number.isFinite(clip.created_at) && clip.created_at >= 0)) return false;
    if (Object.hasOwn(clip, 'watch_id')
        && !(typeof clip.watch_id === 'string' && clip.watch_id ? true : Number.isSafeInteger(clip.watch_id) && clip.watch_id >= 0)) return false;
    if (Object.hasOwn(clip, 'vod_id') && !(Number.isSafeInteger(clip.vod_id) && clip.vod_id >= 0)) return false;
    return true;
}
function readResult(response, expected) {
    // The contract is exact (review #390 (2)): create answers 202 with a processing job (a replayed
    // Idempotency-Key returns the same stored acceptance); reads answer 200.
    if (!response || response.status !== (expected && expected.op === 'create' ? 202 : 200)) invalid(response, 'clip result');
    const kind = String((response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
    if (kind !== 'application/json' || !record(response.data)) invalid(response, 'clip result');
    const data = response.data;
    const axis = Object.hasOwn(data, 'from') || Object.hasOwn(data, 'to') ? 'utc'
        : Object.hasOwn(data, 'from_ms') || Object.hasOwn(data, 'to_ms') ? 'elapsed' : null;
    if (axis === null || (expected && expected.axis && expected.axis !== axis)
        || !exact(data, expected ? ['object_id', 'clip_object_id', 'actual', 'clip', ...(axis === 'utc' ? ['from', 'to'] : ['from_ms', 'to_ms'])]
            : ['object_id', 'clip_object_id', 'actual', 'clip'], [])) invalid(response, 'clip result');
    if (!isObjectId(data.object_id) || !isObjectId(data.clip_object_id) || (expected && data.clip_object_id === data.object_id)) invalid(response, 'clip result');
    if (expected && ((expected.object && data.object_id !== expected.object) || (expected.clipObjectId && data.clip_object_id !== expected.clipObjectId))) invalid(response, 'clip result');
    const win = validWindow(axis === 'utc' ? { from: data.from, to: data.to } : { from_ms: data.from_ms, to_ms: data.to_ms }, axis);
    if (!win) invalid(response, 'clip result');
    if (expected && expected.axis && (win.from !== expected.from || win.to !== expected.to)) invalid(response, 'clip result');
    if (data.actual !== null) {
        const actual = validWindow(data.actual, axis);
        if (!actual || actual.from < win.from || actual.to > win.to) invalid(response, 'clip result');
    }
    if (!validClip(data.clip)) invalid(response, 'clip result');
    if (expected && expected.op === 'create' && (data.clip.status !== 'processing' || data.actual !== null)) invalid(response, 'clip result');
    if (expected && expected.op === 'get' && (data.clip.status === 'ready' ? data.actual === null : data.actual !== null)) invalid(response, 'clip result');
    return data;
}

/**
 * Timeline clip jobs on Media: create a clip from one verified UTC or elapsed window of a canonical object
 * (202 while the job runs), then read the same result back by clip object ID until the clip is ready.
 */
function createClipsClient(client) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createClipsClient requires an OpenVibe client');
    // Credentials omitted (review #762 (3)): Media's clip CORS is a credential-less wildcard, so an
    // inherited 'same-origin'/'include' from the app config fails its preflight in browsers.
    const call = (opts) => client.request({
        service: 'media', audience: 'openvibe.media', credentials: 'omit', redirect: 'manual', ...opts,
    });
    return Object.freeze({
        /**
         * Queue one clip job. The caller's idempotencyKey is required: Media refuses the create without it and
         * replays the stored acceptance for the same key and window, so a retry never starts a second job.
         */
        async create(request, { idempotencyKey, signal } = {}) {
            const win = windowOf(request);
            const key = idempotencyKeyOf(idempotencyKey);
            const response = await call({
                method: 'POST', path: '/v1/clips', json: win.body,
                scope: WRITE, idempotencyKey: key, signal,
            });
            return readResult(response, { op: 'create', axis: win.axis, object: win.object, from: win.from, to: win.to });
        },
        /** Read one clip job result (processing, ready with its playback URL, or failed) by clip object ID. */
        async get(clipObjectId, { signal } = {}) {
            const id = objectId(clipObjectId);
            const response = await call({ path: `/v1/clips/${encodeURIComponent(id)}`, scope: READ, signal });
            return readResult(response, { op: 'get', clipObjectId: id });
        },
    });
}

module.exports = { createClipsClient };
