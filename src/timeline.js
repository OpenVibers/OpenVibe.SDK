'use strict';

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const CREATE = 'media.timeline.clip.create';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const UTC = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

const isObjectId = (value) => typeof value === 'string' && MEDIA_ID.exec(value)?.[0] === value;
function objectId(value, name) {
    if (!isObjectId(value)) throw new TypeError(`${name} must be a canonical Media object ID`);
    return value;
}

function instant(value) {
    const m = typeof value === 'string' && UTC.exec(value);
    if (!m || m[0] !== value) return NaN;
    const canonical = `${m[1]}.${(m[2] || '').padEnd(3, '0')}Z`;
    const ms = Date.parse(canonical);
    return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? ms : NaN;
}

function bounds(value) {
    if (!record(value)) return null;
    const utc = Object.hasOwn(value, 'from') || Object.hasOwn(value, 'to');
    const elapsed = Object.hasOwn(value, 'from_ms') || Object.hasOwn(value, 'to_ms');
    if (utc === elapsed) return null;
    if (utc) {
        const wire = { from: value.from, to: value.to };
        const from = instant(wire.from);
        const to = instant(wire.to);
        return from < to ? { axis: 'utc', from, to, wire } : null;
    }
    const wire = { from_ms: value.from_ms, to_ms: value.to_ms };
    const from = wire.from_ms;
    const to = wire.to_ms;
    return isOffset(from) && isOffset(to) && from < to ? { axis: 'elapsed', from, to, wire } : null;
}

const hasId = (n) => Number.isSafeInteger(n) && n > 0;
const isOffset = (n) => Number.isSafeInteger(n) && n >= 0;
const record = (v) => v && typeof v === 'object' && !Array.isArray(v);
const dateOrNull = (v) => v === null || Number.isFinite(instant(v));
const kind = (value) => String(value || '').split(';')[0].trim().toLowerCase();
function validSpan(row) {
    if (!record(row) || !isOffset(row.from_ms) || !isOffset(row.to_ms) || row.from_ms >= row.to_ms) return false;
    if (!Object.hasOwn(row, 'from') && !Object.hasOwn(row, 'to')) return true;
    return instant(row.from) < instant(row.to);
}
function httpsLink(value) {
    if (typeof value !== 'string' || !value.startsWith('https://')) return false;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password;
    } catch { return false; }
}

function invalid(response, what) {
    throw new OpenVibeError({
        code: 'sdk.bad_response', message: `Media returned an invalid timeline ${what}`,
        status: response.status, requestId: response.requestId, traceId: response.traceId,
    });
}

function readJson(response, status, what) {
    if (response.status !== status || kind(response.headers.get('content-type')) !== 'application/json'
        || !record(response.data)) invalid(response, what);
    return response.data;
}

