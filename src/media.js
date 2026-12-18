'use strict';
/**
 * openvibe-sdk/media: OpenVibe.Media files (Media API v1, /api/v1/:app/files), public URL helpers, and
 * createObjectsClient() for the object API v2 (/api/v2/:app/objects: single and multipart uploads,
 * signed links, jobs), see ./objects.js.
 *
 * Credentials: the app's API key (Authorization: Bearer <app key>, server side only; it is a
 * secret), a Network service token for the app's namespace, or a developer app token on its
 * project's tenant (`app` = the project id, prj_…). Tokens need media.object.upload to upload and
 * delete, media.object.read to list and get. Media refuses a user JWT here: a browser uploads
 * through its own app server, which names the user with X-OV-User-Id (the `actingUserId` option).
 * Browser-safe code (FormData/Blob), but the credentials it needs belong on a server.
 * The upload facade lives at openvibe-sdk/media-upload so this frozen module keeps its names.
 *
 * Sandbox app tokens land in the project's sandbox tenant (`<prj_…>-sandbox`, shown as `app_id`),
 * whose files are never served publicly: Media answers them with `sandbox: true`, a signed,
 * expiring `url` and `url_expires_at`. The client adds `signed_url` (that URL) and sets
 * `public_url` to null for them; other files get `public_url` (the absolute `url`).
 */
const { isOpenVibeError } = require('./core/errors');
const { paginate, offsetPager } = require('./core/paginate');
const { createObjectsClient } = require('./objects');

const DEFAULT_PUBLIC_ORIGIN = 'https://openvibe.media';
const enc = encodeURIComponent;

/** Absolute public URLs for Media objects (no auth unless the item is private). */
function mediaUrls(origin = DEFAULT_PUBLIC_ORIGIN) {
    const o = String(origin).replace(/\/+$/, '');
    return {
        origin: o,
        file: (key) => `${o}/f/${enc(key)}`,
        vod: (id) => `${o}/v/${enc(id)}`,
        clip: (id) => `${o}/c/${enc(id)}`,
        thumbnail: (name) => `${o}/t/${enc(name)}`,
        paste: (slug) => `${o}/p/${enc(slug)}`,
        pasteRaw: (slug) => `${o}/p/${enc(slug)}/raw`,
        pasteScreenshot: (slug) => `${o}/p/${enc(slug)}/screenshot`,
        vodTranscript: (id) => `${o}/v/${enc(id)}/transcript.json`,
        liveTranscript: (sel, { limit, app } = {}) => withQuery(`${o}/live/${enc(sel)}/transcript.json`, { limit, app }),
        liveFrame: (sel, { width, app, format } = {}) => withQuery(`${o}/live/${enc(sel)}/frame.jpg`, { w: width, app, format }),
        /** Make a Media-relative path (e.g. an upload's `/f/<key>`) absolute. */
        absolute: (path) => (/^https?:\/\//.test(path) ? path : `${o}${String(path).startsWith('/') ? '' : '/'}${path}`),
    };
}

function withQuery(u, q) {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)])).toString();
    return qs ? `${u}?${qs}` : u;
}

function toBlob(file, contentType) {
    if (typeof Blob !== 'undefined' && file instanceof Blob) return file;
    if (typeof file === 'string' || file instanceof ArrayBuffer || ArrayBuffer.isView(file)) {
        return new Blob([file], contentType ? { type: contentType } : undefined);
    }
    throw new TypeError('upload: pass a Blob/File, ArrayBuffer, typed array (Buffer) or string');
}

