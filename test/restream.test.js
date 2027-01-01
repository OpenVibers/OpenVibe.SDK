'use strict';
/** openvibe-sdk/restream against a fake OpenRestream: the catalogue with a person's token, startTo by platform (an off
 *  place is turned on, one failing place does not stop the others), health in plain states, off stops what is
 *  sending, writes are never retried, and errors speak plain words with the server code kept. */
const assert = require('node:assert/strict');
const { stubServer, send, problem, run } = require('./helpers');
const { createClient, isOpenVibeError } = require('../src/core');
const { createRestreamClient } = require('../src/restream');

const PLATFORMS = [{ id: 'twitch', name: 'Twitch', usual_server: 'rtmps://live.twitch.tv/app', channel_format: null, transports: ['rtmps'], controls: [] }];

function fakeOpenRestream({ live = true } = {}) {
    const places = {
        dst_tw: { id: 'dst_tw', stream_id: 'str_1', platform: 'twitch', name: 'Twitch', enabled: true, has_stream_key: true, cooldown_ms: 0 },
        dst_yt: { id: 'dst_yt', stream_id: 'str_1', platform: 'youtube', name: 'YouTube', enabled: false, has_stream_key: true, cooldown_ms: 0 },
        dst_kk: { id: 'dst_kk', stream_id: 'str_1', platform: 'kick', name: 'Kick', enabled: true, has_stream_key: false, cooldown_ms: 0 },
    };
    const outputs = [];
    let flakyStart = 0;
    let flakyList = 0;
    return stubServer((req, res, body) => {
        const u = new URL(req.url, 'http://x');
        const p = u.pathname;
        const m = req.method;
        if (p === '/api/v1/platforms') return send(res, 200, { platforms: PLATFORMS });
        if (p === '/api/v1/streams/str_1/destinations' && m === 'GET' && req.headers['x-flaky'] === '1' && flakyList++ === 0) return problem(res, 503, 'openre.busy', 'busy');
        if (p === '/api/v1/streams/str_1/destinations' && m === 'GET') return send(res, 200, { destinations: Object.values(places) });
        if (p === '/api/v1/streams/str_9/destinations') return problem(res, 404, 'openre.stream_not_found', 'no such stream definition');
        const dest = p.match(/^\/api\/v1\/destinations\/([a-z_]+)(\/(start|stop))?$/);
        if (dest && !places[dest[1]]) return problem(res, 404, 'openre.destination_not_found', 'no such destination');
        if (dest && m === 'PATCH') { Object.assign(places[dest[1]], JSON.parse(body)); return send(res, 200, { destination: places[dest[1]] }); }
        if (dest && dest[3] === 'start') {
            if (req.headers['x-flaky'] === '1' && flakyStart++ === 0) return problem(res, 503, 'openre.busy', 'busy');
            if (!live) return problem(res, 409, 'openre.not_live', 'the stream is not live');
            if (!places[dest[1]].has_stream_key) return problem(res, 409, 'openre.destination_no_key', 'the destination has no stream key');
            const output = { id: `out_${dest[1]}`, session_id: 'ses_1', destination_id: dest[1], desired: 'run', state: 'pending', restart_attempts: 0, max_restart_attempts: 5 };
            outputs.push(output);
            return send(res, 200, { output });
        }
        if (dest && dest[3] === 'stop') return send(res, 200, { stopping: 1 });
        if (dest && m === 'DELETE') return problem(res, 409, 'openre.destination_running', 'the destination is running');
        if (p === '/api/v1/sessions') return send(res, 200, { sessions: live && u.searchParams.get('state') === 'live' ? [{ id: 'ses_1', stream_id: 'str_1', state: 'live' }] : [] });
        if (p === '/api/v1/sessions/ses_1/outputs') return send(res, 200, { outputs });
        return send(res, 404, {});
    });
}

const restreamFor = (srv, extra = {}) => createRestreamClient(createClient({ token: 'person-token', baseUrls: { openre: srv.url }, retryDelayMs: 1, ...extra }));

