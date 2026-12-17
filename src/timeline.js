'use strict';

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const CREATE = 'media.timeline.clip.create';
const UTC = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

function id(value, name) {
    const n = typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) && value.trim() === value
        ? Number(value) : value;
    if (!Number.isSafeInteger(n) || n <= 0) throw new TypeError(`${name} must be a positive safe integer`);
    return n;
}

function instant(value) {
    const m = typeof value === 'string' && UTC.exec(value);
    if (!m || m[0] !== value) return NaN;
    const canonical = `${m[1]}.${(m[2] || '').padEnd(3, '0')}Z`;
    const ms = Date.parse(canonical);
    return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? ms : NaN;
}

function bounds(value) {
    if (!value || typeof value !== 'object') return null;
    const from = instant(value.from);
    const to = instant(value.to);
    return from < to ? { from, to } : null;
}

const hasId = (n) => Number.isSafeInteger(n) && n > 0;
const record = (v) => v && typeof v === 'object' && !Array.isArray(v);
const dateOrNull = (v) => v === null || Number.isFinite(instant(v));
const kind = (value) => String(value || '').split(';')[0].trim().toLowerCase();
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

/** One verified Live stream's Media timeline. Uses the caller's credentials and Media's authorization. */
function createTimelineClient(client, stream) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createTimelineClient requires an OpenVibe client');
    const streamId = id(stream, 'stream');
    const timeline = `/v1/timelines/${streamId}`;
    const call = (opts) => client.request({
        service: 'media', audience: 'openvibe.media', scope: READ, redirect: 'manual', ...opts,
    });
    function clip(response, status, expectedId, expectedWindow) {
        const data = readJson(response, status, 'clip result');
        const window = bounds(data);
        const actual = bounds(data.actual);
        const item = data.clip;
        if (data.stream !== streamId || !window || !record(item) || item.app_id !== 'live' || !hasId(item.id)
            || !['processing', 'ready', 'failed'].includes(item.status)
            || !['public', 'unlisted', 'private'].includes(item.visibility)
            || typeof item.title !== 'string' || typeof item.is_public !== 'boolean'
            || typeof item.playback_url !== 'string' || typeof item.created_at !== 'string'
            || (item.stream_id != null && item.stream_id !== streamId)
            || (expectedId !== undefined && expectedId !== item.id)
            || (expectedWindow && (expectedWindow.from !== window.from || expectedWindow.to !== window.to))
            || (!actual && (data.actual !== null || item.status === 'ready'))
            || (actual && (actual.from < window.from || actual.to > window.to))) invalid(response, 'clip result');
        return data;
    }
    async function getText(path, contentType, signal) {
        const response = await call({ path, signal, responseType: 'text', headers: { Accept: contentType } });
        if (response.status !== 200 || kind(response.headers.get('content-type')) !== contentType
            || typeof response.data !== 'string') invalid(response, 'text response');
        return response.data;
    }
    return Object.freeze({
        stream: streamId,
        async get({ signal } = {}) {
            const response = await call({ path: timeline, signal });
            const data = readJson(response, 200, 'snapshot');
            if (data.stream !== streamId || !hasId(data.revision) || !dateOrNull(data.started_at)
                || !Number.isFinite(instant(data.snapshot_at)) || !dateOrNull(data.live_edge_at)
                || !Array.isArray(data.ranges) || !Array.isArray(data.gaps) || !Array.isArray(data.markers)
                || (data.hls !== null && (!record(data.hls) || !httpsLink(data.hls.url)))
                || (data.thumbnails !== null && (!record(data.thumbnails) || data.thumbnails.interval_seconds !== 10
                    || !httpsLink(data.thumbnails.vtt_url)))) invalid(response, 'snapshot');
            return data;
        },
        hls({ signal } = {}) {
            return getText(`${timeline}/hls.m3u8`, 'application/vnd.apple.mpegurl', signal);
        },
        thumbnails({ signal } = {}) {
            return getText(`${timeline}/thumbnails.vtt`, 'text/vtt', signal);
        },
        async createClip(range, { idempotencyKey, signal } = {}) {
            const { from, to } = range || {};
            const window = bounds({ from, to });
            if (!window) throw new TypeError('clip needs ordered UTC from/to with up to three fractional digits and a Z suffix');
            if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 200
                || /[^\x21-\x7e]/.test(idempotencyKey)) throw new TypeError('clip needs an idempotency key of 8–200 printable non-space ASCII characters');
            const response = await call({
                method: 'POST', path: '/v1/clips', scope: CREATE, idempotencyKey, signal,
                json: { stream: streamId, from, to },
            });
            const result = clip(response, 202, undefined, window);
            const location = `/v1/clips/${result.clip.id}`;
            if (response.headers.get('location') !== location) invalid(response, 'clip Location');
            return { result, location };
        },
        async clipStatus(clipId, { signal } = {}) {
            const n = id(clipId, 'clip');
            const response = await call({ path: `/v1/clips/${n}`, signal });
            return clip(response, 200, n);
        },
    });
}

module.exports = { createTimelineClient };
