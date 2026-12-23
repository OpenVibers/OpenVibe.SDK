'use strict';
/**
 * openvibe-sdk/routes (plan-routes-1222, R3), with fake locations that carry real local sockets. What this proves:
 *   - one location dies: the next one carries, and three failures open its breaker for 1 min, then 2;
 *   - one refuses: the route stops, it is reported, and no other location is tried, also for a 429 on fetch;
 *   - one is slow: the connect deadline moves on, and nearest prefers the fast one once measured;
 *   - a roll opens the new connection before the old closes: no message lost, none doubled;
 *   - signed-in traffic uses official locations; Network out of reach falls back to direct only when the route says so;
 *   - a direct connection refuses a host that resolves to a private address;
 *   - signed-in traffic is seen in headers, URL credentials, agent() and webSocket(), and an unlabelled location is not official;
 *   - a refusal stops an open already under way; Network's Events envelopes pause and lift a route, other sources do not.
 */
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { run, sleep, waitFor } = require('./helpers');
const { OpenVibeError } = require('../src/core/errors');
const { createRoutes } = require('../src/routes');

const ROUTE = 'relay.example';
const route = (over = {}) => ({ name: ROUTE, kind: 'tunnel', strategy: 'failover', when_none: 'wait', enabled: true,
    allow: [{ host: 'chat.example.com', ports: [7000] }, { host: '*.example.org', ports: [80] }],
    locations: [{ id: 'lnk_a', label: 'official', region: 'eu' }, { id: 'lnk_b', label: 'official', region: 'us' }], ...over });

/** Network as the SDK sees it: the route, short credentials, health reports; `down` makes it unreachable. */
function fakeNetwork(r) {
    const n = { route: r, down: false, opens: [], reports: [] };
    n.client = { json: async (o) => {
        if (n.down) throw new OpenVibeError({ code: 'sdk.network_error', message: 'unreachable' });
        if (o.path === `/api/v1/routes/${ROUTE}`) return { route: n.route };
        if (o.path.endsWith('/open')) { n.opens.push(o.json.location); return { credential: `cred-${o.json.location}` }; }
        if (o.path.endsWith('/health')) { n.reports.push(o.json); return {}; }
        throw new OpenVibeError({ code: 'not_found', status: 404 });
    } };
    return n;
}

/** Locations that carry to one local port; each is ok, down, refusing or slow, and can drop what it carries. */
function fakeLocations(port) {
    const at = {}, dialed = [], sockets = {};
    const loc = (id) => (at[id] = at[id] || { mode: 'ok', delay: 0 });
    const dial = async ({ location, credential }) => {
        dialed.push(location.id);
        const l = loc(location.id);
        if (location.id !== 'direct') assert.equal(credential, `cred-${location.id}`);
        if (l.delay) await sleep(l.delay);
        if (l.mode === 'down') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        if (l.mode === 'refuse') throw Object.assign(new Error('banned'), { status: 403 });
        const s = await new Promise((resolve, reject) => { const c = net.connect(port, '127.0.0.1'); c.once('connect', () => resolve(c)).once('error', reject); });
        (sockets[location.id] = sockets[location.id] || []).push(s);
        return s;
    };
    const kill = (id) => { for (const s of sockets[id] || []) s.destroy(); sockets[id] = []; };
    return { loc, dial, dialed, kill };
}

/** A chat server: every line it is told to broadcast goes to every connection. */
async function chatServer() {
    const clients = new Set();
    const server = net.createServer((s) => { clients.add(s); s.on('close', () => clients.delete(s)); s.on('error', () => {}); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { port: server.address().port, clients, broadcast: (line) => { for (const c of clients) c.write(`${line}\n`); },
        close: () => { for (const c of clients) c.destroy(); return new Promise((r) => server.close(r)); } };
}

/** A WebSocket class shaped like ws: it connects through options.agent and frames messages by line. */
class LineSocket extends EventEmitter {
    constructor(url, { agent }) {
        super();
        const u = new URL(url);
        LineSocket.raw = LineSocket.raw || 0;
        agent.createConnection({ host: u.hostname, port: Number(u.port) }, (err, sock) => {
            if (err) return this.emit('error', err), this.emit('close');
            this.sock = sock;
            let buf = '';
            sock.setEncoding('utf8');
            sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { LineSocket.raw++; this.emit('message', buf.slice(0, i)); buf = buf.slice(i + 1); } });
            sock.on('close', () => this.emit('close'));
            sock.on('error', () => {});
            this.emit('open');
        });
    }
    send(d) { this.sock.write(`${d}\n`); }
    close() { if (this.sock) this.sock.end(); }
}