function finiteNumber(value) {
    if (value == null || value === '' || typeof value === 'boolean') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** One part in milliseconds, or null when its required time fields are missing/invalid (null is never zero). */
function partTimesMs(part) {
    if (!part || typeof part !== 'object') return null;
    const msShape = Object.prototype.hasOwnProperty.call(part, 'start_ms')
        || Object.prototype.hasOwnProperty.call(part, 'duration_ms')
        || Object.prototype.hasOwnProperty.call(part, 'stream_offset_ms');
    const scale = msShape ? 1 : 1000;
    const start = finiteNumber(msShape ? part.start_ms : part.start_sec);
    const duration = finiteNumber(msShape ? part.duration_ms : part.duration_sec);
    if (start === null || duration === null || start < 0 || duration < 0) return null;
    const rawOffset = msShape ? part.stream_offset_ms : part.stream_offset_sec;
    const offsetValue = rawOffset == null ? null : finiteNumber(rawOffset);
    if (rawOffset != null && offsetValue === null) return null;
    return { start: start * scale, duration: duration * scale, offset: offsetValue == null ? null : offsetValue * scale };
}

/**
 * Stream-time milliseconds → recording-time milliseconds, or null outside the half-open valid parts
 * ([stream_offset_ms, stream_offset_ms + duration_ms)) and when the stream offset is unknown. `parts` are Media
 * recording parts (`start_ms`, `duration_ms`, `stream_offset_ms`) or Live's seconds-shaped parts
 * (`start_sec`, `duration_sec`, `stream_offset_sec`).
 */
function toRecordingTime(parts, streamMs) {
    const s = finiteNumber(streamMs);
    if (s === null) return null;
    for (const raw of parts || []) {
        const p = partTimesMs(raw);
        if (!p || p.offset === null || p.duration <= 0) continue;
        if (s >= p.offset && s < p.offset + p.duration) return p.start + (s - p.offset);
    }
    return null;
}

/**
 * Recording-time milliseconds → stream-time milliseconds, using the same half-open part intervals as
 * toRecordingTime; null outside valid parts or when the stream offset is unknown.
 */
function toStreamTime(parts, recordingMs) {
    const t = finiteNumber(recordingMs);
    if (t === null) return null;
    for (const raw of parts || []) {
        const p = partTimesMs(raw);
        if (!p || p.offset === null || p.duration <= 0) continue;
        if (t >= p.start && t < p.start + p.duration) return p.offset + (t - p.start);
    }
    return null;
}

function positiveUserId(value, context) {
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${context}: acting/user id must be a positive integer`);
        return String(value);
    }
    if (typeof value === 'string') {
        const raw = value.trim();
        if (!/^[1-9][0-9]{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
            throw new TypeError(`${context}: acting/user id must be a positive integer`);
        }
        return String(Number(raw));
    }
    throw new TypeError(`${context}: acting/user id must be a positive integer`);
}

/** The effective acting user: per-call (when provided; undefined still means the client default) or the client's. */
function effectiveActor(perCall, configured, context) {
    const has = !!perCall && Object.prototype.hasOwnProperty.call(perCall, 'actingUserId');
    const raw = has && perCall.actingUserId !== undefined ? perCall.actingUserId : configured;
    return raw == null ? null : positiveUserId(raw, context);
}

function createMediaClient(client, { app, apiKey, actingUserId, baseUrl, publicOrigin } = {}) {
    if (!app) throw new TypeError('createMediaClient: app (the tenant id, e.g. "live") is required');
    if (actingUserId != null) positiveUserId(actingUserId, 'createMediaClient');
    const base = `/api/v1/${enc(app)}`;
    const urls = mediaUrls(publicOrigin || DEFAULT_PUBLIC_ORIGIN);
    const call = (opts, perCall = {}) => {
        const headers = { ...opts.headers };
        const acting = effectiveActor(perCall, actingUserId, 'media request');
        if (acting != null) headers['X-OV-User-Id'] = acting;
        return client.json({ service: 'media', baseUrl, audience: 'openvibe.media', ...(apiKey ? { token: apiKey } : {}), ...opts, headers });
    };
    const orNull = (p) => p.catch((err) => { if (isOpenVibeError(err) && err.status === 404) return null; throw err; });
    const withPublic = (meta) => {
        if (!meta || !meta.url) return meta;
        if (meta.sandbox) return { ...meta, public_url: null, signed_url: urls.absolute(meta.url) };
        return { ...meta, public_url: urls.absolute(meta.url) };
    };

    const files = {
        /**
         * Multipart upload (field `file`) -> { key, url, public_url, size, mime, sha256, … }
         * (sandbox files: { sandbox: true, url, url_expires_at, signed_url, public_url: null, … }).
         * Keys are content-addressed, so a repeat upload is deduplicated; retries are safe.
         */
        async upload(file, { filename, contentType, userId, actingUserId: acting, signal } = {}) {
            const blob = toBlob(file, contentType);
            const form = new FormData();
            if (userId != null) form.append('user_id', String(userId));
            form.append('file', blob, filename || (file && file.name) || 'file');
            return withPublic(await call({ method: 'POST', path: `${base}/files`, form, idempotent: true, signal }, { actingUserId: acting }));
        },
        /** { files, used_bytes, quota_bytes, limit, offset } */
        async list({ limit, offset } = {}) {
            const out = await call({ path: `${base}/files`, query: { limit, offset } });
            return { ...out, files: (out.files || []).map(withPublic) };
        },
        /** Async iterator over every file of the app. */
        iterate({ pageSize = 100 } = {}) {
            return paginate(offsetPager(async (offset, limit) => ({ items: (await files.list({ limit, offset })).files }), { limit: pageSize }), { cursor: 0 });
        },
        get: async (key) => withPublic(await orNull(call({ path: `${base}/files/${enc(key)}` }))),
        /** true when deleted, false when there was no such file. */
        async delete(key, { actingUserId: acting } = {}) {
            try { await call({ method: 'DELETE', path: `${base}/files/${enc(key)}` }, { actingUserId: acting }); return true; } catch (err) {
                if (isOpenVibeError(err) && err.status === 404) return false;
                throw err;
            }
        },
    };

    // ── Recordings (docs/recordings.md in OpenVibe.Media) ────────────────────────────────
    // One video over a stream's parts. Media groups the parts under the app's key; `get`/`close` accept either the
    // recording object id (med_…) or { key } / the key string; `clip` cuts by recording time (across a join too).
    const encKey = (v) => enc(String(v));
    function recordingPath(ref) {
        if (ref && typeof ref === 'object') {
            if (ref.id != null) return `/recordings/object/${encKey(ref.id)}`;
            if (ref.key != null) return `/recordings/${encKey(ref.key)}`;
        }
        if (typeof ref === 'string' && /^med_/.test(ref)) return `/recordings/object/${encKey(ref)}`;
        if (typeof ref === 'string' || typeof ref === 'number') return `/recordings/${encKey(ref)}`;
        throw new TypeError('recordings: pass a recording object id, a key or { id } / { key }');
    }
    function requireAppAuthority(method, opts) {
        if (opts && Object.prototype.hasOwnProperty.call(opts, 'actingUserId')) {
            throw new TypeError(`${method}: Media accepts app authority only; an acting user is not supported here`);
        }
        if (actingUserId != null) {
            throw new TypeError(`${method}: Media accepts app authority only; an acting user is not supported here`);
        }
    }
    async function recordingKeyOf(ref, { actingUserId: acting, signal } = {}) {
        if (ref && typeof ref === 'object' && ref.key != null && ref.id == null) return String(ref.key);
        if (typeof ref === 'string' && !/^med_/.test(ref)) return ref;
        if (typeof ref === 'number') return String(ref);
        const rec = await orNull(call({ path: `${base}${recordingPath(ref)}`, ...(signal ? { signal } : {}) }, { actingUserId: acting }));
        return rec && rec.key != null ? String(rec.key) : null;
    }
    const recordings = {
        /** A recording by med_ object id or key: { id, key, state, duration_ms, vod_id, parts[], … } or null. */
        get: async (ref, { actingUserId: acting, signal } = {}) => await orNull(call({
            path: `${base}${recordingPath(ref)}`, ...(signal ? { signal } : {}),
        }, { actingUserId: acting })),
        /**
         * PUT /recordings/:key with parts [{ vod_id, gap_before_ms?, stream_offset_ms? }], title?, state?.
         * Returns the recording, or null when fewer than two parts were given. App authority only on Media.
         */
        async put(key, { parts = [], title, state, ...rest } = {}, opts = {}) {
            requireAppAuthority('recordings.put', opts);
            const { signal } = opts;
            const out = await call({
                method: 'PUT', path: `${base}/recordings/${encKey(key)}`,
                json: { parts, ...(title !== undefined ? { title } : {}), ...(state !== undefined ? { state } : {}), ...rest },
                ...(signal ? { signal } : {}),
            }, { actingUserId: null });
            return out && out.recording !== undefined ? out.recording : out;
        },
        /** Close the recording (no more parts): the closed recording, or null when the key has none. App authority only. */
        async close(ref, opts = {}) {
            requireAppAuthority('recordings.close', opts);
            const { signal } = opts;
            const key = await recordingKeyOf(ref, { actingUserId: null, signal });
            if (key == null) return null;
            return await orNull(call({ method: 'POST', path: `${base}/recordings/${encKey(key)}/close`, ...(signal ? { signal } : {}) }, { actingUserId: null }));
        },
        /**
         * Cut a clip over a recording by recording time, across joins too.
         * `startMs`/`endMs` (or `start_ms`/`end_ms`) are milliseconds; `start`/`end` are seconds. The Media v1 clips
         * endpoint receives seconds with recording_time: 1. Returns the new clip (or { id, status, job_id }).
         * `materialize` is not accepted: Media creates a virtual recording clip on this path.
         */
        async clip(ref, { startMs, endMs, start_ms, end_ms, start, end, title, description, userId, visibility, autoGenerated, materialize, signal, actingUserId: acting } = {}) {
            if (materialize) throw new TypeError('recordings.clip: materialize is not supported for recording clips; Media creates a virtual clip');
            const effective = effectiveActor({ actingUserId: acting }, actingUserId, 'recordings.clip');
            let attributedUser = null;
            if (userId !== undefined) {
                attributedUser = positiveUserId(userId, 'recordings.clip userId');
                if (effective != null && attributedUser !== effective) {
                    throw new TypeError('recordings.clip: userId must match the effective acting user');
                }
            }
            const rec = await recordings.get(ref, { actingUserId: acting, signal });
            if (!rec || rec.vod_id == null) return null;
            const fromMs = finiteNumber(startMs) ?? finiteNumber(start_ms) ?? (start !== undefined ? (finiteNumber(start) === null ? null : finiteNumber(start) * 1000) : null);
            const toMs = finiteNumber(endMs) ?? finiteNumber(end_ms) ?? (end !== undefined ? (finiteNumber(end) === null ? null : finiteNumber(end) * 1000) : null);
            if (fromMs === null || toMs === null || fromMs < 0 || toMs <= fromMs) {
                throw new TypeError('recordings.clip: pass startMs/endMs (milliseconds) or start/end (seconds) with end after start');
            }
            const durationMs = finiteNumber(rec.duration_ms);
            if (durationMs !== null && toMs > durationMs) {
                throw new TypeError('recordings.clip: end must not pass the recording duration');
            }
            const body = {
                vod_id: Number(rec.vod_id), recording_time: 1, start_s: fromMs / 1000, end_s: toMs / 1000,
                ...(title !== undefined ? { title } : {}), ...(description !== undefined ? { description } : {}),
                ...(attributedUser != null ? { user_id: Number(attributedUser) } : {}), ...(visibility !== undefined ? { visibility } : {}),
                ...(autoGenerated ? { auto_generated: 1 } : {}),
            };
            return await call({ method: 'POST', path: `${base}/clips`, json: body, ...(signal ? { signal } : {}) }, { actingUserId: acting });
        },
        toRecordingTime, toStreamTime,
    };

    return { app, files, recordings, urls, upload: files.upload };
}

module.exports = { createMediaClient, createObjectsClient, mediaUrls, DEFAULT_PUBLIC_ORIGIN };
