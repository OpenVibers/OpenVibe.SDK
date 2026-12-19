'use strict';
/**
 * The unified media-object facade: client.media(objectId) binds one canonical Media object to
 * every read API the SDK has for it:
 *
 *   .timeline()   createTimelineClient(client, id) — verified snapshot (GET /v1/timelines/:id)
 *   .frames       createFramesClient(client, id)   — frame at / strip / image / search
 *   .transcript   createTranscriptClient(client, id) — transcript, captions, translations, sound events
 *
 * All three carry the same object id, the same media.timeline.read scope and the same bounded
 * argument checks as the standalone clients. A malformed object id throws TypeError before any
 * network call. Clip and saved-moments helpers are not part of the v1 read API yet; they stay
 * with the dedicated clients (openvibe-sdk/media, openvibe-sdk/live) rather than being guessed here.
 */
const { createFramesClient } = require('./frames');
const { createTranscriptClient } = require('./transcript');
const { createTimelineClient } = require('./timeline');
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;

function createMediaObjectClient(client, objectId) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createMediaObjectClient requires an OpenVibe client');
    if (typeof objectId !== 'string' || MEDIA_ID.exec(objectId)?.[0] !== objectId) {
        throw new TypeError('media requires a canonical Media object ID');
    }
    const frames = createFramesClient(client, objectId);
    const transcript = createTranscriptClient(client, objectId);
    return Object.freeze({
        objectId,
        timeline: () => createTimelineClient(client, objectId),
        frames,
        transcript,
    });
}

module.exports = { createMediaObjectClient };