const target = { host: 'chat.example.com', port: 7000 };

run([
    ['a dead location: the next carries, and its breaker opens for 1 min, then 2', async () => {
        const chat = await chatServer();
        const n = fakeNetwork(route()), f = fakeLocations(chat.port);
        let t = 1_000_000;
        const routes = createRoutes({ client: n.client, dial: f.dial, now: () => t });
        f.loc('lnk_a').mode = 'down';
        try {
            for (let i = 0; i < 3; i++) {
                const { socket, location } = await routes.open(ROUTE, target);
                assert.deepEqual(location, { id: 'lnk_b', label: 'official', region: 'us' });
                socket.destroy();
            }
            assert.deepEqual(f.dialed, ['lnk_a', 'lnk_b', 'lnk_a', 'lnk_b', 'lnk_a', 'lnk_b']);
            const a = () => routes.health(ROUTE).find((h) => h.location === 'lnk_a');
            assert.equal(a().state, 'down');
            assert.equal(a().open_until, t + 60_000, 'three failures: open for 1 min');
            (await routes.open(ROUTE, target)).socket.destroy();
            assert.equal(f.dialed.at(-1), 'lnk_b');
            assert.equal(f.dialed.at(-2), 'lnk_b', 'the open breaker skips lnk_a');
            t += 61_000;
            (await routes.open(ROUTE, target)).socket.destroy();
            assert.deepEqual(f.dialed.slice(-2), ['lnk_a', 'lnk_b'], 'after a minute lnk_a is tried once more');
            assert.equal(a().open_until, t + 120_000, 'it failed again: open for 2 min');
            assert.ok(n.reports.some((r) => r.location === 'lnk_a' && r.state === 'down'), 'the failure is reported');
        } finally { await chat.close(); }
    }],

    ['a refusal stops the route: no other location is tried', async () => {
        const chat = await chatServer();
        const n = fakeNetwork(route()), f = fakeLocations(chat.port);
        const routes = createRoutes({ client: n.client, dial: f.dial });
        f.loc('lnk_a').mode = 'refuse';
        try {
            await assert.rejects(routes.open(ROUTE, target), (e) => e.code === 'routes.refused');
            assert.deepEqual(f.dialed, ['lnk_a'], 'lnk_b was never dialed');
            await assert.rejects(routes.open(ROUTE, target), (e) => e.code === 'routes.paused');
            assert.deepEqual(f.dialed, ['lnk_a']);
            assert.ok(n.reports.some((r) => r.location === 'lnk_a' && r.state === 'refused'));
            routes.handleEvent({ type: 'route.changed', data: { name: ROUTE } });
            f.loc('lnk_a').mode = 'ok';
            (await routes.open(ROUTE, target)).socket.destroy();
            assert.equal(routes.paused(ROUTE), null, 'route.changed lifts the local pause');
        } finally { await chat.close(); }
    }],

    ['fetch: the answer comes through the location, and a 429 pauses the route', async () => {
        let status = 200;
        const server = http.createServer((req, res) => { res.writeHead(status, { 'content-type': 'text/plain' }); res.end(`hi ${req.url}`); });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const n = fakeNetwork(route()), f = fakeLocations(server.address().port);
        const routes = createRoutes({ client: n.client, dial: f.dial });
        try {
            const res = await routes.fetch(ROUTE, 'http://api.example.org/streams?x=1');
            assert.equal(res.status, 200);
            assert.equal(await res.text(), 'hi /streams?x=1');
            status = 429;
            const busy = await routes.fetch(ROUTE, 'http://api.example.org/streams');
            assert.equal(busy.status, 429, 'the answer is handed back');
            await busy.text();
            assert.deepEqual(f.dialed, ['lnk_a', 'lnk_a'], 'no other location was tried');
            await assert.rejects(routes.fetch(ROUTE, 'http://api.example.org/streams'), (e) => e.code === 'routes.paused');
            await assert.rejects(routes.fetch(ROUTE, 'http://other.example.net/'), (e) => e.code === 'routes.paused' || e.code === 'routes.not_allowed');
        } finally { await new Promise((r) => server.close(r)); }
    }],

    ['only the hosts and ports the route lists', async () => {
        const n = fakeNetwork(route()), f = fakeLocations(1);
        const routes = createRoutes({ client: n.client, dial: f.dial });
        await assert.rejects(routes.open(ROUTE, { host: 'chat.example.com', port: 22 }), (e) => e.code === 'routes.not_allowed');
        await assert.rejects(routes.open(ROUTE, { host: 'example.org', port: 80 }), (e) => e.code === 'routes.not_allowed');
        assert.equal(f.dialed.length, 0);
    }],

    ['a slow location: the deadline moves on, and nearest prefers the fast one', async () => {
        const chat = await chatServer();
        const n = fakeNetwork(route()), f = fakeLocations(chat.port);
        f.loc('lnk_a').delay = 300;
        try {
            const strict = createRoutes({ client: n.client, dial: f.dial, connectTimeoutMs: 100 });
            const first = await strict.open(ROUTE, target);
            assert.equal(first.location.id, 'lnk_b');
            first.socket.destroy();
            assert.equal(strict.health(ROUTE).find((h) => h.location === 'lnk_a').state, 'down');

            n.route = route({ strategy: 'nearest' });
            const near = createRoutes({ client: n.client, dial: f.dial, connectTimeoutMs: 2000, slowMs: 200 });
            const ids = [];
            for (let i = 0; i < 3; i++) { const o = await near.open(ROUTE, target); ids.push(o.location.id); o.socket.destroy(); }
            assert.equal(near.health(ROUTE).find((h) => h.location === 'lnk_a').state, 'slow');
            assert.equal(ids.at(-1), 'lnk_b', 'measured: the fast location first');
        } finally { await chat.close(); }
    }],

    ['strategies: sticky keeps a key on one location, spread follows weight, rolling moves with time', async () => {
        const chat = await chatServer();
        const pool = [{ id: 'lnk_a', weight: 1 }, { id: 'lnk_b', weight: 3 }, { id: 'lnk_c', weight: 1 }];
        const pick = async (r, opts = {}, o = {}) => {
            const n = fakeNetwork(route({ locations: pool, ...r })), f = fakeLocations(chat.port);
            const x = await createRoutes({ client: n.client, dial: f.dial, ...o }).open(ROUTE, { ...target, ...opts });
            x.socket.destroy();
            return x.location.id;
        };
        try {
            const one = await pick({ strategy: 'sticky' }, { key: 'channel-42' });
            for (let i = 0; i < 3; i++) assert.equal(await pick({ strategy: 'sticky' }, { key: 'channel-42' }), one);
            assert.equal(await pick({ strategy: 'spread' }, {}, { random: () => 0.1 }), 'lnk_a');
            assert.equal(await pick({ strategy: 'spread' }, {}, { random: () => 0.5 }), 'lnk_b');
            assert.equal(await pick({ strategy: 'spread' }, {}, { random: () => 0.9 }), 'lnk_c');
            assert.equal(await pick({ strategy: 'rolling', roll_minutes: 1 }, {}, { now: () => 0 }), 'lnk_a');
            assert.equal(await pick({ strategy: 'rolling', roll_minutes: 1 }, {}, { now: () => 61_000 }), 'lnk_b');
            assert.equal(await pick({ strategy: 'failover', locations: pool.map((l, i) => ({ ...l, drain: i === 0 })) }), 'lnk_b', 'a draining location takes nothing new');
        } finally { await chat.close(); }
    }],

    ['signed-in traffic goes out through official locations only', async () => {
        const server = http.createServer((req, res) => res.end('ok'));
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const n = fakeNetwork(route({ locations: [{ id: 'lnk_c', label: 'community', region: 'eu' }, { id: 'lnk_o', label: 'official', region: 'eu' }] }));
        const f = fakeLocations(server.address().port);
        const routes = createRoutes({ client: n.client, dial: f.dial });
        try {
            await (await routes.fetch(ROUTE, 'http://api.example.org/')).text();
            await (await routes.fetch(ROUTE, 'http://api.example.org/', { headers: { authorization: 'Bearer x' } })).text();
            await (await routes.fetch(ROUTE, 'http://api.example.org/', { headers: { cookie: 'sid=x' } })).text();
            assert.deepEqual(f.dialed, ['lnk_c', 'lnk_o', 'lnk_o']);
        } finally { await new Promise((r) => server.close(r)); }
    }],

    ['Network out of reach: the last known route, then direct only when the route says so', async () => {
        const chat = await chatServer();
        const f = fakeLocations(chat.port);
        try {
            const n = fakeNetwork(route());
            n.down = true;
            const none = createRoutes({ client: n.client, dial: f.dial });
            await assert.rejects(none.open(ROUTE, target), (e) => e.code === 'routes.unreachable');

            const wait = createRoutes({ client: n.client, dial: f.dial, direct: f.dial, defaults: { [ROUTE]: route() } });
            await assert.rejects(wait.open(ROUTE, target), (e) => e.code === 'routes.none');

            const direct = createRoutes({ client: n.client, dial: f.dial, direct: f.dial, defaults: { [ROUTE]: route({ when_none: 'direct' }) } });
            const o = await direct.open(ROUTE, target);
            assert.equal(o.location.id, 'direct');
            o.socket.destroy();
            assert.deepEqual(f.dialed, ['direct'], 'no location is dialed without a credential');

            n.down = false;
            const cached = createRoutes({ client: n.client, dial: f.dial, direct: f.dial, cacheMs: 0 });
            (await cached.open(ROUTE, target)).socket.destroy();
            n.down = true;
            n.route = null;
            f.loc('lnk_a').mode = f.loc('lnk_b').mode = 'down';
            await assert.rejects(cached.open(ROUTE, target), (e) => e.code === 'routes.none', 'the cached route still applies');
        } finally { await chat.close(); }
    }],

    ['direct refuses a host that resolves to a private address', async () => {
        const n = fakeNetwork(route({ locations: [{ id: 'direct' }] }));
        const routes = createRoutes({ client: n.client, lookup: async () => [{ address: '10.0.0.5', family: 4 }] });
        await assert.rejects(routes.open(ROUTE, target), (e) => e.code === 'routes.not_public');
        await assert.rejects(routes.open(ROUTE, { host: '127.0.0.1', port: 80 }), (e) => e.code === 'routes.not_allowed');
    }],

    ['a roll loses no message and doubles none', async () => {
        const chat = await chatServer();
        const n = fakeNetwork(route()), f = fakeLocations(chat.port);
        const routes = createRoutes({ client: n.client, dial: f.dial, overlapMs: 60 });
        const got = [], moves = [];
        LineSocket.raw = 0;
        const ws = routes.webSocket(ROUTE, 'ws://chat.example.com:7000/', { WebSocket: LineSocket, key: (m) => m.split(':')[0] });
        ws.on('message', (m) => got.push(Number(m.split(':')[0])));
        ws.on('location', (l) => moves.push(l.id));
        try {
            await waitFor(() => chat.clients.size === 1);
            let id = 0;
            const send = async (count) => { for (let i = 0; i < count; i++) { chat.broadcast(`${++id}:hello`); await sleep(2); } };
            await send(30);
            const rolled = ws.roll();
            await send(60);
            assert.equal(await rolled, true);
            await send(30);
            await waitFor(() => got.length >= id);
            await sleep(30);
            assert.deepEqual(got, Array.from({ length: id }, (_, i) => i + 1), 'every message once, in order');
            assert.ok(LineSocket.raw > id, `the overlap carried doubles (${LineSocket.raw - id}) and none were delivered`);
            assert.deepEqual(moves, ['lnk_a', 'lnk_b']);
            assert.equal(chat.clients.size, 1, 'the old connection closed after the overlap');
        } finally { ws.close(); await chat.close(); }
    }],

    ['a WebSocket whose location dies moves on; a refusal stops it', async () => {
        const chat = await chatServer();
        const n = fakeNetwork(route()), f = fakeLocations(chat.port);
        const routes = createRoutes({ client: n.client, dial: f.dial });
        const moves = [], got = [];
        const ws = routes.webSocket(ROUTE, 'ws://chat.example.com:7000/', { WebSocket: LineSocket, key: (m) => m });
        ws.on('location', (l) => moves.push(l.id));
        ws.on('message', (m) => got.push(m));
        try {
            await waitFor(() => moves.length === 1 && chat.clients.size === 1);
            f.loc('lnk_a').mode = 'down';
            f.kill('lnk_a');
            await waitFor(() => moves.length === 2 && chat.clients.size === 1);
            assert.deepEqual(moves, ['lnk_a', 'lnk_b']);
            chat.broadcast('after');
            await waitFor(() => got.includes('after'));
            const stopped = new Promise((r) => ws.once('stopped', r));
            ws.refused('the platform said stop');
            assert.equal((await stopped).code, 'routes.refused');
            await assert.rejects(routes.open(ROUTE, target), (e) => e.code === 'routes.paused');
            assert.ok(n.reports.some((r) => r.location === 'lnk_b' && r.state === 'refused'));
        } finally { ws.close(); await chat.close(); }
    }],
    ['signed-in traffic is detected however it is written, and fails closed', async () => {
        const server = http.createServer((req, res) => res.end('ok'));
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;
        const n = fakeNetwork(route({ allow: [{ host: 'api.example.org', ports: [80] }, { host: 'chat.example.com', ports: [7000] }],
            locations: [{ id: 'lnk_c', label: 'community', region: 'eu' }, { id: 'lnk_n', region: 'eu' }, { id: 'lnk_o', label: 'official', region: 'eu' }] }));
        const f = fakeLocations(port);
        const routes = createRoutes({ client: n.client, dial: f.dial });
        const last = () => f.dialed.at(-1);
        try {
            await (await routes.fetch(ROUTE, 'http://api.example.org/', { signedIn: false, headers: { authorization: 'Bearer x' } })).text();
            assert.equal(last(), 'lnk_o', 'signedIn: false does not unsign an Authorization header');
            await (await routes.fetch(ROUTE, 'http://user:secret@api.example.org/')).text();
            assert.equal(last(), 'lnk_o', 'a password in the URL is signed-in traffic');
            await new Promise((resolve, reject) => {
                http.get('http://api.example.org/', { agent: routes.agent(ROUTE), headers: { Cookie: 'sid=x' } }, (res) => res.resume().on('end', resolve)).on('error', reject);
            });
            assert.equal(last(), 'lnk_o', 'agent() sees the request headers');
            await (await routes.fetch(ROUTE, 'http://api.example.org/')).text();
            assert.equal(last(), 'lnk_c', 'signed-out traffic may use any location');
            const before = f.dialed.length;
            const ws = routes.webSocket(ROUTE, 'ws://chat.example.com:7000/', { WebSocket: LineSocket, headers: { Authorization: 'Bearer x' } });
            const where = await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('stopped', reject); });
            ws.close();
            assert.equal(where.id, 'lnk_o', 'webSocket headers make it signed-in');
            assert.deepEqual(f.dialed.slice(before), ['lnk_o']);
            assert.ok(!f.dialed.includes('lnk_n'), 'a location without a label is not official');
        } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
    }],

    ['a refusal that lands while another open is under way stops that one too', async () => {
        const chat = await chatServer();
        const n = fakeNetwork(route({ locations: [{ id: 'lnk_s', label: 'official' }, { id: 'lnk_r', label: 'official' }, { id: 'lnk_c', label: 'official' }] }));
        const f = fakeLocations(chat.port);
        let release;
        const held = new Promise((r) => { release = r; });
        const dialed = [];
        const dial = async (o) => {
            dialed.push(o.location.id);
            if (o.location.id === 'lnk_s') { await held; throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }); }
            if (o.location.id === 'lnk_r') throw Object.assign(new Error('banned'), { status: 403 });
            return f.dial(o);
        };
        const routes = createRoutes({ client: n.client, dial });
        try {
            const b = routes.open(ROUTE, { ...target, exclude: ['lnk_r'] }).then((o) => { o.socket.destroy(); return o; });
            await waitFor(() => dialed.includes('lnk_s'));
            await assert.rejects(routes.open(ROUTE, { ...target, exclude: ['lnk_s'] }), (e) => e.code === 'routes.refused');
            release();
            await assert.rejects(b, (e) => e.code === 'routes.paused');
            assert.ok(!dialed.includes('lnk_c'), 'no other location is tried once the route is paused');
        } finally { await chat.close(); }
    }],

    ['Events envelopes from Network pause and lift the route; others are ignored', async () => {
        const chat = await chatServer();
        const n = fakeNetwork(route()), f = fakeLocations(chat.port);
        const routes = createRoutes({ client: n.client, dial: f.dial });
        try {
            routes.handleEvent({ event_type: 'network.route.refused', source: 'network', subject: { type: 'route', id: ROUTE },
                payload: { name: ROUTE, location: 'lnk_a', code: 'http_403', at: '2026-12-22T00:00:00Z' } });
            await assert.rejects(routes.open(ROUTE, target), (e) => e.code === 'routes.paused');
            routes.handleEvent({ event_type: 'network.route.changed', source: 'community', payload: { name: ROUTE, change: 'resumed' } });
            assert.notEqual(routes.paused(ROUTE), null, 'only Network may lift a pause');
            routes.handleEvent({ event: { event_type: 'network.route.changed', source: 'network', payload: { route: ROUTE, change: 'resumed' } } });
            assert.equal(routes.paused(ROUTE), null, 'route.changed from Network lifts it');
            (await routes.open(ROUTE, target)).socket.destroy();
            routes.handleEvent({ event_type: 'network.route.refused', source: 'chat', payload: { name: ROUTE, location: 'lnk_a', code: 'x' } });
            assert.equal(routes.paused(ROUTE), null, 'a refusal from another service is ignored');
        } finally { await chat.close(); }
    }],
]);
