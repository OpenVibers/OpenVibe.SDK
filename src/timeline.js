'use strict';
/**
 * openvibe-sdk/timeline: one canonical Media object's verified timeline snapshot
 * (GET /v1/timelines/:objectId, OpenVibe.Media media.timeline@1). Bound to the object with
 * client.media(objectId).timeline().get(), or directly with createTimelineClient(client, objectId).
 *
 * The response is validated before it is returned: the object id must match the bound object,
 * revision is a non-negative safe integer, snapshot_at is a string or null, and ranges, gaps and
 * markers are arrays. Anything else is sdk.bad_response, never a silently accepted partial object.
 * elapsed milliseconds are driven from the caller; the SDK never guesses wall-clock times.
 */
const { OpenVibeError } = require('./core/errors');
const READ = 'media.timeline.read';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;

const isObjectId = (value) => typeof value === 'string' && MEDIA_ID.exec(value)?.[0] === value;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function invalid(response, what) {
    throw new OpenVibeError({
        code: 'sdk.bad_response',
        message: `Media returned an invalid ${what}`,
        status: response && response.status,
        requestId: response && response.requestId,
        traceId: response && response.traceId,
    });
}

function readSnapshot(response, source) {
    const kind = String((response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
    const data = response && response.data;
    if (response.status !== 200 || kind !== 'application/json' || !record(data)) invalid(response, 'timeline snapshot');
    if (data.object_id !== source || !Number.isSafeInteger(data.revision) || data.revision < 0) invalid(response, 'timeline snapshot');
    if (data.snapshot_at !== null && typeof data.snapshot_at !== 'string') invalid(response, 'timeline snapshot');
    if (!Array.isArray(data.ranges) || !Array.isArray(data.gaps) || !Array.isArray(data.markers)) invalid(response, 'timeline snapshot');
    if (data.live_edge_ms !== undefined && data.live_edge_ms !== null && (!Number.isSafeInteger(data.live_edge_ms) || data.live_edge_ms < 0)) invalid(response, 'timeline snapshot');
    if (data.hls !== undefined && data.hls !== null && (!record(data.hls) || typeof data.hls.url !== 'string')) invalid(response, 'timeline snapshot');
    if (data.thumbnails !== undefined && data.thumbnails !== null && !record(data.thumbnails)) invalid(response, 'timeline snapshot');
    if (!data.ranges.every((r) => record(r) && Number.isSafeInteger(r.from_ms) && Number.isSafeInteger(r.to_ms) && r.to_ms > r.from_ms && r.from_ms >= 0)) invalid(response, 'timeline snapshot');
    if (!data.gaps.every((g) => record(g) && Number.isSafeInteger(g.from_ms) && Number.isSafeInteger(g.to_ms) && g.to_ms > g.from_ms && g.from_ms >= 0)) invalid(response, 'timeline snapshot');
    if (!data.markers.every((m) => record(m) && typeof m.id === 'string' && Number.isSafeInteger(m.at_ms) && m.at_ms >= 0 && typeof m.kind === 'string')) invalid(response, 'timeline snapshot');
    return data;
}

/** Timeline snapshot reads for one canonical Media object. */
function createTimelineClient(client, sourceId) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createTimelineClient requires an OpenVibe client');
    if (!isObjectId(sourceId)) throw new TypeError('timeline requires a canonical Media object ID');
    const base = `/v1/timelines/${sourceId}`;
    const call = (opts) => client.request({
        service: 'media', audience: 'openvibe.media', scope: READ, redirect: 'manual', ...opts,
    });
    return Object.freeze({
        objectId: sourceId,
        /** The verified snapshot: ranges, gaps, markers, live edge, optional HLS and thumbnails. */
        async get({ signal } = {}) {
            const response = await call({ path: base, signal });
            return readSnapshot(response, sourceId);
        },
    });
}

module.exports = { createTimelineClient };
