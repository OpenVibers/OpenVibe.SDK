'use strict';

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const FRAME_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ASSET_URL = /^\/v1\/frames\/med_[0-9A-HJKMNP-TV-Z]{26}\/assets\/[A-Za-z0-9_-]{1,128}\.(?:jpg|jpeg|webp|avif)$/;
const CURSOR = /^[A-Za-z0-9._~-]{8,512}$/;
const REASONS = new Set(['base', 'scene', 'chat_activity', 'audio_activity', 'viewer_activity', 'static', 'marker', 'clip', 'thumbnail', 'retention', 'rebuilt']);
const MIME = new Set(['image/webp', 'image/avif', 'image/jpeg']);
const MIME_OF = { webp: 'image/webp', jpeg: 'image/jpeg', avif: 'image/avif' };
const MAX = Number.MAX_SAFE_INTEGER;
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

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
function codePoints(value) { return Array.from(value).length; }
function exact(value, required, optional = []) {
    if (!record(value)) return false;
    const allowed = new Set([...required, ...optional]);
    return required.every((key) => Object.hasOwn(value, key))
        && Object.keys(value).every((key) => allowed.has(key));
}
function assetUrl(value, object) {
    return typeof value === 'string' && value.startsWith(`/v1/frames/${object}/assets/`)
        && /^\/v1\/frames\/med_[0-9A-HJKMNP-TV-Z]{26}\/assets\/[A-Za-z0-9_-]{1,128}\.(?:jpg|jpeg|webp|avif)$/.test(value);
}
function validFrame(frame, object) {
    const properties = exact(frame, ['id', 'at_ms', 'width', 'height', 'mime', 'url', 'score', 'reasons', 'source'], ['at']);
    return properties
        && typeof frame.id === 'string' && FRAME_ID.test(frame.id)
        && isOffset(frame.at_ms)
        && (!Object.hasOwn(frame, 'at') || (typeof frame.at === 'string' && AT.test(frame.at)))
        && Number.isSafeInteger(frame.width) && frame.width >= 1 && frame.width <= 640
        && Number.isSafeInteger(frame.height) && frame.height >= 1 && frame.height <= 640
        && MIME.has(frame.mime)
        && assetUrl(frame.url, object)
        && (frame.score === null || (typeof frame.score === 'number' && Number.isFinite(frame.score) && frame.score >= 0 && frame.score <= 1))
        && Array.isArray(frame.reasons) && frame.reasons.length >= 1 && frame.reasons.length <= REASONS.size
        && new Set(frame.reasons).size === frame.reasons.length && frame.reasons.every((reason) => REASONS.has(reason))
        && (frame.source === 'sampled' || frame.source === 'vod_rebuilt');
}
function validPreview(frames, object) {
    if (!record(frames) || !['ready', 'pending', 'unavailable'].includes(frames.status)) return false;
    if (frames.status !== 'ready') return exact(frames, ['status']);
    if (!exact(frames, ['status', 'max_distance_ms', 'sheets', 'recent', 'frame_url_template'])
        || !Number.isSafeInteger(frames.max_distance_ms) || frames.max_distance_ms < 1 || frames.max_distance_ms > 30_000
        || !Array.isArray(frames.sheets) || frames.sheets.length > 64
        || !Array.isArray(frames.recent) || frames.recent.length > 64
        || frames.sheets.length + frames.recent.length < 1
        || frames.frame_url_template !== `/v1/frames/${object}/image?at_ms={at_ms}`) return false;
    for (const sheet of frames.sheets) {
        if (!exact(sheet, ['url', 'from_ms', 'to_ms', 'cols', 'rows', 'tile_w', 'tile_h', 'tiles'])
            || !assetUrl(sheet.url, object)
            || !isOffset(sheet.from_ms) || !isOffset(sheet.to_ms) || sheet.from_ms >= sheet.to_ms
            || !Number.isSafeInteger(sheet.cols) || sheet.cols < 1 || sheet.cols > 16
            || !Number.isSafeInteger(sheet.rows) || sheet.rows < 1 || sheet.rows > 16
            || !Number.isSafeInteger(sheet.tile_w) || sheet.tile_w < 1 || sheet.tile_w > 160
            || !Number.isSafeInteger(sheet.tile_h) || sheet.tile_h < 1 || sheet.tile_h > 160
            || !Array.isArray(sheet.tiles) || sheet.tiles.length < 1 || sheet.tiles.length > 256) return false;
        const seen = new Set();
        let previous = -1;
        for (const tile of sheet.tiles) {
            if (!exact(tile, ['index', 'at_ms'])
                || !Number.isSafeInteger(tile.index) || tile.index < 0 || tile.index >= sheet.cols * sheet.rows
                || seen.has(tile.index)
                || !isOffset(tile.at_ms) || tile.at_ms < sheet.from_ms || tile.at_ms >= sheet.to_ms
                || tile.at_ms < previous) return false;
            seen.add(tile.index);
            previous = tile.at_ms;
        }
    }
    let previous = -1;
    for (const recent of frames.recent) {
        if (!exact(recent, ['at_ms', 'url'])
            || !isOffset(recent.at_ms) || recent.at_ms <= previous || !assetUrl(recent.url, object)) return false;
        previous = recent.at_ms;
    }
    return true;
}
function validCursor(cursor) {
    if (cursor === undefined) return false;
    return cursor === null || (typeof cursor === 'string' && CURSOR.test(cursor));
}
function readAt(response, object, atMs) {
    const data = readJson(response, 'frame result');
    if (!exact(data, ['object_id', 'at_ms', 'frame'])
        || data.object_id !== object || data.at_ms !== atMs || !validFrame(data.frame, object)) invalid(response, 'frame result');
    return data;
}
function readStrip(response, object, from, to) {
    const data = readJson(response, 'frame strip result');
    if (!exact(data, ['object_id', 'from_ms', 'to_ms', 'frames'])
        || data.object_id !== object || data.from_ms !== from || data.to_ms !== to
        || !validPreview(data.frames, object)) invalid(response, 'frame strip result');
    return data;
}
function imageFormat(value) {
    if (value === undefined) return 'webp';
    if (typeof value === 'string') {
        const raw = value.trim().toLowerCase();
        if (raw === 'jpg') return 'jpeg';
        if (raw === 'webp' || raw === 'jpeg' || raw === 'avif') return raw;
    }
    throw new TypeError('image format must be webp, jpeg or avif');
}
function readImage(response, format) {
    const mime = MIME_OF[format];
    const type = String((response && response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
    if (!response || response.status !== 200 || type !== mime || !(response.data instanceof ArrayBuffer) || response.data.byteLength < 1) {
        invalid(response, 'frame image');
    }
    return { bytes: response.data, mime, format };
}
function readSearch(response, object, from, to) {
    const data = readJson(response, 'frame search result');
    if (!exact(data, ['object_id', 'from_ms', 'to_ms', 'index_model', 'index_revision', 'coverage', 'matches', 'next_cursor'])
        || data.object_id !== object || data.from_ms !== from || data.to_ms !== to
        || typeof data.index_model !== 'string' || !data.index_model || codePoints(data.index_model) > 128
        || typeof data.index_revision !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(data.index_revision)
        || !['complete', 'partial', 'none'].includes(data.coverage)
        || !Array.isArray(data.matches) || data.matches.length > 30
        || !data.matches.every((match) => exact(match, ['frame', 'similarity']) && validFrame(match.frame, object)
            && typeof match.similarity === 'number' && Number.isFinite(match.similarity) && match.similarity >= -1 && match.similarity <= 1)
        || !validCursor(data.next_cursor)) invalid(response, 'frame search result');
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
        // Server clients for now: Media's image route does not answer the browser CORS preflight the SDK tracing headers require.
        async image(atMs, { format, signal } = {}) {
            const elapsed = offset(atMs, 'at_ms');
            const fmt = imageFormat(format);
            const response = await call({
                path: `${base}/image`, query: { at_ms: elapsed, format: fmt },
                responseType: 'arrayBuffer', headers: { Accept: MIME_OF[fmt] }, signal,
            });
            return readImage(response, fmt);
        },
        async search(request, { signal } = {}) {
            if (!record(request)) throw new TypeError('search needs { query, from_ms, to_ms }');
            const { from_ms: from, to_ms: to } = windowOf(request, 24 * 3_600_000, 'search');
            if (typeof request.query !== 'string' || codePoints(request.query) < 1 || codePoints(request.query) > 400) {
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
