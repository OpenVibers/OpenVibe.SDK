'use strict';

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const PART_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/;
const GAP_REASONS = new Set(['restart', 'network', 'away', 'unknown']);
const END_REASONS = new Set(['creator_end', 'grace_expired', 'split']);
const STATES = new Set(['live', 'interrupted', 'ended']);
const MAX = Number.MAX_SAFE_INTEGER;

const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isObjectId = (value) => typeof value === 'string' && MEDIA_ID.exec(value)?.[0] === value;
const isOffset = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX;
const isRevision = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX;
const isIso = (value) => {
    // A real UTC calendar instant, per Contracts' date-time: the pattern alone admits month 99 or
    // February 31, so the fields are range-checked (leap years included) instead of trusted.
    if (typeof value !== 'string') return false;
    const m = ISO.exec(value);
    if (!m) return false;
    const year = Number(m[1]); const month = Number(m[2]); const day = Number(m[3]);
    if (month < 1 || month > 12 || Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59) return false;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    return day >= 1 && day <= days;
};

function objectId(value) {
    if (!isObjectId(value)) throw new TypeError('broadcasts requires a canonical Media object ID');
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
function readJson(response, what) {
    const kind = String((response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
    if (!response || response.status !== 200 || kind !== 'application/json' || !record(response.data)) invalid(response, what);
    return response.data;
}
function validLifecycle(lifecycle) {
    if (!record(lifecycle)) return false;
    if (lifecycle.state === 'live') return exact(lifecycle, ['state']);
    if (lifecycle.state === 'interrupted') {
        return exact(lifecycle, ['state', 'interrupted_at', 'rejoin_until_at', 'reason'])
            && isIso(lifecycle.interrupted_at) && isIso(lifecycle.rejoin_until_at) && GAP_REASONS.has(lifecycle.reason);
    }
    if (lifecycle.state === 'ended') {
        return exact(lifecycle, ['state', 'ended_at', 'reason'])
            && isIso(lifecycle.ended_at) && END_REASONS.has(lifecycle.reason);
    }
    return false;
}
function validPart(part) {
    if (!exact(part, ['part_id', 'from_ms', 'to_ms', 'playback'], ['from_at', 'to_at'])) return false;
    if (typeof part.part_id !== 'string' || !PART_ID.test(part.part_id)) return false;
    if (!isOffset(part.from_ms) || !isOffset(part.to_ms) || part.from_ms >= part.to_ms) return false;
    if (part.playback !== null
        && (!exact(part.playback, ['from_ms', 'to_ms']) || !isOffset(part.playback.from_ms) || !isOffset(part.playback.to_ms)
            || part.playback.from_ms >= part.playback.to_ms)) return false;
    const hasFrom = Object.hasOwn(part, 'from_at');
    const hasTo = Object.hasOwn(part, 'to_at');
    return hasFrom === hasTo && (!hasFrom || (isIso(part.from_at) && isIso(part.to_at)));
}
function validParts(parts) {
    if (!Array.isArray(parts) || parts.length > 256 || !parts.every(validPart)) return false;
    for (let i = 1; i < parts.length; i++) if (parts[i].from_ms < parts[i - 1].to_ms) return false;
    return true;
}
function validGap(gap) {
    return exact(gap, ['from_ms', 'to_ms', 'reason'])
        && isOffset(gap.from_ms) && isOffset(gap.to_ms) && gap.from_ms < gap.to_ms && GAP_REASONS.has(gap.reason);
}
function validGaps(gaps) {
    if (!Array.isArray(gaps) || gaps.length > 256 || !gaps.every(validGap)) return false;
    for (let i = 1; i < gaps.length; i++) if (gaps[i].from_ms < gaps[i - 1].to_ms) return false;
    return true;
}
function isObjectIdOrNull(value) {
    return value === null || isObjectId(value);
}
function validMetrics(metrics) {
    if (!exact(metrics, ['as_of', 'revision', 'current_viewers', 'peak_viewers', 'chat_messages', 'unique_chatters', 'reactions', 'openrestream_destinations'])) return false;
    if (!isIso(metrics.as_of) || !isRevision(metrics.revision)) return false;
    const counts = [metrics.current_viewers, metrics.peak_viewers, metrics.chat_messages, metrics.unique_chatters, metrics.reactions];
    if (!counts.every((v) => v === null || isOffset(v))) return false;
    const d = metrics.openrestream_destinations;
    if (d === null) return true;
    return exact(d, ['enabled', 'live', 'failed'])
        && ['enabled', 'live', 'failed'].every((k) => Number.isSafeInteger(d[k]) && d[k] >= 0 && d[k] <= 1024);
}
function readSnapshot(response, object) {
    const data = readJson(response, 'broadcast snapshot');
    if (!exact(data, ['object_id', 'revision', 'lifecycle', 'parts', 'gaps', 'lineage', 'started_at', 'snapshot_at'], ['metrics'])
        || (Object.hasOwn(data, 'metrics') && !validMetrics(data.metrics))
        || data.object_id !== object || !isRevision(data.revision) || !validLifecycle(data.lifecycle)
        || !validParts(data.parts) || !validGaps(data.gaps)
        || !exact(data.lineage, ['previous_object_id', 'next_object_id'])
        || !isObjectIdOrNull(data.lineage.previous_object_id) || !isObjectIdOrNull(data.lineage.next_object_id)
        || !(data.started_at === null || isIso(data.started_at)) || !isIso(data.snapshot_at)) invalid(response, 'broadcast snapshot');
    return data;
}
function readParts(response, object) {
    const data = readJson(response, 'broadcast parts');
    if (!exact(data, ['object_id', 'revision', 'parts', 'gaps'])
        || data.object_id !== object || !isRevision(data.revision)
        || !validParts(data.parts) || !validGaps(data.gaps)) invalid(response, 'broadcast parts');
    return data;
}
function readHealth(response, object) {
    const data = readJson(response, 'broadcast health');
    if (!exact(data, ['object_id', 'revision', 'snapshot_at', 'lifecycle', 'interruptions'])
        || data.object_id !== object || !isRevision(data.revision) || !isIso(data.snapshot_at)
        || !validLifecycle(data.lifecycle)
        || !exact(data.interruptions, ['count', 'total_ms', 'longest_ms', 'causes'])) invalid(response, 'broadcast health');
    const { count, total_ms: totalMs, longest_ms: longestMs, causes } = data.interruptions;
    if (!isOffset(count) || !isOffset(totalMs) || !isOffset(longestMs) || longestMs > totalMs || !record(causes)) invalid(response, 'broadcast health');
    let sumCount = 0;
    let sumMs = 0;
    for (const [cause, bucket] of Object.entries(causes)) {
        if (!GAP_REASONS.has(cause) || !exact(bucket, ['count', 'total_ms']) || !isOffset(bucket.count) || !isOffset(bucket.total_ms)) {
            invalid(response, 'broadcast health');
        }
        sumCount += bucket.count;
        sumMs += bucket.total_ms;
        if (sumCount > MAX || sumMs > MAX) invalid(response, 'broadcast health');
    }
    if (sumCount !== count || sumMs !== totalMs) invalid(response, 'broadcast health');
    return data;
}
function readList(response, page = {}) {
    const data = readJson(response, 'broadcast list');
    const limit = page.limit === undefined ? 50 : page.limit;
    if (!exact(data, ['broadcasts', 'next_before'])
        || !Array.isArray(data.broadcasts) || data.broadcasts.length > limit
        || !data.broadcasts.every((b) => exact(b, ['object_id', 'revision', 'state'], ['lifecycle'])
            && isObjectId(b.object_id) && isRevision(b.revision) && STATES.has(b.state)
            && (!Object.hasOwn(b, 'lifecycle') || (validLifecycle(b.lifecycle) && b.lifecycle.state === b.state)))
        || !(data.next_before === null || isObjectId(data.next_before))) invalid(response, 'broadcast list');
    for (let i = 1; i < data.broadcasts.length; i++) {
        if (!(data.broadcasts[i - 1].object_id > data.broadcasts[i].object_id)) invalid(response, 'broadcast list');
    }
    if (data.next_before !== null
        && (data.broadcasts.length === 0 || data.next_before !== data.broadcasts[data.broadcasts.length - 1].object_id)) invalid(response, 'broadcast list');
    if (data.next_before !== null) {
        // The requested page size is enforced (a cursor means a full page was returned), and the
        // cursor must advance strictly past the one supplied — an unchanged cursor pages in circles.
        if (page.limit !== undefined && data.broadcasts.length !== page.limit) invalid(response, 'broadcast list');
        if (page.before !== undefined && !(data.next_before < page.before)) invalid(response, 'broadcast list');
    }
    return data;
}

/**
 * Owner-only canonical broadcast reads on Media (media.broadcast@1 plus parts, health and the owner's list).
 * Every read needs the caller's own verified owner token for the openvibe.media audience; another owner's or a
 * missing broadcast answers the same not-found. The verified events page is not wrapped: its route stays dark
 * until Media has a stable cursor secret configured.
 */
function createBroadcastsClient(client) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createBroadcastsClient requires an OpenVibe client');
    const call = (opts) => client.request({
        service: 'media', audience: 'openvibe.media', scope: READ, credentials: 'omit', redirect: 'manual', ...opts,
    });
    return Object.freeze({
        /** The caller's broadcasts, newest object ID first, paged by `before` (max 50 per page). */
        async list({ limit, before, signal } = {}) {
            if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)) {
                throw new TypeError('broadcasts.list limit must be an integer from 1 to 50');
            }
            const cursor = before === undefined ? undefined : objectId(before);
            const query = { ...(limit === undefined ? {} : { limit }), ...(cursor === undefined ? {} : { before: cursor }) };
            return readList(await call({ path: '/v1/broadcasts', query, signal }), { limit, before: cursor });
        },
        /** The released media.broadcast@1 snapshot: lifecycle, sealed parts and gaps, lineage. */
        async get(object, { signal } = {}) {
            const id = objectId(object);
            return readSnapshot(await call({ path: `/v1/broadcasts/${encodeURIComponent(id)}`, signal }), id);
        },
        /** Sealed parts and verified gaps of one broadcast (the parts slice of get()). */
        async parts(object, { signal } = {}) {
            const id = objectId(object);
            return readParts(await call({ path: `/v1/broadcasts/${encodeURIComponent(id)}/parts`, signal }), id);
        },
        /** Interruption health: count, total and longest gap, and per-cause totals. */
        async health(object, { signal } = {}) {
            const id = objectId(object);
            return readHealth(await call({ path: `/v1/broadcasts/${encodeURIComponent(id)}/health`, signal }), id);
        },
    });
}

module.exports = { createBroadcastsClient };
