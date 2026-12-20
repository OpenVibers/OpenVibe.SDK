'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createServer, request } = require('node:http');
const { run } = require('./helpers');
const { collect } = require('openvibe-sdk/analytics');

const SITE = 'openvibe.test';
const PATH = '/api/v1/analytics/ingest';
const ACCOUNT = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const VISITOR = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TIME = Date.parse('2026-12-19T03:00:00.000Z');
const defer = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };

function setup(options = {}) {
    const batches = [];
    const middleware = collect({
        ingestUrl: `https://network.test${PATH}`, site: SITE, visitorKey: new Uint8Array(32).fill(23),
        now: () => TIME, getServiceToken: () => 'fixture-service-token', flushIntervalMs: 60000,
        async fetch(url, init) {
            assert.equal(url, `https://network.test${PATH}`);
            assert.equal(init.method, 'POST');
            assert.equal(init.redirect, 'error');
            assert.equal(init.headers.get('content-type'), 'application/json');
            assert.equal(init.headers.get('authorization'), 'Bearer fixture-service-token');
            assert.equal(init.headers.get('cookie'), null);
            batches.push(JSON.parse(init.body));
            return new Response(null, { status: 202 });
        },
        ...options,
    });
    return { middleware, batches, all: () => batches.flatMap((batch) => batch.events) };
}

/** A dependency-free Express-shaped fake. The local HTTP tests use actual ServerResponse below. */
function emit(middleware, { req: input = {}, dispatch, finish = true, twice = false } = {}) {
    const req = {
        url: '/items/never-a-label', method: 'GET', headers: {}, socket: { remoteAddress: '192.0.2.1' }, ...input,
    };
    const res = Object.assign(new EventEmitter(), {
        statusCode: 200, getHeader: () => 'text/html', write() { return true; }, end() {},
    });
    middleware(req, res, () => {
        if (twice) middleware(req, res, () => {});
        if (dispatch) dispatch(req, res);
        else req.route = { path: '/items/:slug' };
        if (finish) res.emit('finish');
        else res.emit('close');
    });
    return { req, res };
}

async function listen(handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        server, url: `http://127.0.0.1:${server.address().port}`,
        close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); },
    };
}

