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

function partTimesMs(part) {
    if (!part || typeof part !== 'object') return null;
    if (part.start_ms != null || part.duration_ms != null || part.stream_offset_ms != null) {
        return {
            start: Number(part.start_ms) || 0, duration: Math.max(0, Number(part.duration_ms) || 0),
            offset: part.stream_offset_ms == null || !Number.isFinite(Number(part.stream_offset_ms)) ? null : Number(part.stream_offset_ms),
        };
    }
    if (part.start_sec != null || part.duration_sec != null || part.stream_offset_sec != null) {
        return {
            start: (Number(part.start_sec) || 0) * 1000, duration: Math.max(0, (Number(part.duration_sec) || 0) * 1000),
            offset: part.stream_offset_sec == null || !Number.isFinite(Number(part.stream_offset_sec)) ? null : Number(part.stream_offset_sec) * 1000,
        };
    }
    return null;
}

/**
 * Stream-time milliseconds → recording-time milliseconds, or null when the moment falls in a gap / has no known
 * stream offset. `parts` are Media recording parts (`start_ms`, `duration_ms`, `stream_offset_ms`) or Live's
 * seconds-shaped parts (`start_sec`, `duration_sec`, `stream_offset_sec`).
 */
function toRecordingTime(parts, streamMs) {
    const s = Number(streamMs);
    if (!Number.isFinite(s)) return null;
    for (const raw of parts || []) {
        const p = partTimesMs(raw);
        if (!p || p.offset == null || p.duration <= 0) continue;
        if (s >= p.offset && s <= p.offset + p.duration) return Math.round((p.start + s - p.offset) * 1000) / 1000;
    }
    return null;
}

/** Recording-time milliseconds → stream-time milliseconds (the part's place in the stream, else null). */
function toStreamTime(parts, recordingMs) {
    const t = Number(recordingMs);
    if (!Number.isFinite(t)) return null;
    const list = (parts || []).map(partTimesMs).filter(Boolean);
    if (!list.length) return null;
    const p = list.find((x) => t >= x.start && t < x.start + x.duration) || list[list.length - 1];
    if (!p || p.offset == null) return null;
    return Math.round((p.offset + t - p.start) * 1000) / 1000;
}

function createMediaClient(client, { app, apiKey, actingUserId, baseUrl, publicOrigin } = {}) {
    if (!app) throw new TypeError('createMediaClient: app (the tenant id, e.g. "live") is required');
    const base = `/api/v1/${enc(app)}`;
    const urls = mediaUrls(publicOrigin || DEFAULT_PUBLIC_ORIGIN);
    const call = (opts, perCall = {}) => {
        const headers = { ...opts.headers };
        const acting = perCall.actingUserId !== undefined ? perCall.actingUserId : actingUserId;
        if (acting != null) headers['X-OV-User-Id'] = String(acting);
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
    async function recordingKeyOf(ref, opts = {}) {
        if (ref && typeof ref === 'object' && ref.key != null && ref.id == null) return String(ref.key);
        if (typeof ref === 'string' && !/^med_/.test(ref)) return ref;
        if (typeof ref === 'number') return String(ref);
        const rec = await orNull(call({ path: `${base}${recordingPath(ref)}`, ...(opts.signal ? { signal: opts.signal } : {}) }));
        return rec && rec.key != null ? String(rec.key) : null;
    }
    const recordings = {
        /** A recording by med_ object id or key: { id, key, state, duration_ms, vod_id, parts[], … } or null. */
        get: async (ref, { signal } = {}) => await orNull(call({ path: `${base}${recordingPath(ref)}`, ...(signal ? { signal } : {}) })),
        /**
         * PUT /recordings/:key with parts [{ vod_id, gap_before_ms?, stream_offset_ms? }], title?, state?.
         * Returns the recording, or null when fewer than two parts were given. App key only on Media.
         */
        async put(key, { parts = [], title, state, ...rest } = {}, { actingUserId: acting, signal } = {}) {
            const out = await call({
                method: 'PUT', path: `${base}/recordings/${encKey(key)}`,
                json: { parts, ...(title !== undefined ? { title } : {}), ...(state !== undefined ? { state } : {}), ...rest },
                ...(signal ? { signal } : {}),
            }, { actingUserId: acting });
            return out && out.recording !== undefined ? out.recording : out;
        },
        /** Close the recording (no more parts): answers the closed recording, or null when the key has none. */
        async close(ref, { actingUserId: acting, signal } = {}) {
            const key = await recordingKeyOf(ref, { signal });
            if (key == null) return null;
            return await orNull(call({ method: 'POST', path: `${base}/recordings/${encKey(key)}/close`, ...(signal ? { signal } : {}) }, { actingUserId: acting }));
        },
        /**
         * Cut a clip over a recording by recording time, across joins too.
         * `startMs`/`endMs` (or `start_ms`/`end_ms`) are milliseconds; `start`/`end` are seconds. The Media v1 clips
         * endpoint receives seconds with recording_time: 1. Returns the new clip (or { id, status, job_id }).
         */
        async clip(ref, { startMs, endMs, start_ms, end_ms, start, end, title, description, userId, visibility, autoGenerated, materialize, signal, actingUserId: acting } = {}) {
            const rec = await recordings.get(ref, { signal });
            if (!rec || rec.vod_id == null) return null;
            const fromMs = startMs !== undefined ? Number(startMs) : start_ms !== undefined ? Number(start_ms)
                : start !== undefined ? Number(start) * 1000 : NaN;
            const toMs = endMs !== undefined ? Number(endMs) : end_ms !== undefined ? Number(end_ms)
                : end !== undefined ? Number(end) * 1000 : NaN;
            if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs < 0 || toMs <= fromMs) {
                throw new TypeError('recordings.clip: pass startMs/endMs (milliseconds) or start/end (seconds) with end after start');
            }
            const body = {
                vod_id: Number(rec.vod_id), recording_time: 1, start_s: fromMs / 1000, end_s: toMs / 1000,
                ...(title !== undefined ? { title } : {}), ...(description !== undefined ? { description } : {}),
                ...(userId !== undefined ? { user_id: userId } : {}), ...(visibility !== undefined ? { visibility } : {}),
                ...(autoGenerated ? { auto_generated: 1 } : {}), ...(materialize ? { materialize: 1 } : {}),
            };
            return await call({ method: 'POST', path: `${base}/clips`, json: body, ...(signal ? { signal } : {}) }, { actingUserId: acting });
        },
        toRecordingTime, toStreamTime,
    };

    return { app, files, recordings, urls, upload: files.upload };
}

module.exports = { createMediaClient, createObjectsClient, mediaUrls, DEFAULT_PUBLIC_ORIGIN };
