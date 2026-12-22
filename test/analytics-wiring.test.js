'use strict';

// analytics.forService: what 21 sites were each wiring by hand (12-20), with the four things every review sent back:
// visitors told apart by the proxied address only, off without credentials, labels with their mount prefix and no name in them,
// and a stop that never outlasts its deadline.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { run } = require('./helpers');
const { forService } = require('openvibe-sdk/analytics');

const INGEST = 'https://network.test/api/v1/analytics/ingest';
const KEY = Buffer.alloc(32, 9).toString('base64url');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0';
const env = { ANALYTICS_INGEST_URL: INGEST, ANALYTICS_VISITOR_KEY: KEY };
const full = { service: 'Tips', baseUrl: 'https://openvibe.tips', networkUrl: 'http://network.test/', clientId: 'tips', clientSecret: 'fixture', env };

function setup(options = {}, ingest = () => new Response(null, { status: 202 })) {
    const events = [], tokens = [], warned = [];
    const traffic = forService({
        ...full, flushIntervalMs: 60000, log: { warn: (m) => warned.push(m) },
        async fetch(url, init) {
            if (String(url).endsWith('/oauth/token')) {
                tokens.push([String(url), String(init.body)]);
                return new Response(JSON.stringify({ access_token: 'svc-1', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            assert.equal(String(url), INGEST);
            assert.equal(new Headers(init.headers).get('authorization'), 'Bearer svc-1');
            const answer = await ingest();
            events.push(...JSON.parse(init.body).events);
            return answer;
        },
        ...options,
    });
    return { traffic, events, tokens, warned };
}

/** One request as Express leaves it when the response ends: the prefix as requested, the route as written. */
function visit(traffic, url, { base = '', route, ip = '203.0.113.10', headers = {} } = {}) {
    const req = {
        method: 'GET', originalUrl: url, url, baseUrl: base, headers: { 'user-agent': UA, ...headers },
        socket: { remoteAddress: '127.0.0.1' }, ips: ip ? [ip] : [], ip: ip || '127.0.0.1',
    };
    const res = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => 'text/html', write() { return true; }, end() {} });
    traffic(req, res, () => { if (route) req.route = { path: route }; res.emit('finish'); });
}

run([
    ['labels carry the mount prefix and never a name', async () => {
        const { traffic, events, tokens } = setup({ mounts: ['/u/:name'], describe: (req) => (req.url === '/items.md' ? { route: '/items.md', kind: 'page' } : null) });
        const cases = [
            ['/api/v1/search?q=secret', { base: '/api/v1', route: '/search' }, '/api/v1/search'],
            ['/search?q=secret', { route: '/search' }, '/search'],
            ['/api/v1/items/42', { base: '/api/v1', route: '/items/:id(\\d+)' }, '/api/v1/items/:id'],
            ['/u/alex/clips', { base: '/u/alex', route: '/clips' }, '/u/:name/clips'],
            ['/alex/clips/7', { base: '/alex', route: '/clips/:id' }, '/:mount/clips/:id'],
            ['/auth', { base: '/auth', route: '/' }, '/auth'],
            ['/', { route: '/' }, '/'],
            ['/devblog', { route: ['/docs', '/devblog'] }, '/devblog'],
            ['/api/v1/tips/9', { base: '/api/v1', route: ['/tip/:id', '/tips/:id'] }, '/api/v1/tips/:id'],
            ['/list/2', { route: '/list/:page?' }, '/list/:page'],
            ['/x', { route: /x/ }, null],
            ['/nope/secret?token=raw', {}, null],
            ['/openapi.json', {}, '/openapi.json'],
            ['/llms-full.txt', {}, '/llms-full.txt'],
            ['/sitemap-alex.xml', {}, null],
            ['/items.md', {}, '/items.md'],
        ];
        for (const [url, how] of cases) visit(traffic, url, how);
        await traffic.stop();
        assert.deepEqual(events.map((e) => e.route), cases.map((c) => c[2]));
        assert.ok(events.every((e) => e.site === 'openvibe.tips' && e.account === null));
        assert.doesNotMatch(JSON.stringify(events), /alex|secret|token=|203\.0\.113|127\.0\.0\.1/);
        assert.equal(tokens.length, 1);
        assert.equal(tokens[0][0], 'http://network.test/oauth/token');
        assert.match(tokens[0][1], /network\.analytics\.ingest/);
    }],
    ['two people behind the proxy are two visitors; a direct request is nobody; DNT and GPC stay anonymous', async () => {
        const { traffic, events } = setup();
        visit(traffic, '/', { route: '/' });
        visit(traffic, '/', { route: '/', ip: '203.0.113.11' });
        visit(traffic, '/', { route: '/' });
        visit(traffic, '/', { route: '/', ip: null });
        visit(traffic, '/', { route: '/', headers: { dnt: '1' } });
        visit(traffic, '/', { route: '/', headers: { 'sec-gpc': '1' } });
        await traffic.stop();
        const [a, b, again, direct, dnt, gpc] = events;
        assert.match(a.visitor, /^[0-9a-f]{64}$/);
        assert.notEqual(a.visitor, b.visitor);
        assert.deepEqual([again.visitor, again.session], [a.visitor, a.session]);
        for (const e of [direct, dnt, gpc]) assert.deepEqual([e.visitor, e.session], [null, null]);
        assert.deepEqual([direct.anonymous, dnt.anonymous, gpc.anonymous], [false, true, true]);
    }],
    ['off without the address, in a drill, and (said once) when half set up', async () => {
        for (const options of [{ env: {} }, { drill: true }]) {
            const { traffic, warned } = setup(options);
            assert.equal(traffic, null);
            assert.deepEqual(warned, []);
        }
        const missing = [
            { clientSecret: '' }, { clientId: undefined }, { networkUrl: '' }, { env: { ANALYTICS_INGEST_URL: INGEST } },
            { env: { ...env, ANALYTICS_VISITOR_KEY: 'short' } }, { baseUrl: 'not an address' },
        ];
        for (const options of missing) {
            const { traffic, warned, tokens } = setup(options);
            assert.equal(traffic, null, JSON.stringify(options));
            assert.equal(warned.length, 1, JSON.stringify(options));
            assert.match(warned[0], /^\[Tips\] request analytics is off: /);
            assert.doesNotMatch(warned[0], /fixture/);
            assert.equal(tokens.length, 0);
        }
    }],
    ['a stalled ingest cannot hold the shutdown', async () => {
        const { traffic } = setup({ stopMs: 120 }, () => new Promise(() => {}));
        visit(traffic, '/', { route: '/' });
        const from = performance.now();
        const first = traffic.stop();
        assert.equal(traffic.stop(), first);
        await first;
        assert.ok(performance.now() - from < 900, `took ${Math.round(performance.now() - from)} ms`);
    }],
]);
