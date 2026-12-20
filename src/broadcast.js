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
 * surface, not this client. Errors are the core client's OpenVibeError (401 for a refused
 * token, 404 broadcast.not_found for another person's or a missing broadcast).
 */
const enc = encodeURIComponent;
const OBJECT_RE = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;   // Media's own object id rule

function createBroadcastClient(client, { baseUrl } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createBroadcastClient: pass an openvibe-sdk/core client');
    const at = { service: 'media', baseUrl, audience: 'openvibe.media' };
    const call = (opts) => client.json({ ...at, ...opts });
    const objectPath = (id, leaf) => {
        if (!OBJECT_RE.test(String(id || ''))) throw new TypeError('broadcasts: an object id is a med_ id');
        return `/v1/broadcasts/${enc(String(id))}${leaf ? `/${leaf}` : ''}`;
    };
    const limit = (value, { max = 99 } = {}) => {
        if (value === undefined) return undefined;
        if (!Number.isInteger(value) || value < 1 || value > max) throw new TypeError(`broadcasts: limit is 1..${max}`);
        return value;
    };

    return {
        /** The caller's broadcasts, newest object id first: { broadcasts, next_before }. */
        list: ({ limit: lim, before, signal } = {}) => call({
            path: '/v1/broadcasts',
            query: { limit: limit(lim), before },
            signal,
        }),
        /** One broadcast by med_ object id: its lifecycle projection. */
        get: (id, { signal } = {}) => call({ path: objectPath(id), signal }),
        /** Its sealed parts and verified gaps: { object_id, revision, parts, gaps }. */
        parts: (id, { signal } = {}) => call({ path: objectPath(id, 'parts'), signal }),
        /** Interruption count, total length and causes for one broadcast. */
        health: (id, { signal } = {}) => call({ path: objectPath(id, 'health'), signal }),
        /** One verified part-boundary/gap event page; pass the returned cursor for the next. */
        events: (id, { limit: lim, cursor, signal } = {}) => call({
            path: objectPath(id, 'events'),
            query: { limit: limit(lim, { max: 999 }), cursor },
            signal,
        }),
    };
}

module.exports = { createBroadcastClient };
