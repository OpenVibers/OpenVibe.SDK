'use strict';

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const WRITE = 'media.timeline.clip.create';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const MARKER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const EVENT_ID = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const CURSOR = /^[A-Za-z0-9._~-]{8,512}$/;
const EVENT_KINDS = new Set(['part_boundary', 'gap', 'frame_scene', 'app', 'rundown_topic', 'speaker', 'raid', 'brb', 'health']);
const EVENT_SOURCES = new Set(['ingest', 'vision', 'rundown', 'chat', 'creator', 'media']);
const PROVENANCE = new Set(['declared', 'detected', 'confirmed']);
const GAP_REASONS = new Set(['restart', 'network', 'away', 'unknown']);
const HEALTH_STATES = new Set(['stabilized', 'degraded', 'recovered']);
const BOUNDARY_PAYLOAD = {
    device: ['phone', 'tablet', 'desktop', 'camera', 'robot', 'other', 'unknown'],
    orientation: ['portrait', 'landscape', 'square', 'unknown'],
    os_family: ['android', 'ios', 'windows', 'macos', 'linux', 'other', 'unknown'],
    client: ['studio', 'obs_rtmp', 'whip', 'cam', 'bot', 'link', 'unknown'],
    capture: ['front_camera', 'back_camera', 'screen', 'window', 'other', 'unknown'],
    network: ['wired', 'wifi', 'cellular', 'unknown'],
};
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
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
// Epoch milliseconds, a strict RFC 3339 instant, or a Date — canonicalised to epoch ms for the
// /at query. Calendar overflow (2026-02-30) is refused here instead of rolling over.
function wallMsOf(value) {
    if (value instanceof Date) {
        const ms = value.getTime();
        if (Number.isFinite(ms) && ms >= 0) return ms;
    } else if (typeof value === 'number') {
        if (isOffset(value)) return value;
    } else if (typeof value === 'string') {
        const m = RFC3339.exec(value);
        if (m) {
            const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
            const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
            const off = /([+-])(\d{2}):(\d{2})/.exec(m[8]);
            if (mo >= 1 && mo <= 12 && d >= 1 && d <= MONTH_DAYS[mo - 1] + (mo === 2 && leap ? 1 : 0)
                && Number(m[4]) <= 23 && Number(m[5]) <= 59 && Number(m[6]) <= 59
                && (!off || (Number(off[2]) <= 23 && Number(off[3]) <= 59))) {
                const ms = Date.parse(value);
                if (Number.isFinite(ms) && ms >= 0) return ms;
            }
        }
    }
    throw new TypeError('at time must be epoch milliseconds, an RFC 3339 instant, or a Date');
}
function validAtResult(data, object, wallMs) {
    if (!exact(data, ['object_id', 'at', 'elapsed_ms', 'in_gap', 'range', 'revision'])
        || data.object_id !== object || !isIso(data.at) || Date.parse(data.at) !== wallMs
        || typeof data.in_gap !== 'boolean'
        || !(data.revision === null || isRevision(data.revision))) return false;
    if (data.elapsed_ms === null || data.range === null) return data.elapsed_ms === null && data.range === null;
    if (!(data.in_gap === false && isOffset(data.elapsed_ms) && record(data.range)
        && exact(data.range, ['from_ms', 'to_ms', 'from', 'to'])
        && isOffset(data.range.from_ms) && isOffset(data.range.to_ms) && data.range.from_ms < data.range.to_ms
        && data.elapsed_ms >= data.range.from_ms && data.elapsed_ms <= data.range.to_ms
        && isIso(data.range.from) && isIso(data.range.to))) return false;
    // A located answer is one calibrated group: the asked instant lies inside its wall span and sits
    // exactly as far from the wall start as elapsed_ms does from from_ms. Media rounds the elapsed and
    // the wall ends of a group from ticks separately, so the wall span can be a millisecond longer and
    // the last wall millisecond then lands on to_ms itself; only the offset is bound, not the lengths.
    const wallFrom = Date.parse(data.range.from), wallTo = Date.parse(data.range.to);
    return wallFrom < wallTo && wallMs >= wallFrom && wallMs < wallTo
        && data.elapsed_ms - data.range.from_ms === wallMs - wallFrom;
}
function validMarker(m) {
    return exact(m, ['id', 'at_ms', 'kind'], ['at'])
        && typeof m.id === 'string' && MARKER_ID.test(m.id)
        && isOffset(m.at_ms)
        && MARKER_KINDS.has(m.kind)
        && (!Object.hasOwn(m, 'at') || isIso(m.at));
}
const stringLen = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;
function validPlayback(p, gapOnly) {
    if (!record(p)) return false;
    if (gapOnly) return exact(p, ['state']) && p.state === 'gap';
    return (exact(p, ['state', 'at_ms']) && p.state === 'playable' && isOffset(p.at_ms))
        || (exact(p, ['state']) && (p.state === 'gap' || p.state === 'unavailable'));
}
function validEventPayload(kind, p) {
    if (!record(p)) return false;
    switch (kind) {
        case 'part_boundary': return Object.keys(p).every((k) => Object.hasOwn(BOUNDARY_PAYLOAD, k) && BOUNDARY_PAYLOAD[k].includes(p[k]));
        case 'gap': return exact(p, ['to_ms', 'reason']) && isOffset(p.to_ms) && GAP_REASONS.has(p.reason);
        case 'frame_scene': return exact(p, ['frame_id', 'score']) && MARKER_ID.test(p.frame_id)
            && typeof p.score === 'number' && p.score >= 0 && p.score <= 1;
        case 'app': return exact(p, ['kind', 'label']) && (p.kind === 'app' || p.kind === 'game') && stringLen(p.label, 1, 80);
        case 'rundown_topic': return exact(p, ['label']) && stringLen(p.label, 1, 100);
        case 'speaker': return exact(p, ['ordinal'], ['label']) && Number.isSafeInteger(p.ordinal) && p.ordinal >= 1 && p.ordinal <= 128
            && (!Object.hasOwn(p, 'label') || stringLen(p.label, 1, 80));
        case 'raid': return exact(p, ['count']) && Number.isSafeInteger(p.count) && p.count >= 1 && p.count <= 1000000;
        case 'brb': return exact(p, ['state']) && (p.state === 'start' || p.state === 'end');
        case 'health': return exact(p, ['state']) && HEALTH_STATES.has(p.state);
        default: return false;
    }
}
function validEvent(e, object) {
    return exact(e, ['event_id', 'object_id', 'revision', 'source', 'at_ms', 'playback', 'provenance', 'kind', 'payload'], ['part_id', 'at'])
        && EVENT_ID.test(e.event_id) && e.object_id === object && isRevision(e.revision)
        && exact(e.source, ['kind', 'event_id']) && EVENT_SOURCES.has(e.source.kind) && MARKER_ID.test(e.source.event_id)
        && (!Object.hasOwn(e, 'part_id') || MARKER_ID.test(e.part_id))
        && isOffset(e.at_ms) && (!Object.hasOwn(e, 'at') || isIso(e.at))
        && EVENT_KINDS.has(e.kind) && PROVENANCE.has(e.provenance)
        && validPlayback(e.playback, e.kind === 'gap')
        && validEventPayload(e.kind, e.payload);
}
function validEventPage(data, object) {
    return exact(data, ['object_id', 'head_revision', 'events', 'next_cursor'])
        && data.object_id === object && isRevision(data.head_revision)
        && Array.isArray(data.events) && data.events.length <= 100
        && (data.next_cursor === null || (typeof data.next_cursor === 'string' && CURSOR.test(data.next_cursor)))
        && data.events.every((e) => validEvent(e, object));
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
const SEARCH_KINDS = new Set(['transcript', 'sound', 'markers']);
const SEARCH_MAX_SPAN_MS = 30 * 24 * 60 * 60 * 1000;
const SEARCH_OPTIONS = new Set(['q', 'kinds', 'from', 'to', 'limit']);
const BROKEN_TEXT = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function searchQuery(opts) {
    if (!record(opts)) throw new TypeError('search needs an options object with q');
    // A misplaced signal would never abort, and a misspelt bound (from_ms) would widen the search: refuse both.
    for (const key of Object.keys(opts)) {
        if (key === 'signal') throw new TypeError('search takes its abort signal in the second argument: search(query, { signal })');
        if (!SEARCH_OPTIONS.has(key)) throw new TypeError(`search does not take ${key}; it takes q, kinds, from, to and limit`);
    }
    const q = typeof opts.q === 'string' ? opts.q.trim() : '';
    if (!q || q.length > 120) throw new TypeError('search.q must be 1..120 characters');
    // A lone surrogate (text cut inside an emoji) is sent as U+FFFD, so Media's answer would name another query.
    if (BROKEN_TEXT.test(q)) throw new TypeError('search.q must be whole characters (it holds half of one)');
    const query = { q };
    if (opts.kinds !== undefined) {
        const kinds = opts.kinds;
        if (!Array.isArray(kinds) || !kinds.length || new Set(kinds).size !== kinds.length
            || kinds.some((k) => typeof k !== 'string' || !SEARCH_KINDS.has(k))) {
            throw new TypeError('search.kinds must be a nonempty subset of transcript, sound, markers');
        }
        query.kinds = kinds.join(',');
    }
    for (const name of ['from', 'to']) {
        if (opts[name] !== undefined) {
            if (!Number.isSafeInteger(opts[name]) || opts[name] < 0) throw new TypeError(`search.${name} must be a nonnegative integer millisecond offset`);
            query[name] = opts[name];
        }
    }
    if (query.from !== undefined && query.to !== undefined && query.to <= query.from) throw new TypeError('search.to must be greater than from');
    // Media measures a window with only `to` from 0, as the answer's from_ms will be.
    if (query.to !== undefined && query.to - (query.from ?? 0) > SEARCH_MAX_SPAN_MS) throw new TypeError('search range must be at most 30 days');
    if (opts.limit !== undefined) {
        if (!Number.isSafeInteger(opts.limit) || opts.limit < 1 || opts.limit > 50) throw new TypeError('search.limit must be an integer between 1 and 50');
        query.limit = opts.limit;
    }
    return query;
}
function validSearchTrack(track) {
    if (!record(track) || !exact(track, ['available'], ['reason']) || typeof track.available !== 'boolean') return false;
    return track.available || (typeof track.reason === 'string' && track.reason.length > 0);
}
// A span match (transcript, sound) starts in [from_ms, to_ms) and ends after from_ms, at or after its start
// and at most to_ms; a marker is one instant in [from_ms, to_ms). Media clips spans to the window, so
// anything outside it is not this answer. A span may be empty: Media keeps a segment whose start equals
// its end (or that rounds to one millisecond), and it matches like any other.
function validSearchMatch(match, fromMs, toMs) {
    if (!record(match) || !isOffset(match.at_ms) || match.at_ms < fromMs || match.at_ms >= toMs) return false;
    const span = () => isOffset(match.end_ms) && match.at_ms <= match.end_ms && match.end_ms > fromMs && match.end_ms <= toMs;
    if (match.kind === 'transcript') return exact(match, ['kind', 'at_ms', 'end_ms', 'text'])
        && span() && typeof match.text === 'string' && match.text.length <= 160;
    if (match.kind === 'sound') return exact(match, ['kind', 'at_ms', 'end_ms', 'label'])
        && span() && typeof match.label === 'string' && match.label.length <= 160;
    if (match.kind === 'marker') return exact(match, ['kind', 'at_ms', 'marker_kind'], ['label', 'title'])
        && (match.marker_kind === null || typeof match.marker_kind === 'string')
        && (match.label === undefined || (typeof match.label === 'string' && match.label.length <= 160))
        && (match.title === undefined || (typeof match.title === 'string' && match.title.length <= 160));
    return false;
}
const SEARCH_MATCH_KIND = { transcript: 'transcript', sound: 'sound', marker: 'markers' };
// The answer must be for the asked search: its window starts at the asked from (0 when unset), ends
// at the asked to when one was given, spans at most 30 days, and holds at most the asked limit of
// matches, of asked kinds only, in time order. A stale or reused answer fails one of these.
function validSearch(data, object, query) {
    if (!exact(data, ['object_id', 'revision', 'query', 'from_ms', 'to_ms', 'tracks', 'matches', 'truncated'])) return false;
    if (data.object_id !== object || !isRevision(data.revision) || data.query !== query.q) return false;
    if (!isOffset(data.from_ms) || !isOffset(data.to_ms) || data.to_ms < data.from_ms) return false;
    if (data.from_ms !== (query.from ?? 0) || (query.to !== undefined && data.to_ms !== query.to)) return false;
    if (data.to_ms - data.from_ms > SEARCH_MAX_SPAN_MS) return false;
    const limit = query.limit ?? 20;
    const kinds = query.kinds === undefined ? SEARCH_KINDS : new Set(query.kinds.split(','));
    if (typeof data.truncated !== 'boolean' || !Array.isArray(data.matches) || data.matches.length > limit
        || (data.truncated && data.matches.length !== limit)) return false;
    if (!record(data.tracks) || !exact(data.tracks, ['transcript', 'sound', 'markers'])) return false;
    let previousAt = -1;
    for (const match of data.matches) {
        if (!validSearchMatch(match, data.from_ms, data.to_ms) || !kinds.has(SEARCH_MATCH_KIND[match.kind])
            || match.at_ms < previousAt) return false;
        previousAt = match.at_ms;
    }
    return !!data.tracks.transcript && validSearchTrack(data.tracks.transcript)
        && validSearchTrack(data.tracks.sound) && validSearchTrack(data.tracks.markers)
        && data.tracks.markers.available === true;
}
// media.timeline-signals-query@1 and media.timeline-signals@1 (OpenVibe.Contracts, docs/media-timeline.md
// "Signal tracks"): chart-sized buckets of speech coverage, sound counts and marker counts.
const SIGNAL_KINDS = ['speech', 'sound', 'markers'];
const SIGNAL_REASONS = new Set(['transcript_disabled', 'transcript_missing', 'transcript_unavailable']);
const SIGNAL_MAX_BUCKET_MS = 2_592_000_000;
const SIGNAL_MAX_BUCKETS = 600;
function signalsQuery(opts) {
    if (opts == null) opts = {};
    if (!record(opts)) throw new TypeError('signals needs an options object');
    // The wire names are the contract's; the abort signal goes in the second argument. A stray key
    // (from/to, signal) is refused instead of dropped, since Media would refuse it or ignore the abort.
    const stray = Object.keys(opts).find((key) => !['kinds', 'from_ms', 'to_ms', 'bucket_ms'].includes(key));
    if (stray === 'signal') throw new TypeError('signals takes { signal } as its second argument');
    if (stray === 'from' || stray === 'to') throw new TypeError(`signals takes ${stray}_ms, not ${stray}`);
    if (stray !== undefined) throw new TypeError(`signals does not take ${stray}`);
    const query = {};
    if (opts.kinds !== undefined) {
        const kinds = opts.kinds;
        if (!Array.isArray(kinds) || !kinds.length || new Set(kinds).size !== kinds.length
            || kinds.some((k) => !SIGNAL_KINDS.includes(k))) {
            throw new TypeError('signals.kinds must be a nonempty subset of speech, sound, markers');
        }
        query.kinds = kinds.join(',');
    }
    for (const name of ['from_ms', 'to_ms']) {
        if (opts[name] !== undefined) {
            if (!isOffset(opts[name])) throw new TypeError(`signals.${name} must be a nonnegative integer millisecond offset`);
            query[name] = opts[name];
        }
    }
    if (query.to_ms === 0) throw new TypeError('signals.to_ms must be at least 1');
    if (opts.bucket_ms !== undefined) {
        if (!Number.isSafeInteger(opts.bucket_ms) || opts.bucket_ms < 1000 || opts.bucket_ms > SIGNAL_MAX_BUCKET_MS) {
            throw new TypeError('signals.bucket_ms must be an integer from 1000 to 30 days');
        }
        query.bucket_ms = opts.bucket_ms;
    }
    // An absent from_ms is 0 (the contract's default, and what validSignals expects back), so to_ms alone
    // still bounds the window.
    if (query.to_ms !== undefined) {
        const span = query.to_ms - (query.from_ms ?? 0);
        if (span <= 0) throw new TypeError('signals.to_ms must be greater than from_ms');
        if (span > SEARCH_MAX_SPAN_MS) throw new TypeError('signals window must be at most 30 days');
        if (query.bucket_ms !== undefined && Math.ceil(span / query.bucket_ms) > SIGNAL_MAX_BUCKETS) {
            throw new TypeError('signals window must be at most 600 buckets');
        }
    }
    return query;
}
// A bucket starts on the bucket_ms grid from from_ms, after the previous one, and is bucket_ms wide
// unless it is cut by the window end. Speech is a covered fraction; sound and markers are counts.
function validSignalBuckets(values, kind, data) {
    if (!Array.isArray(values) || values.length > SIGNAL_MAX_BUCKETS) return false;
    let previousEnd = data.from_ms;
    for (const b of values) {
        if (!exact(b, ['from_ms', 'to_ms', 'value']) || !isOffset(b.from_ms) || b.from_ms < previousEnd
            || (b.from_ms - data.from_ms) % data.bucket_ms !== 0 || b.from_ms >= data.to_ms
            || b.to_ms !== Math.min(b.from_ms + data.bucket_ms, data.to_ms)) return false;
        if (kind === 'speech' ? !(typeof b.value === 'number' && b.value >= 0 && b.value <= 1) : !isOffset(b.value)) return false;
        previousEnd = b.to_ms;
    }
    return true;
}
// An unavailable track is a speech or sound track with a named reason and no buckets: never invented
// zeroes, and never a markers track, which always comes from the snapshot. An available track has no reason.
function validSignalTrack(track, data) {
    if (!record(track) || !SIGNAL_KINDS.includes(track.kind)) return false;
    if (track.available === false) {
        return exact(track, ['kind', 'available', 'reason', 'values']) && track.kind !== 'markers'
            && SIGNAL_REASONS.has(track.reason) && Array.isArray(track.values) && track.values.length === 0;
    }
    return track.available === true && exact(track, ['kind', 'available', 'values'])
        && validSignalBuckets(track.values, track.kind, data);
}
// The answer must be for the asked window and bucket width, with one track at most per asked kind.
function validSignals(data, object, query) {
    if (!exact(data, ['object_id', 'revision', 'from_ms', 'to_ms', 'bucket_ms', 'tracks'])) return false;
    if (data.object_id !== object || !isRevision(data.revision)) return false;
    if (!isOffset(data.from_ms) || !isOffset(data.to_ms) || data.to_ms <= data.from_ms
        || data.to_ms - data.from_ms > SEARCH_MAX_SPAN_MS) return false;
    if (!Number.isSafeInteger(data.bucket_ms) || data.bucket_ms < 1000 || data.bucket_ms > SIGNAL_MAX_BUCKET_MS) return false;
    if (data.from_ms !== (query.from_ms ?? 0) || (query.to_ms !== undefined && data.to_ms !== query.to_ms)
        || (query.bucket_ms !== undefined && data.bucket_ms !== query.bucket_ms)) return false;
    const asked = query.kinds === undefined ? SIGNAL_KINDS : query.kinds.split(',');
    if (!Array.isArray(data.tracks) || data.tracks.length > asked.length) return false;
    const kinds = data.tracks.map((t) => record(t) && t.kind);
    return new Set(kinds).size === kinds.length && kinds.every((k) => asked.includes(k))
        && data.tracks.every((t) => validSignalTrack(t, data));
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
        /** Verified timeline events page in commit order (media.timeline-event-list@1); cursor-paged. */
        async events({ limit, cursor, signal } = {}) {
            if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
                throw new TypeError('events limit must be an integer between 1 and 100');
            }
            if (cursor !== undefined && (typeof cursor !== 'string' || !CURSOR.test(cursor))) {
                throw new TypeError('events cursor must match [A-Za-z0-9._~-]{8,512}');
            }
            const query = {};
            if (limit !== undefined) query.limit = String(limit);
            if (cursor !== undefined) query.cursor = cursor;
            const response = await call({ path: `${base}/events`, query, signal });
            const data = readJson(response, 'timeline events');
            if (!validEventPage(data, source)) invalid(response, 'timeline events');
            return data;
        },
        /** The elapsed position of one wall-clock instant: inside a verified range, in a gap, or outside the anchored span. */
        async at(time, { signal } = {}) {
            const wallMs = wallMsOf(time);
            const response = await call({ path: `${base}/at`, query: { at: wallMs }, signal });
            const data = readJson(response, 'timeline at result');
            if (!validAtResult(data, source, wallMs)) invalid(response, 'timeline at result');
            return data;
        },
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
        /** Consent-aware search over the object's transcript text, sound events and timeline markers. */
        async search(opts = {}, { signal } = {}) {
            const query = searchQuery(opts);
            const response = await call({ path: `${base}/search`, query, signal });
            const data = readJson(response, 'timeline search');
            if (!validSearch(data, source, query)) invalid(response, 'timeline search');
            return data;
        },
        /** Chart-sized signal buckets (speech coverage, sound and marker counts) over an elapsed window (media.timeline-signals@1). */
        async signals(opts = {}, { signal } = {}) {
            const query = signalsQuery(opts);
            const response = await call({ path: `${base}/signals`, query, signal });
            const data = readJson(response, 'timeline signals');
            if (!validSignals(data, source, query)) invalid(response, 'timeline signals');
            return data;
        },
    });
}

module.exports = { createTimelineClient };