run([
    ['exports the same module from the SDK root and Node subpath; no-op when unset', async () => {
        assert.equal(require('openvibe-sdk').analytics.collect, collect);
        assert.equal((await import('openvibe-sdk/analytics')).collect, collect);
        assert.equal(require('../browser').analytics, undefined);
        const before = process.env.ANALYTICS_INGEST_URL;
        delete process.env.ANALYTICS_INGEST_URL;
        try {
            const unusedOptions = { get visitorKey() { throw new Error('not read'); } };
            const m = collect(unusedOptions);
            let called = 0;
            m(null, null, () => called++);
            assert.equal(called, 1);
            assert.equal(m.recordUpgrade(null, {}), false);
            assert.equal(m.track('went_live', { title: 'Launch' }), false, 'track on a disabled collector accepts nothing');
            assert.throws(() => m.track('bad name!', {}), /invalid or missing event name/);
            await m.flush();
            await m.stop();
            assert.deepEqual(m.stats(), { captured: 0, delivered: 0, dropped: 0, failedBatches: 0, buffered: 0 });
        } finally {
            if (before !== undefined) process.env.ANALYTICS_INGEST_URL = before;
        }
        assert.throws(() => setup({ ingestUrl: 'http://analytics.test/ingest' }), /invalid or missing ingestUrl/);
        assert.throws(() => setup({ ingestUrl: 'https://analytics.test/ingest?extra=yes' }), /invalid or missing ingestUrl/);
        assert.throws(() => setup({ visitorKey: 'not-a-key' }), /invalid or missing visitorKey/);
        assert.throws(() => setup({ getServiceToken: undefined }), /invalid or missing getServiceToken/);
        assert.throws(() => setup({ countryHeader: 'cf-ipcountry' }), /invalid or missing trusted countryHeader/);
    }],
    ['keeps exact event fields; no raw URLs, headers, query, accounts, addresses, UA or bodies', async () => {
        const { middleware: m, all, batches } = setup({
            utmAllowlist: { source: ['launch'], medium: ['social'], campaign: ['summer_2026'] },
            identify: (req) => req.account ? { account: req.account } : null,
            countryHeader: 'cf-ipcountry', isTrustedEdge: (req) => req.verifiedPeer === true,
        });
        const req = {
            originalUrl: '/items/private-slug?utm_source=launch&utm_medium=social&utm_medium=spam&utm_campaign=summer_2026&ref=private-query',
            headers: {
                'user-agent': 'Mozilla/5.0 (Windows NT) raw-ua-marker',
                referer: 'https://NEWS.Example.test:8443/private-ref?q=private-ref-q',
                authorization: 'Bearer incoming-not-a-service-token', cookie: 'private-cookie',
                'cf-ipcountry': 'us', 'x-forwarded-for': '198.51.100.1',
            },
            body: { something: 'private-request-body' }, verifiedPeer: true,
        };
        emit(m, { twice: true, req, dispatch: (r, res) => {
            r.route = { path: '/items/:slug' };
            r.account = ACCOUNT; // Assigned by the service after collector middleware ran.
            res.statusCode = 201;
            res.write('é');
            res.end(Buffer.from('private-response'));
        } });
        assert.equal(all().length, 0, 'no synchronous delivery in the request callback');
        await m.flush();
        assert.deepEqual(Object.keys(batches[0]), ['events']);
        assert.equal(all().length, 1, 'adding the same collector twice still emits once');
        const event = all()[0];
        assert.match(event.id, UUID);
        assert.match(event.session, UUID);
        assert.match(event.visitor, VISITOR);
        const { id, session, visitor, duration_ms, ...fields } = event;
        assert.ok(Number.isSafeInteger(duration_ms) && duration_ms >= 0);
        assert.deepEqual(fields, {
            time: new Date(TIME).toISOString(), site: SITE, route: '/items/:slug', method: 'GET',
            status: 201, bytes: 18, kind: 'page', client_class: 'browser', device_class: 'desktop',
            referrer_host: 'news.example.test', utm: { source: 'launch', campaign: 'summer_2026' },
            country: 'US', account: ACCOUNT, anonymous: false,
        });
        for (const raw of ['private-', 'incoming-not', '198.51.100.1', '192.0.2.1', 'raw-ua-marker', 'verifiedPeer']) {
            assert.ok(!JSON.stringify(event).includes(raw), raw);
        }
        await m.stop();
    }],
    ['trusts authenticated classification and configured edge only; does not count its own ingest', async () => {
        let identifications = 0;
        const { middleware: m, all } = setup({
            identify(req) {
                identifications++;
                if (req.authenticated) return { clientClass: 'api_key', account: ACCOUNT };
                if (req.url === '/invalid-account') return { clientClass: 'imposter', account: 'email@example.test' };
                return undefined;
            },
            countryHeader: 'cf-ipcountry', isTrustedEdge: () => false,
        });
        const cases = [
            ['Googlebot/2.1', 'bot', 'other'],
            ['OpenVibe.Link/1', 'link', 'desktop'], ['OpenVibe.Android/1', 'android', 'mobile'],
            ['OpenVibe.CLI/1', 'cli', 'other'], ['OpenVibe.Agent/1', 'agent', 'other'],
            ['Mozilla/5.0 (Linux; Android 15) Chrome/126 Mobile', 'browser', 'mobile'],
            ['Mozilla/5.0 (Linux; Android 15) Chrome/126', 'browser', 'tablet'],
            ['curl/8.1', 'unknown', 'unknown'],
        ];
        for (const [ua] of cases) emit(m, { req: { headers: {
            'user-agent': ua, 'cf-ipcountry': 'US', authorization: 'Bearer fixture', 'x-client-class': 'api_key',
        } } });
        emit(m, { req: { authenticated: true } });
        emit(m, { req: { url: '/invalid-account', headers: { referer: 'https://user@example.test/private' } } });
        emit(m, { req: { url: PATH + '/?diagnostic=fixture' } });
        await m.flush();
        const events = all();
        assert.equal(identifications, 10);
        assert.deepEqual(events.slice(0, 8).map((e) => [e.client_class, e.device_class]), cases.map(([, c, d]) => [c, d]));
        assert.ok(events.every((e) => e.country === null));
        assert.deepEqual(events.slice(-2).map((e) => [e.client_class, e.account, e.referrer_host]), [
            ['api_key', ACCOUNT, null], ['unknown', null, null],
        ]);
        await m.stop();
    }],
    ['DNT and GPC still count, but neither resolves nor updates any person or attribution state', async () => {
        let now = TIME;
        let accounts = 0;
        let addresses = 0;
        const { middleware: m, all } = setup({
            now: () => now,
            identify() { accounts++; return { account: ACCOUNT, clientClass: 'api_key' }; },
            clientIp(req) { addresses++; return req.socket.remoteAddress; },
            countryHeader: 'cf-ipcountry', isTrustedEdge: (req) => req.peerVerified === true,
            utmAllowlist: { source: ['newsletter'] },
        });
        emit(m, { req: { url: '/items/id?utm_source=newsletter', headers: { dnt: '0', 'sec-gpc': '0' } } });
        now += 29 * 60 * 1000;
        for (const header of [{ dnt: '1' }, { 'sec-gpc': '1' }]) {
            emit(m, { req: {
                peerVerified: true, originalUrl: '/items/private-item?utm_source=newsletter',
                headers: {
                    ...header, referer: 'https://private-source.test/link', 'cf-ipcountry': 'GB',
                    'user-agent': 'Mozilla/5.0 (Linux; Android 15) Chrome/126 Mobile',
                    authorization: 'Bearer private-incoming',
                },
            }, dispatch: (req, res) => {
                req.route = { path: '/items/:id' };
                res.statusCode = 203;
                res.end('ok');
            } });
        }
        // The same rule applies to the separate, explicit WebSocket handshake hook.
        assert.equal(m.recordUpgrade({ method: 'GET', headers: { 'sec-gpc': '1', 'user-agent': 'Googlebot/2.1' } }, {
            route: '/socket/:room', status: 101, durationMs: 2,
        }), true);
        now += 60 * 1000;
        emit(m);
        await m.flush();
        assert.deepEqual([accounts, addresses], [2, 2], 'neither identity nor the client address hook is used for anonymous requests');
        assert.deepEqual(m.stats(), { captured: 5, delivered: 5, dropped: 0, failedBatches: 0, buffered: 0 });
        const [first, dnt, gpc, socket, after] = all();
        assert.deepEqual([first.anonymous, first.account, first.utm.source], [false, ACCOUNT, 'newsletter']);
        assert.equal(first.visitor, after.visitor);
        assert.notEqual(first.session, after.session, 'anonymous activity did not stretch the 30-minute session');
        for (const anonymous of [dnt, gpc, socket]) {
            assert.deepEqual([anonymous.anonymous, anonymous.visitor, anonymous.session,
                anonymous.account, anonymous.referrer_host, anonymous.utm], [true, null, null, null, null, {}]);
            assert.match(anonymous.id, UUID);
            assert.doesNotMatch(JSON.stringify(anonymous), /private-|newsletter/);
        }
        for (const event of [dnt, gpc]) {
            assert.deepEqual([event.site, event.route, event.method, event.status, event.bytes, event.kind,
                event.client_class, event.device_class, event.country],
            [SITE, '/items/:id', 'GET', 203, 2, 'page', 'browser', 'mobile', 'GB']);
            assert.equal(event.time, new Date(TIME + (29 * 60 * 1000)).toISOString());
            assert.ok(Number.isSafeInteger(event.duration_ms) && event.duration_ms >= 0);
        }
        assert.equal(socket.client_class, 'bot');
        await m.stop();
    }],
    ['classifies HTTP kinds and explicit WebSocket handshakes without saving concrete paths', async () => {
        const { middleware: m, all } = setup({
            describeRequest(req) { if (req.serviceRoute) return { route: req.serviceRoute, kind: req.serviceKind }; },
            identify: async () => { throw new Error('async hook is not a trusted result'); },
        });
        emit(m, { req: { url: '/api/users/secret' }, dispatch: (req) => { req.route = { path: '/users/:id' }; } });
        emit(m, { req: { url: '/static/private-logo.svg' }, dispatch: (req, res) => {
            res.getHeader = () => 'image/svg+xml';
        } });
        emit(m, { dispatch: (req, res) => { req.route = { path: /^\/private/ }; res.getHeader = () => 'application/atom+xml'; } });
        emit(m, { req: { method: 'POST', serviceRoute: '/v1/campaign-impression', serviceKind: 'beacon' } });
        emit(m, { req: { method: 'HEAD' }, dispatch: (req, res) => { req.route = { path: ['/one', '/two'] }; res.end('not sent'); } });
        const abandoned = emit(m, { finish: false });
        assert.equal(m.recordUpgrade(abandoned.req, { route: '/socket/:room', status: 101, durationMs: 5 }), false);
        const upgrade = { url: '/socket/secret', method: 'GET', socket: { remoteAddress: '192.0.2.1' } };
        assert.equal(m.recordUpgrade(upgrade, { route: '/socket/:room', status: 101, durationMs: 5 }), true);
        assert.equal(m.recordUpgrade(upgrade, { route: '/socket/:room', status: 101, durationMs: 7 }), false);
        await m.flush();
        assert.deepEqual(all().map((e) => [e.kind, e.route, e.bytes]), [
            ['api', '/users/:id', 0], ['asset', null, 0], ['feed', null, 0],
            ['beacon', '/v1/campaign-impression', 0], ['page', null, 0], ['websocket', '/socket/:room', 0],
        ]);
        assert.equal(all().at(-1).status, 101);
        assert.equal(all().at(-1).duration_ms, 5);
        assert.ok(!JSON.stringify(all()).includes('private'));
        await m.stop();
    }],
    ['rotates at UTC midnight, groups only within a 30-minute inactivity gap, and bounds session state', async () => {
        let now = Date.parse('2026-12-19T22:30:00.000Z');
        const { middleware: m, all } = setup({ maxSessions: 1, now: () => now });
        const ua = 'Mozilla/5.0';
        emit(m, { req: { headers: { 'user-agent': ua } } });
        now += 29 * 60 * 1000;
        emit(m, { req: { headers: { 'user-agent': ua, 'x-forwarded-for': '203.0.113.8' }, socket: { remoteAddress: '::ffff:192.0.2.1' } } });
        now += 30 * 60 * 1000;
        emit(m, { req: { headers: { 'user-agent': ua } } });
        emit(m, { req: { headers: { 'user-agent': ua }, socket: { remoteAddress: '192.0.2.2' } } });
        emit(m, { req: { headers: { 'user-agent': ua } } });
        now = Date.parse('2026-12-20T00:00:00.000Z');
        emit(m, { req: { headers: { 'user-agent': ua } } });
        emit(m, { req: { socket: {}, headers: { 'user-agent': ua, 'x-forwarded-for': '192.0.2.1' } } });
        await m.flush();
        const [first, same, expired, second, evicted, midnight, unknown] = all();
        assert.equal(first.visitor, same.visitor);
        assert.equal(first.session, same.session);
        assert.equal(expired.visitor, first.visitor);
        assert.notEqual(expired.session, first.session);
        assert.notEqual(second.visitor, first.visitor);
        assert.equal(evicted.visitor, first.visitor);
        assert.notEqual(evicted.session, expired.session);
        assert.notEqual(midnight.visitor, first.visitor);
        assert.notEqual(midnight.session, evicted.session);
        assert.equal(unknown.visitor, null);
        assert.equal(unknown.session, null);
        await m.stop();
    }],
    ['batches under backpressure, counts in-flight against the bound and drops without blocking', async () => {
        const sent = [], blocked = defer(), entered = defer();
        const { middleware: m } = setup({
            batchSize: 2, maxBuffered: 3,
            async fetch(_url, init) {
                sent.push(JSON.parse(init.body).events);
                if (sent.length === 1) {
                    entered.resolve();
                    await blocked.p;
                }
                return new Response(null, { status: 202 });
            },
        });
        emit(m);
        emit(m);
        const flush = m.flush();
        await entered.p;
        emit(m);
        emit(m);
        assert.deepEqual(m.stats(), { captured: 4, delivered: 0, dropped: 1, failedBatches: 0, buffered: 3 });
        assert.equal(m.flush(), flush);
        blocked.resolve();
        await flush;
        await m.flush();
        assert.deepEqual(sent.map((group) => group.length), [2, 1]);
        assert.equal(new Set(sent.flat().map((e) => e.id)).size, 3);
        assert.deepEqual(m.stats(), { captured: 4, delivered: 3, dropped: 1, failedBatches: 0, buffered: 0 });
        emit(m);
        const stop = m.stop();
        assert.equal(m.stop(), stop);
        emit(m);
        await stop;
        assert.equal(m.stats().delivered, 4);
        assert.equal(m.stats().captured, 5);
    }],
    ['on transport failure or credential deadline, drops only the attempted batch and keeps serving', async () => {
        let attempts = 0;
        const { middleware: m } = setup({ async fetch() {
            if (++attempts === 1) throw new Error('fixture unavailable');
            return new Response(null, { status: attempts === 2 ? 200 : 202 });
        } });
        emit(m);
        await m.flush();
        assert.deepEqual(m.stats(), { captured: 1, delivered: 0, dropped: 1, failedBatches: 1, buffered: 0 });
        emit(m);
        await m.flush();
        assert.deepEqual(m.stats(), { captured: 2, delivered: 0, dropped: 2, failedBatches: 2, buffered: 0 });
        emit(m);
        await m.flush();
        assert.deepEqual(m.stats(), { captured: 3, delivered: 1, dropped: 2, failedBatches: 2, buffered: 0 });
        await m.stop();

        const never = defer();
        const { middleware: timed } = setup({ timeoutMs: 15, getServiceToken: () => never.p });
        emit(timed);
        await timed.flush();
        assert.deepEqual(timed.stats(), { captured: 1, delivered: 0, dropped: 1, failedBatches: 1, buffered: 0 });
        never.resolve('late-unused-fixture-token');
        await timed.stop();
    }],
    ['a broken fetch that ignores abort cannot wedge the queue or multiply in-flight uploads', async () => {
        let calls = 0;
        const blocked = defer(), entered = defer();
        const { middleware: m } = setup({ timeoutMs: 25, async fetch(_url, init) {
            calls++;
            entered.resolve(init.signal);
            await blocked.p;
            return new Response(null, { status: 202 });
        } });
        emit(m);
        const failed = m.flush();
        const signal = await entered.p;
        await failed;
        assert.equal(signal.aborted, true);
        emit(m);
        await m.flush();
        assert.equal(calls, 1);
        assert.deepEqual(m.stats(), { captured: 2, delivered: 0, dropped: 2, failedBatches: 2, buffered: 0 });
        blocked.resolve();
        await m.stop();
    }],
    ['threshold schedules a batch without a flush() or any network in the response path', async () => {
        const sent = defer();
        const { middleware: m } = setup({ batchSize: 2, async fetch(_url, init) {
            sent.resolve(JSON.parse(init.body).events);
            return new Response(null, { status: 202 });
        } });
        // The production timer is unref'd: hold the harness alive until its completion marker.
        const keepAlive = setTimeout(() => sent.resolve([]), 1000);
        try {
            emit(m);
            emit(m);
            assert.equal(m.stats().delivered, 0);
            assert.equal((await sent.p).length, 2);
            await m.stop();
        } finally { clearTimeout(keepAlive); }
    }],
    ['actual HTTP writes count UTF-8 plus chunk bytes; an abort does not produce a finished event', async () => {
        const { middleware: m, all } = setup();
        const closed = defer();
        const app = await listen((req, res) => m(req, res, () => {
            req.route = { path: '/items/:id' };
            res.setHeader('content-type', 'text/html; charset=utf-8');
            if (req.url === '/abort') {
                res.once('close', () => closed.resolve(res.writableFinished));
                res.write('partial output');
            } else {
                res.write('é', 'utf8');
                res.end(new Uint8Array([65, 66, 67]));
            }
        }));
        try {
            const response = await fetch(app.url + '/items/fixture');
            assert.equal(await response.text(), 'éABC');
            const client = request(app.url + '/abort', (res) => {
                res.once('data', () => res.destroy());
            });
            client.on('error', () => {});
            client.end();
            assert.equal(await closed.p, false);
            await m.flush();
            assert.deepEqual(all().map((e) => [e.route, e.bytes]), [['/items/:id', 5]]);
        } finally { await m.stop(); await app.close(); }
    }],
    ['does not redirect internal analytics or its service credential to another endpoint', async () => {
        let redirected = 0;
        const receiver = await listen((_req, res) => { redirected++; res.end(); });
        const redirect = await listen((_req, res) => { res.writeHead(307, { location: receiver.url }); res.end(); });
        const m = collect({
            ingestUrl: redirect.url + PATH, site: SITE, visitorKey: new Uint8Array(32).fill(7),
            getServiceToken: () => 'fixture-only', timeoutMs: 2000,
        });
        try {
            emit(m);
            await m.flush();
            assert.equal(redirected, 0);
            assert.equal(m.stats().failedBatches, 1);
        } finally { await m.stop(); await redirect.close(); await receiver.close(); }
    }],
    ['track(): product events ride the same pipeline, sanitized, bounded and never throwing on bad props', async () => {
        const { middleware, all } = setup();
        assert.equal(middleware.track('checkout.completed', { plan: 'pro', total: 2599, gifts: 2, nested: { x: 1 }, 'bad key': 1, long: 'x'.repeat(101), nan: NaN }), true);
        assert.equal(middleware.track('went_live', { title: 'Launch day' }, {
            route: '/streams/:id', clientClass: 'browser', deviceClass: 'desktop', account: ACCOUNT,
            visitor: 'a'.repeat(64), session: '0123456789abcdef0123456789abcdef',
        }), true);
        assert.equal(middleware.track('went_live', {}, { account: 'not-an-account', route: 'no-slash' }), true);
        assert.equal(middleware.track('page.shared', {}, { anonymous: true, account: ACCOUNT, visitor: 'b'.repeat(64) }), true);
        assert.throws(() => middleware.track('bad name!', {}), /invalid or missing event name/);
        assert.throws(() => middleware.track('', {}), /invalid or missing event name/);
        await middleware.flush();
        const evs = all();
        assert.equal(evs.length, 4);
        const [first, second, third, fourth] = evs;
        assert.equal(first.event, 'checkout.completed');
        assert.deepEqual(first.props, { plan: 'pro', total: 2599, gifts: 2 }, 'only flat scalar props survive, each within its bound');
        assert.equal(first.kind, 'beacon');
        assert.deepEqual([first.method, first.status, first.duration_ms, first.bytes, first.route], [null, null, null, null, null]);
        assert.deepEqual([first.client_class, first.device_class, first.account, first.visitor, first.session, first.anonymous],
            ['unknown', 'unknown', null, null, null, false]);
        assert.equal(second.route, '/streams/:id');
        assert.deepEqual([second.client_class, second.device_class, second.account, second.visitor, second.session],
            ['browser', 'desktop', ACCOUNT, 'a'.repeat(64), '0123456789abcdef0123456789abcdef']);
        assert.deepEqual([third.account, third.route], [null, null], 'invalid account/route drop those fields, not the event');
        assert.deepEqual([fourth.anonymous, fourth.account, fourth.visitor, fourth.session], [true, null, null, null],
            'anonymous track events carry no identity or attribution');
        await middleware.stop();
        assert.equal(middleware.track('went_live', {}), false, 'a stopped collector accepts nothing');
    }],
    ['track(): product rows never sink ordinary analytics against a Network-faithful validator', async () => {
        // Mirrors Network p1-store.validateBatch on the points that discriminate the contract: exact
        // 17-field rows, non-null method/status/duration, known kind/client/device enums, and
        // anonymous rows carrying no ids. Ordinary-only, product-only and mixed windows are all run
        // against it (the permissive sink above always returns 202 and proved none of this).
        const FIELDS = 'id time site route method status duration_ms bytes kind client_class device_class referrer_host utm country visitor session account anonymous'.split(' ');
        const KINDS = new Set('page api asset websocket feed beacon'.split(' '));
        const CLIENTS = new Set('browser link android cli api_key agent bot unknown'.split(' '));
        const DEVICES = new Set('desktop mobile tablet other unknown'.split(' '));
        const networkAccepts = (events) => Array.isArray(events) && events.length >= 1 && events.length <= 100 && events.every((e) =>
            e && Object.keys(e).length === FIELDS.length && FIELDS.every((k) => Object.hasOwn(e, k)) &&
            UUID.test(e.id) && KINDS.has(e.kind) && CLIENTS.has(e.client_class) && DEVICES.has(e.device_class) &&
            typeof e.method === 'string' && Number.isInteger(e.status) && e.status >= 100 && e.status <= 599 &&
            Number.isInteger(e.duration_ms) && typeof e.anonymous === 'boolean' &&
            (!e.anonymous || (!e.visitor && !e.session && !e.account)));
        const sent = [];
        const middleware = collect({
            ingestUrl: `https://network.test${PATH}`, site: SITE, visitorKey: new Uint8Array(32).fill(23),
            now: () => TIME, getServiceToken: () => 'fixture-service-token', flushIntervalMs: 60000,
            async fetch(_url, init) {
                const body = JSON.parse(init.body);
                const ok = networkAccepts(body.events);
                sent.push({ ok, events: body.events });
                return new Response(null, { status: ok ? 202 : 400 });
            },
        });
        try {
            emit(middleware);
            await middleware.flush();
            assert.deepEqual(sent.map((s) => [s.ok, s.events.length]), [[true, 1]], 'ordinary capture alone is accepted');
            assert.equal(middleware.track('checkout.completed', { plan: 'pro' }), true);
            await middleware.flush();
            assert.deepEqual(sent.map((s) => [s.ok, s.events.length]), [[true, 1], [false, 1]], 'a product row alone drops only itself');
            emit(middleware);
            assert.equal(middleware.track('went_live', { title: 'Launch' }), true);
            await middleware.flush();
            assert.deepEqual(sent.slice(2).map((s) => [s.ok, s.events.length]), [[true, 1], [false, 1]],
                'mixed window: capture batch lands, product batch separate');
            assert.equal(sent[2].events[0].route, '/items/:slug');
            assert.equal(middleware.stats().delivered, 2, 'track() can no longer drop ordinary analytics');
            const { middleware: permissive, all } = setup();
            permissive.track('page.shared', { email: 'someone@example.com', ref: 'https://example.com/x', who: ACCOUNT, plan: 'pro' },
                { anonymous: true, visitor: 'b'.repeat(64), route: `/u/${ACCOUNT}` });
            permissive.track('went_live', { note: `owner ${ACCOUNT} here` }, { route: '/streams/0123456789abcdef0123456789abcdef' });
            await permissive.flush();
            const [anon, named] = all();
            assert.deepEqual([anon.route, anon.props, anon.visitor, anon.account], [null, { plan: 'pro' }, null, null],
                'anonymous rows carry no ids in route or props either');
            assert.deepEqual([named.route, named.props], [null, {}], 'concrete id paths and id-bearing strings drop');
            await permissive.stop();
        } finally { await middleware.stop(); }
    }],
]);
