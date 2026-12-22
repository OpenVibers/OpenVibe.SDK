'use strict';
/**
 * openvibe-sdk/clip: wall-clock and elapsed Media timeline clip requests and status.
 * Bound on the client as `client.clips` (create/status) or directly with createClipClient(client).
 *
 *   create({ object_id, from, to }, { idempotencyKey? })   POST /v1/clips  → 202 accepted clip (processing)
 *   create({ object_id, from_ms, to_ms }, { idempotencyKey? })
 *   status(clipObjectId)                                   GET  /v1/clips/:clipObjectId → final/resumed status
 *
 * The request is validated locally before any network call: one canonical Media object, exactly one
 * window axis (UTC `from`/`to` in YYYY-MM-DDTHH:mm:ss[.sss]Z, or elapsed nonnegative safe-integer
 * `from_ms`/`to_ms`), no extra or mixed fields, and an 8–200 printable non-space Idempotency-Key
 * (generated when the caller does not supply one). The server's accepted/status document is
 * validated — object echo, clip object id, exactly one window axis (UTC bounds compared as instants,
 * since Media answers full milliseconds), `actual` null or inside the window, clip fields, and a
 * status that fits them (only `ready` has `actual` and a playback URL) — and any mismatch is
 * `sdk.bad_response`, never a worse result guessed from a partial answer.
 */
const { OpenVibeError } = require('./core/errors');
const { newIdempotencyKey } = require('./core/ids');

const CREATE = 'media.timeline.clip.create';
const READ = 'media.timeline.read';
const OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const KEY = /^[!-~]{8,200}$/;
const CLIP_STATUS = new Set(['processing', 'ready', 'failed']);

const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isObjectId = (v) => typeof v === 'string' && OBJECT_ID.exec(v)?.[0] === v;
const elapsed = (v) => Number.isSafeInteger(v) && v >= 0;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const AXIS_FIELDS = Object.freeze({ elapsed: ['from_ms', 'to_ms'], utc: ['from', 'to'] });

function badType(message) { return new TypeError(message); }
function invalidResponse(response, what) {
    throw new OpenVibeError({
        code: 'sdk.bad_response', message: `Media returned an invalid ${what}`,
        status: response && response.status, requestId: response && response.requestId, traceId: response && response.traceId,
    });
}

/** Parse a strict UTC window value (canonical milliseconds, no normalized calendar days). */
function parseUtc(value) {
    if (typeof value !== 'string' || !UTC.test(value)) return null;
    const ms = Date.parse(value);
    if (!Number.isSafeInteger(ms)) return null;
    const [seconds, fraction = ''] = value.slice(0, -1).split('.');
    return new Date(ms).toISOString() === `${seconds}.${fraction.padEnd(3, '0')}Z` ? ms : null;
}

function validateRequest(request) {
    if (!record(request)) throw badType('clip.create needs { object_id, from_ms, to_ms } or { object_id, from, to }');
    const keys = Object.keys(request).sort().join(',');
    const axis = keys === 'from,object_id,to' ? 'utc' : keys === 'from_ms,object_id,to_ms' ? 'elapsed' : null;
    if (!axis) throw badType('clip request needs exactly { object_id, from_ms, to_ms } or { object_id, from, to }');
    if (!isObjectId(request.object_id)) throw badType('object_id must be a canonical Media object ID (med_…)');
    if (axis === 'elapsed') {
        if (!elapsed(request.from_ms) || !elapsed(request.to_ms) || request.from_ms >= request.to_ms) {
            throw badType('from_ms and to_ms must be nonnegative safe integers with from_ms before to_ms');
        }
        return { axis, from: request.from_ms, to: request.to_ms,
            body: { object_id: request.object_id, from_ms: request.from_ms, to_ms: request.to_ms } };
    }
    const from = parseUtc(request.from), to = parseUtc(request.to);
    if (from == null || to == null) throw badType('from and to must be canonical UTC timestamps (YYYY-MM-DDTHH:mm:ss[.sss]Z)');
    if (from >= to) throw badType('from must be before to');
    return { axis, from, to, body: { object_id: request.object_id, from: request.from, to: request.to } };
}

/**
 * One window on one axis as instants ({ from, to } in milliseconds), or null. UTC bounds are compared
 * as instants, never as text: Media answers `.000Z` for a `…:00Z` or `….5Z` request.
 */
