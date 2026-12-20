'use strict';
/**
 * openvibe-sdk/broadcast — OpenVibe.Media's canonical-broadcast owner reads: one logical
 * broadcast (however many recording parts and restarts) by its med_ object id.
 * Routes at OpenVibe.Media /v1/broadcasts, owner Bearer token (audience openvibe.media);
 * a broadcast that is not yours answers the same 404 as one that does not exist.
 *
 *   const broadcasts = createBroadcastClient(createClient({ tokenProvider }));
 *   const { broadcasts: mine, next_before } = await broadcasts.list({ limit: 20 });
 *   const one = await broadcasts.get(objectId);              // lifecycle, parts summary
 *   const { parts, gaps } = await broadcasts.parts(objectId); // sealed parts + verified gaps
 *   const health = await broadcasts.health(objectId);         // interruption count/length/causes
 *   const page = await broadcasts.events(objectId, { limit: 50, cursor }); // verified event page
 *
 * Reads only: joining, splitting and ending a broadcast are owner writes on Media's own
 * surface, not this client.
 *
 * Validation mirrors Media's pre-I/O checks (server/broadcasts/read.js bounded list
 * limit 1..50 and med_ `before` ids; the media.timeline-event-query@1 contract and the
 * verified-events reader for events limit 1..100 and the opaque cursor shape), so an
 * invalid call fails here instead of as a server 400.
 *
 * Errors are the core client's OpenVibeError. The ones Media's broadcast reads answer:
 * 401 token.invalid (no or refused owner token), 404 resource.not_found — another
 * person's broadcast answers exactly like a missing one — 400 invalid.request (a stale
 * or forged events cursor; limits and ids are checked before any request, above), and
 * 503 broadcast.unavailable (verified event history not ready).
 */
const enc = encodeURIComponent;
const OBJECT_RE = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;   // Media's own object id rule
const CURSOR_RE = /^[A-Za-z0-9_-]{10,400}\.[A-Za-z0-9_-]{43}$/;   // the verified-events reader's cursor shape

function createBroadcastClient(client, { baseUrl } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createBroadcastClient: pass an openvibe-sdk/core client');
    const at = { service: 'media', baseUrl, audience: 'openvibe.media' };
    const call = (opts) => client.json({ ...at, ...opts });
    const objectPath = (id, leaf) => {
        if (typeof id !== 'string' || !OBJECT_RE.test(id)) throw new TypeError('broadcasts: an object id is a med_ id');
        return `/v1/broadcasts/${enc(String(id))}${leaf ? `/${leaf}` : ''}`;
    };
    const limit = (value, max) => {
        if (value === undefined) return undefined;
        if (!Number.isInteger(value) || value < 1 || value > max) throw new TypeError(`broadcasts: limit is 1..${max}`);
        return value;
    };
    const before = (value) => {
        if (value === undefined) return undefined;
        if (typeof value !== 'string' || !OBJECT_RE.test(value)) throw new TypeError('broadcasts: before is a med_ id (a previous next_before)');
        return value;
    };
    const cursor = (value) => {
        if (value === undefined) return undefined;
        if (typeof value !== 'string' || !CURSOR_RE.test(value)) throw new TypeError('broadcasts: cursor is an opaque events cursor (a previous next_cursor)');
        return value;
    };

    return {
        /** The caller's broadcasts, newest object id first: { broadcasts, next_before } — pass next_before back as before. */
        list: ({ limit: lim, before: bef, signal } = {}) => call({
            path: '/v1/broadcasts',
            query: { limit: limit(lim, 50), before: before(bef) },
            signal,
        }),
        /** One broadcast by med_ object id: its lifecycle projection (media.broadcast@1). */
        get: (id, { signal } = {}) => call({ path: objectPath(id), signal }),
        /** Its sealed parts and verified gaps: { object_id, revision, parts, gaps }. */
        parts: (id, { signal } = {}) => call({ path: objectPath(id, 'parts'), signal }),
        /** Interruption count, total length and causes for one broadcast. */
        health: (id, { signal } = {}) => call({ path: objectPath(id, 'health'), signal }),
        /** One verified part-boundary/gap event page; pass the returned next_cursor back as cursor for the next. */
        events: (id, { limit: lim, cursor: cur, signal } = {}) => call({
            path: objectPath(id, 'events'),
            query: { limit: limit(lim, 100), cursor: cursor(cur) },
            signal,
        }),
    };
}

module.exports = { createBroadcastClient };
