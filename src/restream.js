'use strict';
/**
 * openvibe-sdk/restream — every outside platform through one small client, over OpenRestream (openre.stream).
 * For a person (their own Network token, in Node or a browser) or a service acting for one (`subject`).
 *
 *   const restream = createRestreamClient(createClient({ token, baseUrls: { openre: 'https://openre.stream' } }));
 *   await restream.platforms();                                   // [{ id: 'twitch', name: 'Twitch', … }, …]
 *   await restream.destinations.add(streamId, { platform: 'twitch', server_url, stream_key });
 *   await restream.startTo(streamId, ['twitch', 'youtube', 'kick']);  // { started, failed }
 *   const { places } = await restream.health(streamId);           // [{ platform, state: 'live', words: 'Live.' }, …]
 *
 * Errors are OpenVibeError with the server's code and status, and a message in plain words ("The stream is not
 * live yet. …"). Writes are never retried (OpenRestream does not take Idempotency-Key); reads are.
 * Built on openvibe-sdk/openre (the same routes); accounts and chat come once OpenRestream serves them.
 * One bot for every platform: createChatBot (src/restream-bot.js, docs/restream-bots.md).
 */
const { createOpenReClient } = require('./openre');
const { OpenVibeError, isOpenVibeError } = require('./core/errors');

const WORDS = Object.freeze({
    'openre.not_live': 'The stream is not live yet. Start it in OBS or the studio, then try again.',
    'openre.destination_disabled': 'That place is off. Turn it on first.',
    'openre.destination_no_key': 'That place has no stream key. Add the key from the platform first.',
    'openre.destination_held': 'OpenRestream is holding that place: its server address is not allowed. Change the address, then turn it on.',
    'openre.record_only': 'This stream only records to your videos, so nothing goes out.',
    'openre.too_many_destinations': 'This stream has as many places as it may have. Remove one first.',
    'openre.destination_running': 'That place is still sending. It was asked to stop: remove it again in a few seconds.',
    'openre.stream_not_found': 'No such stream, or it is not yours.',
    'openre.destination_not_found': 'No such place, or it is not yours.',
    'openre.session_not_found': 'No such session, or it is not yours.',
    'openre.secrets_unavailable': 'OpenRestream cannot open stream keys right now. Try again in a minute.',
    'capability.denied': 'This sign-in may not do that.',
    'sdk.timeout': 'OpenRestream did not answer in time. Try again in a minute.',
    'sdk.deadline_exceeded': 'OpenRestream did not answer in time. Try again in a minute.',
    'sdk.network_error': 'OpenRestream could not be reached. Check the connection, then try again.',
});

/** The same error, with a message a person can read. The code, status and server detail stay. */
function plainError(err) {
    if (!isOpenVibeError(err)) return err;
    let words = WORDS[err.code];
    if (!words && err.status === 401) words = 'Sign in again: OpenRestream did not accept the sign-in.';
    if (!words && err.status === 429) words = 'Too many requests. Wait a moment, then try again.';
    if (!words && err.status >= 500) words = 'OpenRestream had a problem. Try again in a minute.';
    if (!words && err.status === 400 && err.detail) words = `OpenRestream could not take that: ${err.detail}.`;
    if (words) err.message = words;
    return err;
}

