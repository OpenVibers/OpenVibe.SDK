'use strict';

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const WRITE = 'media.timeline.clip.create';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const MARKER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HTTPS = /^https:\/\//;
const MARKER_KINDS = new Set(['highlight', 'chapter', 'restart']);
const CHAPTER_BADGES = new Set(['device', 'scene', 'app', 'topic', 'speaker', 'raid', 'brb', 'restart', 'network', 'away']);
const RANGE_SOURCES = new Set(['ram', 'disk', 'archive']);
const MAX = Number.MAX_SAFE_INTEGER;

const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isObjectId = (value) => typeof value === 'string' && MEDIA_ID.exec(value)?.[0] === value;
const isOffset = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX;
const isRevision = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX;
const isIso = (value) => typeof value === 'string' && ISO.test(value);

function objectId(value) {
    if (!isObjectId(value)) throw new TypeError('timeline requires a canonical Media object ID');
    return value;
}
function markerId(value) {
    if (typeof value !== 'string' || !MARKER_ID.test(value)) throw new TypeError('marker id must match [A-Za-z0-9][A-Za-z0-9_-]{0,127}');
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
function typeOf(response) {
    return String((response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
}
function readJson(response, what) {
    if (!response || response.status !== 200 || typeOf(response) !== 'application/json' || !record(response.data)) invalid(response, what);
    return response.data;
}

function validWallPair(value) {
    const hasFrom = Object.hasOwn(value, 'from');
    const hasTo = Object.hasOwn(value, 'to');
    if (hasFrom !== hasTo) return false;
    return !hasFrom || (isIso(value.from) && isIso(value.to));
}
function validRange(r) {
    return exact(r, ['from_ms', 'to_ms', 'sources'], ['from', 'to'])
        && isOffset(r.from_ms) && isOffset(r.to_ms) && r.from_ms < r.to_ms
        && validWallPair(r)
        && Array.isArray(r.sources) && r.sources.length >= 1 && r.sources.length <= RANGE_SOURCES.size
        && new Set(r.sources).size === r.sources.length && r.sources.every((s) => RANGE_SOURCES.has(s));
}
function validGap(g) {
    return exact(g, ['from_ms', 'to_ms', 'reason'], ['from', 'to'])
        && isOffset(g.from_ms) && isOffset(g.to_ms) && g.from_ms < g.to_ms
        && validWallPair(g) && (g.reason === 'restart' || g.reason === 'unavailable');
}
function validMarker(m) {
    return exact(m, ['id', 'at_ms', 'kind'], ['at'])
        && typeof m.id === 'string' && MARKER_ID.test(m.id)
        && isOffset(m.at_ms)
        && MARKER_KINDS.has(m.kind)
        && (!Object.hasOwn(m, 'at') || isIso(m.at));
}
function validFrameAssetUrl(value, object) {
    return typeof value === 'string'
        && value.startsWith(`/v1/frames/${object}/assets/`)
        && /^\/v1\/frames\/med_[0-9A-HJKMNP-TV-Z]{26}\/assets\/[A-Za-z0-9_-]{1,128}\.(?:jpg|jpeg|webp|avif)$/.test(value);
}
function validFramesPreview(frames, object) {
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
            || !validFrameAssetUrl(sheet.url, object)
            || !isOffset(sheet.from_ms) || !isOffset(sheet.to_ms) || sheet.from_ms >= sheet.to_ms
            || !Number.isSafeInteger(sheet.cols) || sheet.cols < 1 || sheet.cols > 16
            || !Number.isSafeInteger(sheet.rows) || sheet.rows < 1 || sheet.rows > 16
            || !Number.isSafeInteger(sheet.tile_w) || sheet.tile_w < 1 || sheet.tile_w > 160
            || !Number.isSafeInteger(sheet.tile_h) || sheet.tile_h < 1 || sheet.tile_h > 160
            || !Array.isArray(sheet.tiles) || sheet.tiles.length < 1 || sheet.tiles.length > 256) return false;
        const seenTiles = new Set();
        let previousAt = -1;
        for (const tile of sheet.tiles) {
            if (!exact(tile, ['index', 'at_ms'])
                || !Number.isSafeInteger(tile.index) || tile.index < 0 || tile.index >= sheet.cols * sheet.rows
                || seenTiles.has(tile.index)
                || !isOffset(tile.at_ms) || tile.at_ms < sheet.from_ms || tile.at_ms >= sheet.to_ms
                || tile.at_ms < previousAt) return false;
            seenTiles.add(tile.index);
            previousAt = tile.at_ms;
        }
    }
    let previousRecent = -1;
    for (const recent of frames.recent) {
        if (!exact(recent, ['at_ms', 'url'])
            || !isOffset(recent.at_ms) || recent.at_ms <= previousRecent
            || !validFrameAssetUrl(recent.url, object)) return false;
        previousRecent = recent.at_ms;
    }
    return true;
}
function validChapterItem(it) {
    return exact(it, ['id', 'from_ms', 'to_ms', 'title', 'badges', 'event_ids', 'playback'])
        && typeof it.id === 'string' && MARKER_ID.test(it.id)
        && isOffset(it.from_ms) && isOffset(it.to_ms) && it.from_ms < it.to_ms
        && typeof it.title === 'string' && it.title.length >= 1 && it.title.length <= 160
        && Array.isArray(it.badges) && it.badges.length <= 8
        && new Set(it.badges).size === it.badges.length && it.badges.every((b) => CHAPTER_BADGES.has(b))
        && Array.isArray(it.event_ids) && it.event_ids.length <= 64
        && it.event_ids.every((id) => typeof id === 'string' && /^evt_[0-9A-HJKMNP-TV-Z]{26}$/.test(id))
        && (it.playback === null || (exact(it.playback, ['from_ms', 'to_ms'])
            && isOffset(it.playback.from_ms) && isOffset(it.playback.to_ms) && it.playback.from_ms < it.playback.to_ms));
}
function validChapters(chapters) {
    if (!record(chapters)) return false;
    if (chapters.status === 'pending' || chapters.status === 'unavailable') return exact(chapters, ['status']);
    return chapters.status === 'ready' && exact(chapters, ['status', 'revision', 'items'])
        && isRevision(chapters.revision) && Array.isArray(chapters.items)
        && chapters.items.length <= 256 && chapters.items.every(validChapterItem);
}
function validSnapshot(data, object) {
    const keys = ['object_id', 'started_at', 'snapshot_at', 'revision', 'live_edge_at', 'ranges', 'gaps', 'markers', 'hls', 'thumbnails', 'live_edge_ms'];
    if (!exact(data, keys, ['frames', 'chapters'])) return false;
    if (data.object_id !== object || !isRevision(data.revision)) return false;
    if (!(data.started_at === null || isIso(data.started_at)) || !isIso(data.snapshot_at)) return false;
    if (!(data.live_edge_at === null || isIso(data.live_edge_at))) return false;
    if (!(data.live_edge_ms === null || isOffset(data.live_edge_ms))) return false;
    if (!Array.isArray(data.ranges) || !data.ranges.every(validRange)) return false;
    if (!Array.isArray(data.gaps) || !data.gaps.every(validGap)) return false;
    if (!Array.isArray(data.markers) || !data.markers.every(validMarker)) return false;
    if (!(data.hls === null || (exact(data.hls, ['url']) && typeof data.hls.url === 'string' && /^https:\/\/\S+$/.test(data.hls.url)))) return false;
    if (!(data.thumbnails === null || (exact(data.thumbnails, ['vtt_url', 'interval_seconds'])
        && typeof data.thumbnails.vtt_url === 'string' && /^https:\/\/\S+$/.test(data.thumbnails.vtt_url)
        && typeof data.thumbnails.interval_seconds === 'number' && Number.isFinite(data.thumbnails.interval_seconds)
        && data.thumbnails.interval_seconds >= 5 && data.thumbnails.interval_seconds <= 10))) return false;
    if (Object.hasOwn(data, 'frames') && !validFramesPreview(data.frames, object)) return false;
    if (Object.hasOwn(data, 'chapters') && !validChapters(data.chapters)) return false;
    return true;
}
const SIGNAL_KINDS = new Set(['speech', 'sound', 'markers']);
function validSignalTrack(track, data) {
    if (!exact(track, ['kind', 'available', 'values'], ['reason'])) return false;
    if (!SIGNAL_KINDS.has(track.kind) || typeof track.available !== 'boolean') return false;
    if (track.available ? Object.hasOwn(track, 'reason') : (typeof track.reason !== 'string' || !track.reason)) return false;
    if (!Array.isArray(track.values) || track.values.length > 600) return false;
    // Buckets come in order, never overlap, start on the bucket grid of the window and span at
    // most one bucket (the last one may be cut short by the window end).
    let previousEnd = data.from_ms;
    return track.values.every((b) => {
        const ok = exact(b, ['from_ms', 'to_ms', 'value'])
            && isOffset(b.from_ms) && isOffset(b.to_ms) && b.from_ms < b.to_ms
            && b.from_ms >= previousEnd && b.to_ms <= data.to_ms
            && (b.from_ms - data.from_ms) % data.bucket_ms === 0 && b.to_ms - b.from_ms <= data.bucket_ms
            && typeof b.value === 'number' && Number.isFinite(b.value) && b.value >= 0
            && (track.kind !== 'speech' || b.value <= 1);
        if (ok) previousEnd = b.to_ms;
        return ok;
    });
}
function validSignals(data, object) {
    if (!exact(data, ['object_id', 'revision', 'from_ms', 'to_ms', 'bucket_ms', 'tracks'])) return false;
    if (data.object_id !== object || !isRevision(data.revision)) return false;
    if (!isOffset(data.from_ms) || !isOffset(data.to_ms) || data.to_ms <= data.from_ms) return false;
    if (!Number.isSafeInteger(data.bucket_ms) || data.bucket_ms < 1000) return false;
    if (!Array.isArray(data.tracks) || data.tracks.length > 3) return false;
    const kinds = data.tracks.map((t) => t && t.kind);
    return new Set(kinds).size === kinds.length && data.tracks.every((t) => validSignalTrack(t, data));
}
function signalsQuery(opts) {
    if (opts == null) opts = {};
    if (!record(opts)) throw new TypeError('signals needs an options object');
    // The abort signal goes in the second argument, as on every other method; a stray key here
    // (signal included) is refused instead of silently dropped.
    const stray = Object.keys(opts).find((key) => !['kinds', 'from', 'to', 'bucket_ms'].includes(key));
    if (stray !== undefined) throw new TypeError(stray === 'signal' ? 'signals takes { signal } as its second argument' : `signals does not take ${stray}`);
    const query = {};
    if (opts.kinds !== undefined) {
        const kinds = opts.kinds;
        if (!Array.isArray(kinds) || !kinds.length || new Set(kinds).size !== kinds.length
            || kinds.some((k) => typeof k !== 'string' || !SIGNAL_KINDS.has(k))) {
            throw new TypeError('signals.kinds must be a nonempty subset of speech, sound, markers');
        }
        query.kinds = kinds.join(',');
    }
    for (const name of ['from', 'to']) {
        if (opts[name] !== undefined) {
            if (!Number.isSafeInteger(opts[name]) || opts[name] < 0) throw new TypeError(`signals.${name} must be a nonnegative integer millisecond offset`);
            query[name] = opts[name];
        }
    }
    if (query.from !== undefined && query.to !== undefined && query.to <= query.from) throw new TypeError('signals.to must be greater than from');
    if (opts.bucket_ms !== undefined) {
        if (!Number.isSafeInteger(opts.bucket_ms) || opts.bucket_ms < 1000) throw new TypeError('signals.bucket_ms must be an integer of at least 1000');
        query.bucket_ms = opts.bucket_ms;
    }
    return query;
}
function markerInput(marker) {
    if (!record(marker)) throw new TypeError('marker needs { at_ms, kind }');
    if (Object.keys(marker).some((key) => key !== 'at_ms' && key !== 'kind')) throw new TypeError('marker body must be { at_ms, kind }');
    if (!isOffset(marker.at_ms)) throw new TypeError('marker.at_ms must be a nonnegative elapsed millisecond offset');
    if (!MARKER_KINDS.has(marker.kind)) throw new TypeError('marker.kind must be highlight, chapter or restart');
    return { at_ms: marker.at_ms, kind: marker.kind };
}
function readSetMarker(response, id, marker) {
    if (!response || (response.status !== 200 && response.status !== 201) || typeOf(response) !== 'application/json' || !record(response.data)) invalid(response, 'timeline marker result');
    const data = response.data;
    if (!exact(data, ['marker', 'created', 'revision']) || !isRevision(data.revision) || typeof data.created !== 'boolean'
        || !exact(data.marker, ['id', 'at_ms', 'kind'])
        || data.marker.id !== id || data.marker.at_ms !== marker.at_ms || data.marker.kind !== marker.kind) invalid(response, 'timeline marker result');
    return data;
}
function readRemoveMarker(response, id) {
    const data = readJson(response, 'timeline marker removal');
    if (!exact(data, ['marker_id', 'removed', 'revision']) || data.marker_id !== id || typeof data.removed !== 'boolean' || !isRevision(data.revision)) invalid(response, 'timeline marker removal');
    return data;
}
function readText(response, what, mediaType, prefix) {
    if (!response || response.status !== 200 || typeOf(response) !== mediaType || typeof response.data !== 'string' || !response.data.startsWith(prefix)) invalid(response, what);
    return response.data;
}

/** Canonical Media timeline snapshot, playback text and creator markers for one Media object. */
function createTimelineClient(client, sourceId) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createTimelineClient requires an OpenVibe client');
    const source = objectId(sourceId);
    const base = `/v1/timelines/${source}`;
    const call = (opts) => client.request({
        service: 'media', audience: 'openvibe.media', scope: READ, credentials: 'omit', redirect: 'manual', ...opts,
    });
    const get = async ({ signal } = {}) => {
        const response = await call({ path: base, signal });
        const data = readJson(response, 'timeline snapshot');
        if (!validSnapshot(data, source)) invalid(response, 'timeline snapshot');
        return data;
    };
    const markers = Object.freeze({
        /** Create or update one creator marker (highlight, chapter or restart) at an elapsed offset. */
        async set(id, marker, { signal } = {}) {
            const key = markerId(id);
            const body = markerInput(marker);
            // Marker writes emit timeline events, so never retry them; Media's marker authority needs the write scope.
            const response = await call({ method: 'PUT', path: `${base}/markers/${encodeURIComponent(key)}`, json: body,
                scope: WRITE, retries: 0, idempotencyKey: false, signal });
            return readSetMarker(response, key, body);
        },
        /** Remove one creator marker; removing a missing marker is idempotent. */
        async remove(id, { signal } = {}) {
            const key = markerId(id);
            const response = await call({ method: 'DELETE', path: `${base}/markers/${encodeURIComponent(key)}`,
                scope: WRITE, retries: 0, idempotencyKey: false, signal });
            return readRemoveMarker(response, key);
        },
    });
    return Object.freeze({
        objectId: source,
        /** The access-filtered canonical timeline snapshot (media.timeline@1). */
        get,
        /** Alias for get(). */
        snapshot: get,
        /** The watchable ranges and gaps with the live edge, projected from the validated snapshot. */
        async ranges({ signal } = {}) {
            const snap = await get({ signal });
            return {
                object_id: snap.object_id, revision: snap.revision, snapshot_at: snap.snapshot_at,
                started_at: snap.started_at, live_edge_at: snap.live_edge_at, live_edge_ms: snap.live_edge_ms,
                ranges: snap.ranges, gaps: snap.gaps,
            };
        },
        /** The stitched HLS playlist for this object (application/vnd.apple.mpegurl). */
        async hls({ signal } = {}) {
            const response = await call({ path: `${base}/hls.m3u8`, responseType: 'text', signal, headers: { Accept: 'application/vnd.apple.mpegurl' } });
            return readText(response, 'timeline playlist', 'application/vnd.apple.mpegurl', '#EXTM3U');
        },
        /** The public storyboard WebVTT for this object's seek previews (anonymous, no inherited credentials). */
        async storyboard({ signal } = {}) {
            const response = await call({ path: `${base}/storyboard.vtt`, responseType: 'text', signal,
                auth: false, credentials: 'omit', stripHeaders: ['authorization', 'cookie'], headers: { Accept: 'text/vtt' } });
            return readText(response, 'timeline storyboard', 'text/vtt', 'WEBVTT');
        },
        /** Creator marker writes (PUT/DELETE /v1/timelines/:objectId/markers/:markerId). */
        markers,
        /** Downsampled signal tracks (speech coverage, sound counts, marker counts) over an elapsed window. */
        async signals(opts = {}, { signal } = {}) {
            const response = await call({ path: `${base}/signals`, query: signalsQuery(opts), signal });
            const data = readJson(response, 'timeline signals');
            if (!validSignals(data, source)) invalid(response, 'timeline signals');
            return data;
        },
    });
}

module.exports = { createTimelineClient };