/** One canonical object timeline. Resolve an application's legacy identifiers before calling. */
function createTimelineClient(client, sourceId) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createTimelineClient requires an OpenVibe client');
    const source = objectId(sourceId, 'source');
    const timeline = `/v1/timelines/${source}`;
    const call = (opts) => client.request({
        service: 'media', audience: 'openvibe.media', scope: READ, redirect: 'manual', ...opts,
    });
    function clip(response, status, expectedId, expectedWindow) {
        const data = readJson(response, status, 'clip result');
        const window = bounds(data);
        const actual = bounds(data.actual);
        const item = data.clip;
        if (data.object_id !== source || !isObjectId(data.clip_object_id) || data.clip_object_id === source
            || !window || !record(item) || typeof item.app_id !== 'string' || !item.app_id || !hasId(item.id)
            || !['processing', 'ready', 'failed'].includes(item.status)
            || !['public', 'unlisted', 'private'].includes(item.visibility)
            || typeof item.title !== 'string' || typeof item.is_public !== 'boolean'
            || typeof item.playback_url !== 'string' || typeof item.created_at !== 'string'
            || (expectedId !== undefined && expectedId !== data.clip_object_id)
            || (expectedWindow && (expectedWindow.axis !== window.axis || expectedWindow.from !== window.from || expectedWindow.to !== window.to))
            || (!actual && (data.actual !== null || item.status === 'ready'))
            || (actual && (actual.axis !== window.axis || actual.from < window.from || actual.to > window.to))) invalid(response, 'clip result');
        return data;
    }
    const getText = (path, contentType, signal) => call({ path, signal, responseType: 'text', headers: { Accept: contentType } });
    function readText(response, contentType) {
        if (response.status !== 200 || kind(response.headers.get('content-type')) !== contentType
            || typeof response.data !== 'string') invalid(response, 'text response');
        return response.data;
    }
    return Object.freeze({
        objectId: source,
        async get({ signal } = {}) {
            const response = await call({ path: timeline, signal });
            const data = readJson(response, 200, 'snapshot');
            if (data.object_id !== source || !hasId(data.revision) || !dateOrNull(data.started_at)
                || !Number.isFinite(instant(data.snapshot_at)) || !dateOrNull(data.live_edge_at)
                || (data.live_edge_ms !== null && !isOffset(data.live_edge_ms))
                || !Array.isArray(data.ranges) || !data.ranges.every(validSpan)
                || !Array.isArray(data.gaps) || !data.gaps.every(validSpan)
                || !Array.isArray(data.markers) || !data.markers.every((m) => record(m) && isOffset(m.at_ms)
                    && (!Object.hasOwn(m, 'at') || Number.isFinite(instant(m.at))))
                || (data.hls !== null && (!record(data.hls) || !httpsLink(data.hls.url)))
                || (data.thumbnails !== null && (!record(data.thumbnails) || !Number.isFinite(data.thumbnails.interval_seconds)
                    || data.thumbnails.interval_seconds < 5 || data.thumbnails.interval_seconds > 10
                    || !httpsLink(data.thumbnails.vtt_url)))) invalid(response, 'snapshot');
            return data;
        },
        async hls({ signal } = {}) {
            const type = 'application/vnd.apple.mpegurl';
            return readText(await getText(`${timeline}/hls.m3u8`, type, signal), type);
        },
        async thumbnails({ signal } = {}) {
            const response = await getText(`${timeline}/thumbs.vtt`, 'text/vtt', signal);
            if (response.status === 202) {
                const retryAfter = response.headers.get('retry-after');
                const directives = String(response.headers.get('cache-control')).toLowerCase().split(',').map((word) => word.trim());
                if (!retryAfter || (!/^\d+$/.test(retryAfter) && !Number.isFinite(Date.parse(retryAfter)))
                    || !directives.includes('no-store')) invalid(response, 'pending thumbnails');
                return { state: 'pending', retryAfter };
            }
            return { state: 'ready', text: readText(response, 'text/vtt') };
        },
        async createClip(range, { idempotencyKey, signal } = {}) {
            const window = bounds(range);
            if (!window) throw new TypeError('clip needs one ordered pair: UTC from/to or elapsed from_ms/to_ms');
            if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 200
                || /[^\x21-\x7e]/.test(idempotencyKey)) throw new TypeError('clip needs an idempotency key of 8–200 printable non-space ASCII characters');
            const response = await call({
                method: 'POST', path: '/v1/clips', scope: CREATE, idempotencyKey, signal,
                json: { object_id: source, ...window.wire },
            });
            const result = clip(response, 202, undefined, window);
            const location = `/v1/clips/${result.clip_object_id}`;
            if (response.headers.get('location') !== location) invalid(response, 'clip Location');
            return { result, location };
        },
        async clipStatus(clipId, { signal } = {}) {
            const clipObject = objectId(clipId, 'clip');
            const response = await call({ path: `/v1/clips/${clipObject}`, signal });
            return clip(response, 200, clipObject);
        },
    });
}

module.exports = { createTimelineClient };
