'use strict';

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const FRAME_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ASSET_URL = /^\/v1\/frames\/med_[0-9A-HJKMNP-TV-Z]{26}\/assets\/[A-Za-z0-9_-]{1,128}\.(?:jpg|jpeg|webp|avif)$/;
const CURSOR = /^[A-Za-z0-9._~-]{8,512}$/;
const REASONS = new Set(['base', 'scene', 'chat_activity', 'audio_activity', 'viewer_activity', 'static', 'marker', 'clip', 'thumbnail', 'retention', 'rebuilt']);
const MIME = new Set(['image/webp', 'image/avif', 'image/jpeg']);
const MAX = Number.MAX_SAFE_INTEGER;

const isObjectId = (value) => typeof value === 'string' && MEDIA_ID.exec(value)?.[0] === value;
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const isOffset = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX;

function objectId(value) {
    if (!isObjectId(value)) throw new TypeError('frames requires a canonical Media object ID');
    return value;
}
function offset(value, name) {
    if (!isOffset(value)) throw new TypeError(`${name} must be an elapsed millisecond offset`);
    return value;
}
function windowOf(range, maxSpan, name) {
    if (!record(range)) throw new TypeError(`${name} needs { from_ms, to_ms }`);
    const from = offset(range.from_ms, `${name}.from_ms`);
    const to = offset(range.to_ms, `${name}.to_ms`);
    if (from >= to) throw new TypeError(`${name}.from_ms must be before ${name}.to_ms`);
    if (to - from > maxSpan) throw new TypeError(`${name} window is longer than ${maxSpan / 3_600_000} hours`);
    return { from_ms: from, to_ms: to };
}
function optionalLimit(value, max) {
    if (value === undefined) return undefined;
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new TypeError(`limit must be an integer from 1 to ${max}`);
    return value;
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
    if (response.status !== 200 || kind !== 'application/json' || !record(response.data)) invalid(response, what);
    return response.data;
}
function validFrame(frame) {
    return record(frame)
        && typeof frame.id === 'string' && FRAME_ID.test(frame.id)
        && isOffset(frame.at_ms)
        && (!Object.hasOwn(frame, 'at') || typeof frame.at === 'string')
        && Number.isSafeInteger(frame.width) && frame.width >= 1 && frame.width <= 640
        && Number.isSafeInteger(frame.height) && frame.height >= 1 && frame.height <= 640
        && MIME.has(frame.mime)
        && typeof frame.url === 'string' && ASSET_URL.test(frame.url)
        && (frame.score === null || (typeof frame.score === 'number' && frame.score >= 0 && frame.score <= 1))
        && Array.isArray(frame.reasons) && frame.reasons.length >= 1 && frame.reasons.length <= REASONS.size
        && new Set(frame.reasons).size === frame.reasons.length && frame.reasons.every((reason) => REASONS.has(reason))
        && (frame.source === 'sampled' || frame.source === 'vod_rebuilt');
}
function validPreview(frames) {
    if (!record(frames) || !['ready', 'pending', 'unavailable'].includes(frames.status)) return false;
    if (frames.status === 'ready' && (!Number.isSafeInteger(frames.max_distance_ms)
        || frames.max_distance_ms < 1 || frames.max_distance_ms > 30_000
        || !Array.isArray(frames.sheets) || !Array.isArray(frames.recent)
        || typeof frames.frame_url_template !== 'string')) return false;
    return true;
}
function validCursor(cursor) {
    if (cursor === undefined) return false;
    return cursor === null || (typeof cursor === 'string' && CURSOR.test(cursor));
}
function readAt(response, object, atMs) {
    const data = readJson(response, 'frame result');
    if (data.object_id !== object || data.at_ms !== atMs || !validFrame(data.frame)) invalid(response, 'frame result');
    return data;
}
function readStrip(response, object, from, to) {
    const data = readJson(response, 'frame strip result');
    if (data.object_id !== object || data.from_ms !== from || data.to_ms !== to || !validPreview(data.frames)) invalid(response, 'frame strip result');
    return data;
}
function readSearch(response, object, from, to) {
    const data = readJson(response, 'frame search result');
    if (data.object_id !== object || data.from_ms !== from || data.to_ms !== to
        || typeof data.index_model !== 'string' || !data.index_model || data.index_model.length > 128
        || typeof data.index_revision !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(data.index_revision)
        || !['complete', 'partial', 'none'].includes(data.coverage)
        || !Array.isArray(data.matches) || data.matches.length > 30
        || !data.matches.every((match) => record(match) && validFrame(match.frame)
            && typeof match.similarity === 'number' && match.similarity >= -1 && match.similarity <= 1)
        || !Object.hasOwn(data, 'next_cursor') || !validCursor(data.next_cursor)) invalid(response, 'frame search result');
    return data;
}

/** On-demand frame reads for one canonical Media object. Watch elapsed milliseconds, never wall-clock guess. */
function createFramesClient(client, sourceId) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createFramesClient requires an OpenVibe client');
    const source = objectId(sourceId);
    const base = `/v1/frames/${source}`;
    const call = (opts) => client.request({
        service: 'media', audience: 'openvibe.media', scope: READ, redirect: 'manual', ...opts,
    });
    return Object.freeze({
        objectId: source,
        async at(atMs, { signal } = {}) {
            const elapsed = offset(atMs, 'at_ms');
            const response = await call({ path: base, query: { at_ms: elapsed }, signal });
            return readAt(response, source, elapsed);
        },
        async strip(range, { signal } = {}) {
            const { from_ms: from, to_ms: to } = windowOf(range, 4 * 3_600_000, 'strip');
            const limit = optionalLimit(range.limit, 60);
            const query = { from_ms: from, to_ms: to, ...(limit === undefined ? {} : { limit }) };
            const response = await call({ path: `${base}/strip`, query, signal });
            return readStrip(response, source, from, to);
        },
        async search(request, { signal } = {}) {
            if (!record(request)) throw new TypeError('search needs { query, from_ms, to_ms }');
            const { from_ms: from, to_ms: to } = windowOf(request, 24 * 3_600_000, 'search');
            if (typeof request.query !== 'string' || request.query.length < 1 || request.query.length > 400) {
                throw new TypeError('search.query must be a string of 1 to 400 characters');
            }
            const limit = optionalLimit(request.limit, 30);
            if (request.cursor !== undefined && (typeof request.cursor !== 'string' || !CURSOR.test(request.cursor))) {
                throw new TypeError('search.cursor must be an opaque cursor string');
            }
            const json = { from_ms: from, to_ms: to, query: request.query,
                ...(limit === undefined ? {} : { limit }),
                ...(request.cursor === undefined ? {} : { cursor: request.cursor }) };
            const response = await call({ method: 'POST', path: `${base}/search`, json, signal });
            return readSearch(response, source, from, to);
        },
    });
}

module.exports = { createFramesClient };