function createRestreamClient(client, { baseUrl, publicUrl } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createRestreamClient: pass an openvibe-sdk/core client');
    // One place the calls go through: writes are never repeated, and every failure speaks plainly.
    const calls = {
        json: (opts) => client.json(String(opts.method || 'GET').toUpperCase() === 'GET' ? opts : { retries: 0, ...opts }),
    };
    const openre = createOpenReClient(calls, { baseUrl, publicUrl });
    const plain = (fn) => async (...args) => { try { return await fn(...args); } catch (err) { throw plainError(err); } };

    const destinations = {
        /** The stream's places: [{ id, platform, name, server_url, enabled, has_stream_key, last_error, … }]. */
        list: plain(async (streamId, { subject } = {}) => (await openre.streams.destinations(streamId, { subject })) || []),
        /** { platform, server_url, stream_key?, name?, channel_ref?, enabled? } → the place (the key is never read back). */
        add: plain((streamId, body, { subject } = {}) => openre.streams.addDestination(streamId, body, { subject })),
        change: plain((id, patch, { subject } = {}) => openre.destinations.update(id, patch, { subject })),
        on: plain((id, { subject } = {}) => openre.destinations.update(id, { enabled: true }, { subject })),
        /** Off: stops what it is sending now, and it does not start with the next stream. */
        off: plain(async (id, { subject } = {}) => {
            const place = await openre.destinations.update(id, { enabled: false }, { subject });
            await openre.destinations.stop(id, { subject });
            return place;
        }),
        remove: plain(async (id, { subject } = {}) => { await openre.destinations.delete(id, { subject }); return true; }),
        /** A reachability check of the server (no video sent): { ok, checks }. */
        test: plain((id, { subject } = {}) => openre.destinations.test(id, { subject })),
    };

    const sessions = {
        list: plain(async (streamId, { state, limit, subject } = {}) => ((await openre.sessions.list({ streamId, state, limit, subject })) || {}).sessions || []),
        get: plain((id, { subject } = {}) => openre.sessions.get(id, { subject })),
        /** The stream's live session, or null when it is not live. */
        live: plain(async (streamId, { subject } = {}) => (await sessions.list(streamId, { state: 'live', limit: 1, subject }))[0] || null),
        /** [{ id, destination_id, state, restart_attempts, last_error, uptime_ms, … }] */
        outputs: plain(async (sessionId, { subject } = {}) => (await openre.sessions.outputs(sessionId, { subject })) || []),
    };

    /** One plain state per place: off, held, no_key, waiting, not_sending, cooling, starting, live, retrying, stopped, failed. */
    function placeHealth(d, output, live) {
        const err = output?.last_error || d.last_error;
        const because = err ? ` ${String(err).replace(/\.?$/, '.')}` : '';
        const row = (state, words) => ({ destination_id: d.id, platform: d.platform, name: d.name || null, state, words, output: output || null });
        if (d.hold_reason) return row('held', `Held by OpenRestream: ${d.hold_reason}.`);
        if (!d.enabled) return row('off', 'Off.');
        if (!d.has_stream_key) return row('no_key', 'Needs its stream key.');
        if (!live) return row('waiting', 'Starts when the stream goes live.');
        if (!output) {
            if (d.cooldown_ms > 0) return row('cooling', `Failed; tries again in ${Math.ceil(d.cooldown_ms / 60000)} min.${because}`);
            return row('not_sending', 'Not sending. Start it to send.');
        }
        if (output.state === 'live') return row('live', 'Live.');
        if (output.state === 'pending' || output.state === 'starting') return row('starting', 'Starting.');
        if (output.state === 'error') return row('retrying', `Having trouble; trying again (${output.restart_attempts || 0} of ${output.max_restart_attempts || '?'}).${because}`);
        if (output.state === 'stopped') return row('stopped', 'Stopped.');
        return row('failed', `Failed.${because}`);
    }

    const health = plain(async (streamId, { subject } = {}) => {
        const [places, session] = await Promise.all([destinations.list(streamId, { subject }), sessions.live(streamId, { subject })]);
        const outputs = session ? await sessions.outputs(session.id, { subject }) : [];
        const outputOf = (id) => outputs.filter((o) => o.destination_id === id).at(-1);
        return { stream_id: streamId, live: Boolean(session), session, places: places.map((d) => placeHealth(d, outputOf(d.id), Boolean(session))) };
    });

    /**
     * Send the live stream to these places: destination ids, destination objects, or platform ids ('twitch' = every
     * Twitch place on the stream). Left out: every place that is on. A place that is off is turned on first. One place
     * failing never stops the others: → { started: [{ destination, output }], failed: [{ destination, error }] }.
     */
    const startTo = plain(async (streamId, places, { subject } = {}) => {
        const all = await destinations.list(streamId, { subject });
        let chosen;
        if (places == null) chosen = all.filter((d) => d.enabled);
        else {
            if (!Array.isArray(places)) throw new TypeError('startTo: places is a list of destination ids or platform ids');
            chosen = [];
            for (const p of places) {
                const key = typeof p === 'object' && p ? p.id : String(p);
                const match = all.filter((d) => d.id === key || d.platform === String(key).toLowerCase());
                if (!match.length) {
                    throw new OpenVibeError({ status: 0, code: 'restream.unknown_place', message: `"${key}" is not a place on this stream. Add it first (destinations.add).` });
                }
                for (const d of match) if (!chosen.includes(d)) chosen.push(d);
            }
        }
        const results = await Promise.all(chosen.map(async (d) => {
            try {
                if (!d.enabled) d = await openre.destinations.update(d.id, { enabled: true }, { subject });
                const started = await openre.destinations.start(d.id, { subject });
                return { destination: d, output: started?.output || null };
            } catch (err) {
                return { destination: d, error: plainError(err) };
            }
        }));
        return { started: results.filter((r) => !r.error), failed: results.filter((r) => r.error) };
    });

    return {
        /** The catalogue: [{ id, name, usual_server, channel_format, transports, controls }]. Public; no sign-in needed. */
        platforms: plain(async () => ((await calls.json({ service: 'openre', baseUrl, audience: 'openvibe.openre', path: '/api/v1/platforms' })) || {}).platforms || []),
        streams: {
            list: plain(async ({ subject, limit, cursor } = {}) => ((await openre.streams.list({ subject, limit, cursor })) || {}).streams || []),
            get: plain((id, { subject } = {}) => openre.streams.get(id, { subject })),
        },
        destinations,
        sessions,
        health,
        startTo,
        manageUrl: openre.manageUrl,
    };
}

const { createChatBot, createFakeChat, createMemoryStore } = require('./restream-bot');

module.exports = { createRestreamClient, plainError, createChatBot, createFakeChat, createMemoryStore };
