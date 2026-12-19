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
 * validated — object echo, clip object id, window, null-or-window `actual`, and clip fields —
 * and any mismatch is `sdk.bad_response`, never a worse result guessed from a partial answer.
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
        return { axis, body: { object_id: request.object_id, from_ms: request.from_ms, to_ms: request.to_ms } };
    }
    const from = parseUtc(request.from), to = parseUtc(request.to);
    if (from == null || to == null) throw badType('from and to must be canonical UTC timestamps (YYYY-MM-DDTHH:mm:ss[.sss]Z)');
    if (from >= to) throw badType('from must be before to');
    return { axis, body: { object_id: request.object_id, from: request.from, to: request.to } };
}

function windowView(value, axis) {
    if (!record(value)) return false;
    if (axis === 'elapsed') return elapsed(value.from_ms) && elapsed(value.to_ms) && value.from_ms < value.to_ms
        && Object.keys(value).every((k) => k === 'from_ms' || k === 'to_ms');
    return parseUtc(value.from) != null && parseUtc(value.to) != null && Date.parse(value.from) < Date.parse(value.to)
        && Object.keys(value).every((k) => k === 'from' || k === 'to');
}

function readResult(response, what, { expectStatus, clipObjectId = null, expected = null } = {}) {
    const kind = String((response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
    const data = response && response.data;
    if (response.status !== expectStatus || kind !== 'application/json' || !record(data)) invalidResponse(response, what);
    if (!isObjectId(data.object_id) || !isObjectId(data.clip_object_id)) invalidResponse(response, what);
    if (clipObjectId && data.clip_object_id !== clipObjectId) invalidResponse(response, what);
    const axis = expected ? expected.axis : (data.from_ms !== undefined || data.to_ms !== undefined ? 'elapsed' : 'utc');
    const window = axis === 'elapsed' ? { from_ms: data.from_ms, to_ms: data.to_ms } : { from: data.from, to: data.to };
    if (!windowView(window, axis)) invalidResponse(response, what);
    if (expected) {
        if (data.object_id !== expected.body.object_id) invalidResponse(response, what);
        for (const k of Object.keys(expected.body).filter((k) => k !== 'object_id')) {
            if (data[k] !== expected.body[k]) invalidResponse(response, what);
        }
    }
    if (!(data.actual === null || windowView(data.actual, axis))) invalidResponse(response, what);
    const clip = data.clip;
    if (!record(clip) || !Number.isSafeInteger(clip.id) || clip.id <= 0 || typeof clip.app_id !== 'string'
        || !CLIP_STATUS.has(clip.status) || typeof clip.visibility !== 'string' || typeof clip.is_public !== 'boolean'
        || typeof clip.playback_url !== 'string' || !Number.isFinite(clip.start_time) || !Number.isFinite(clip.end_time)
        || !Number.isFinite(clip.duration_seconds)
        || (clip.watch_id !== undefined && typeof clip.watch_id !== 'string')
        || (clip.vod_id !== undefined && !Number.isFinite(clip.vod_id))) invalidResponse(response, what);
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
                headers: { 'Idempotency-Key': key }, signal,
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