function windowBounds(value, axis) {
    if (!record(value)) return null;
    const [a, b] = AXIS_FIELDS[axis];
    if (!Object.keys(value).every((k) => k === a || k === b)) return null;
    const from = axis === 'elapsed' ? (elapsed(value.from_ms) ? value.from_ms : null) : parseUtc(value.from);
    const to = axis === 'elapsed' ? (elapsed(value.to_ms) ? value.to_ms : null) : parseUtc(value.to);
    return from != null && to != null && from < to ? { from, to } : null;
}

/** Media's ready playback URL: https (http only on loopback), no credentials. */
function playbackUrl(value) {
    if (typeof value !== 'string') return false;
    let url;
    try { url = new URL(value); } catch { return false; }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || (loopback && url.protocol === 'http:')) && !url.username && !url.password;
}

function readResult(response, what, { expectStatus, clipObjectId = null, expected = null } = {}) {
    const kind = String((response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
    const data = response && response.data;
    if (response.status !== expectStatus || kind !== 'application/json' || !record(data)) invalidResponse(response, what);
    if (!isObjectId(data.object_id) || !isObjectId(data.clip_object_id)) invalidResponse(response, what);
    if (clipObjectId && data.clip_object_id !== clipObjectId) invalidResponse(response, what);
    // Exactly one window axis: a reply carrying fields of both is refused, not read as either.
    const onAxis = (axis) => AXIS_FIELDS[axis].some((k) => has(data, k));
    if (onAxis('utc') === onAxis('elapsed')) invalidResponse(response, what);
    const axis = onAxis('elapsed') ? 'elapsed' : 'utc';
    if (expected && axis !== expected.axis) invalidResponse(response, what);
    const window = windowBounds(Object.fromEntries(AXIS_FIELDS[axis].map((k) => [k, data[k]])), axis);
    if (!window) invalidResponse(response, what);
    if (expected) {
        if (data.object_id !== expected.body.object_id) invalidResponse(response, what);
        if (window.from !== expected.from || window.to !== expected.to) invalidResponse(response, what);
    }
    let actual = null;
    if (data.actual !== null) {
        actual = windowBounds(data.actual, axis);
        if (!actual || actual.from < window.from || actual.to > window.to) invalidResponse(response, what);
    }
    const clip = data.clip;
    if (!record(clip) || !Number.isSafeInteger(clip.id) || clip.id <= 0 || typeof clip.app_id !== 'string'
        || !CLIP_STATUS.has(clip.status) || typeof clip.visibility !== 'string' || typeof clip.is_public !== 'boolean'
        || typeof clip.playback_url !== 'string' || !Number.isFinite(clip.start_time) || !Number.isFinite(clip.end_time)
        || !Number.isFinite(clip.duration_seconds)
        || (clip.watch_id !== undefined && typeof clip.watch_id !== 'string')
        || (clip.vod_id !== undefined && !Number.isFinite(clip.vod_id))) invalidResponse(response, what);
    // Only a ready clip has verified actual bounds and a playback URL; processing and failed have neither.
    const consistent = clip.status === 'ready'
        ? actual !== null && playbackUrl(clip.playback_url)
        : actual === null && clip.playback_url === '';
    if (!consistent) invalidResponse(response, what);
    return data;
}

function createClipClient(client) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createClipClient requires an OpenVibe client');
    const call = (opts) => client.request({
        service: 'media', audience: 'openvibe.media', redirect: 'manual', ...opts,
    });
    return Object.freeze({
        /** Request one clip in one verified elapsed or UTC window of an owner's Media object. */
        async create(request, { idempotencyKey, signal } = {}) {
            const validated = validateRequest(request);
            const key = idempotencyKey === undefined ? newIdempotencyKey() : idempotencyKey;
            if (typeof key !== 'string' || !KEY.test(key)) throw badType('idempotencyKey must be 8–200 printable non-space ASCII characters');
            const response = await call({
                method: 'POST', path: '/v1/clips', json: validated.body, scope: CREATE,
                idempotencyKey: key, signal,
            });
            return readResult(response, 'clip acceptance', { expectStatus: 202, expected: validated });
        },
        /** The clip's current status, accepted window and verified actual bounds. */
        async status(clipObjectId, { signal } = {}) {
            if (!isObjectId(clipObjectId)) throw badType('clipObjectId must be a canonical Media object ID (med_…)');
            const response = await call({ method: 'GET', path: `/v1/clips/${clipObjectId}`, scope: READ, signal });
            return readResult(response, 'clip status', { expectStatus: 200, clipObjectId });
        },
    });
}

module.exports = { createClipClient };