run([
    ['platforms: the catalogue, asked with the person\'s own token', async () => {
        const srv = await fakeOpenRestream();
        const restream = restreamFor(srv);
        assert.deepEqual(await restream.platforms(), PLATFORMS);
        assert.equal(srv.requests[0].headers.authorization, 'Bearer person-token');
        await srv.close();
    }],
    ['startTo by platform: an off place is turned on, a place with no key fails alone in plain words', async () => {
        const srv = await fakeOpenRestream();
        const restream = restreamFor(srv);
        const { started, failed } = await restream.startTo('str_1', ['twitch', 'youtube', 'kick']);
        assert.deepEqual(started.map((s) => s.destination.id).sort(), ['dst_tw', 'dst_yt']);
        assert.equal(started.find((s) => s.destination.id === 'dst_yt').destination.enabled, true, 'YouTube was turned on first');
        assert.equal(failed.length, 1);
        assert.equal(failed[0].destination.id, 'dst_kk');
        assert.equal(failed[0].error.code, 'openre.destination_no_key');
        assert.equal(failed[0].error.message, 'That place has no stream key. Add the key from the platform first.');
        const patch = srv.requests.find((r) => r.method === 'PATCH');
        assert.equal(new URL(patch.url, 'http://x').pathname, '/api/v1/destinations/dst_yt');
        assert.deepEqual(JSON.parse(patch.body), { enabled: true });
        await srv.close();
    }],
    ['startTo refuses a place the stream does not have before sending anything', async () => {
        const srv = await fakeOpenRestream();
        const restream = restreamFor(srv);
        await assert.rejects(restream.startTo('str_1', ['twitch', 'dst_nope']), (err) => isOpenVibeError(err) && err.code === 'restream.unknown_place' && /"dst_nope" is not a place on this stream/.test(err.message));
        assert.equal(srv.requests.filter((r) => r.method !== 'GET').length, 0);
        await srv.close();
    }],
    ['health: one plain state for each place', async () => {
        const srv = await fakeOpenRestream();
        const restream = restreamFor(srv);
        await restream.startTo('str_1', ['twitch']);
        const h = await restream.health('str_1');
        assert.equal(h.live, true);
        assert.equal(h.session.id, 'ses_1');
        assert.deepEqual(h.places.map((x) => [x.platform, x.state]), [['twitch', 'starting'], ['youtube', 'off'], ['kick', 'no_key']]);
        assert.equal(h.places[0].output.id, 'out_dst_tw');
        const idle = await fakeOpenRestream({ live: false });
        assert.deepEqual((await restreamFor(idle).health('str_1')).places.map((x) => x.state), ['waiting', 'off', 'no_key']);
        await srv.close(); await idle.close();
    }],
    ['off: turned off and asked to stop sending', async () => {
        const srv = await fakeOpenRestream();
        const place = await restreamFor(srv).destinations.off('dst_tw');
        assert.equal(place.enabled, false);
        assert.deepEqual(srv.requests.map((r) => `${r.method} ${r.url}`), ['PATCH /api/v1/destinations/dst_tw', 'POST /api/v1/destinations/dst_tw/stop']);
        await srv.close();
    }],
    ['writes are never retried; reads are', async () => {
        const srv = await fakeOpenRestream();
        const restream = restreamFor(srv, { headers: { 'x-flaky': '1' } });
        const { failed } = await restream.startTo('str_1', ['twitch']);
        assert.equal(failed[0].error.status, 503);
        assert.equal(failed[0].error.message, 'OpenRestream had a problem. Try again in a minute.');
        assert.equal(srv.requests.filter((r) => r.url.endsWith('/start')).length, 1, 'one start, not repeated');
        assert.equal(srv.requests.find((r) => r.url.endsWith('/start')).headers['idempotency-key'], undefined);
        assert.equal(srv.requests.filter((r) => r.url === '/api/v1/streams/str_1/destinations').length, 2, 'the list was asked again after a 503');
        await srv.close();
    }],
    ['errors speak plain words and keep the code', async () => {
        const srv = await fakeOpenRestream({ live: false });
        const restream = restreamFor(srv);
        const { failed } = await restream.startTo('str_1', ['twitch']);
        assert.equal(failed[0].error.code, 'openre.not_live');
        assert.equal(failed[0].error.message, 'The stream is not live yet. Start it in OBS or the studio, then try again.');
        await assert.rejects(restream.destinations.list('str_9'), (err) => err.code === 'openre.stream_not_found' && err.status === 404 && err.message === 'No such stream, or it is not yours.');
        await assert.rejects(restream.destinations.remove('dst_tw'), (err) => err.code === 'openre.destination_running' && /remove it again in a few seconds/.test(err.message));
        await srv.close();
    }],
]);
