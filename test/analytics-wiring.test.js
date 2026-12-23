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

const until = async (ready) => { while (!ready()) await new Promise((r) => { setImmediate(r); }); };

/** One request as Express leaves it when the response ends: the prefix as requested, the route as written. */
function visit(traffic, url, { base = '', route, ip = '203.0.113.10', headers = {}, app } = {}) {
    const req = {
        method: 'GET', originalUrl: url, url, baseUrl: base, headers: { 'user-agent': UA, ...headers },
        socket: { remoteAddress: '127.0.0.1' }, ips: ip ? [ip] : [], ip: ip || '127.0.0.1', app,
    };
    const res = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => 'text/html', write() { return true; }, end() {} });
    traffic(req, res, () => { if (route) req.route = typeof route === 'object' && !Array.isArray(route) ? route : { path: route }; res.emit('finish'); });
}

/**
 * An Express 4 app's router as Express 4.21 leaves it: each layer holds the regular expression path-to-regexp 0.1.12 built for it
 * (`new RegExp('^' + source, flags)`), a route layer its Route, a mount layer its Router's stack.
 */
const layer = (source, flags, more) => ({ regexp: new RegExp(source, flags), ...more });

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
            ['/list', { route: ['/browse/:page?', '/list/:page?'] }, '/list/:page'],
            ['/api/v1/list/', { base: '/api/v1', route: ['/browse/:page?', '/list/:page?'] }, '/api/v1/list/:page'],
            ['/notes/a.txt', { route: ['/notes/:slug.json', '/notes/:slug.txt'] }, '/notes/:slug.txt'],
            ['/notes/a.json', { route: ['/notes/:slug.txt', '/notes/:slug.json'] }, '/notes/:slug.json'],
            ['/n/42', { route: ['/n/:word([a-z]+)', '/n/:num(\\d+)'] }, '/n/:num'],
            ['/files/a/b', { route: ['/file/*', '/files/*'] }, '/files/*'],
            ['/gone', { route: ['/here', /never/] }, null],
            ['/u/alex/clips/9', { base: '/u/alex', route: ['/pics/:id', '/clips/:id?'] }, '/u/:name/clips/:id'],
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
    ['aliases and mounts resolve by Express\'s own rules: optional dots, the router\'s case and strictness, nested mounts', async () => {
        const { traffic, events } = setup({ mounts: ['/u/:name'] });
        // Plain requests (no app to read): Express's defaults, any case, an optional trailing slash.
        visit(traffic, '/notes/a', { route: ['/notes/:slug.:ext?', '/notes/*'] });
        visit(traffic, '/notes/a.md', { route: ['/notes/:slug.:ext?', '/notes/*'] });
        visit(traffic, '/DOCS', { route: ['/Docs', '/docs'] });
        // express.Router({ caseSensitive: true, strict: true }) mounted with app.use('/api', …), routes ['/Docs', '/docs'] and ['/a/:x/', '/a/:y'].
        const docs = { path: ['/Docs', '/docs'] };
        const items = { path: ['/a/:x/', '/a/:y'] };
        const strictRouter = { stack: [
            layer('^/Docs$|^/docs$', '', { route: docs }),
            layer('^/a(?:/([^/]+?))/$|^/a(?:/([^/]+?))$', '', { route: items }),
        ] };
        // app.use('/api', apiRouter); apiRouter.use('/u/:name', userRouter); userRouter.get(['/pics/:id', '/clips/:id?'], …)
        const clips = { path: ['/pics/:id', '/clips/:id?'] };
        const userRouter = { stack: [layer('^/pics(?:/([^/]+?))/?$|^/clips(?:/([^/]+?))?/?$', 'i', { route: clips })] };
        const apiRouter = { stack: [layer('^/u(?:/([^/]+?))/?(?=/|$)', 'i', { handle: userRouter })] };
        const app = { _router: { stack: [
            layer('^/?(?=/|$)', 'i', { handle: { stack: [] } }),
            layer('^/api/?(?=/|$)', 'i', { handle: strictRouter }),
            layer('^/api/?(?=/|$)', 'i', { handle: apiRouter }),
        ] } };
        visit(traffic, '/api/docs', { base: '/api', route: docs, app });
        visit(traffic, '/api/a/1', { base: '/api', route: items, app });
        visit(traffic, '/api/u/alex/clips/9', { base: '/api/u/alex', route: clips, app });
        await traffic.stop();
        assert.deepEqual(events.map((e) => e.route), [
            '/notes/:slug.:ext', '/notes/:slug.:ext', '/Docs', '/api/docs', '/api/a/:y', '/api/u/:name/clips/:id',
        ]);
        assert.doesNotMatch(JSON.stringify(events), /alex/);
    }],
    ['an array mount keeps each declared prefix apart: /shops and /stores are two labels, with or without the app to read', async () => {
        // app.use(['/shops', '/stores'], shopRouter): Express 4.21 makes ONE layer, "(?:^\\/shops\\/?(?=\\/|$)|^\\/stores\\/?(?=\\/|$))".
        const both = '(?:^\\/shops\\/?(?=\\/|$)|^\\/stores\\/?(?=\\/|$))';
        const item = { path: '/items/:id' };
        const router = { stack: [layer('^\\/items(?:/([^/]+?))/?$', 'i', { route: item })] };
        const app = { _router: { stack: [layer(both, 'i', { handle: router })] } };
        for (const mounts of [[['/shops', '/stores']], ['/shops', '/stores'], [['/stores'], '/shops']]) {
            const { traffic, events } = setup({ mounts });
            visit(traffic, '/shops/items/1', { base: '/shops', route: item, app });
            visit(traffic, '/stores/items/2', { base: '/stores', route: item, app });
            visit(traffic, '/STORES/items/3', { base: '/STORES', route: item, app });
            await traffic.stop();
            assert.deepEqual(events.map((e) => e.route), ['/shops/items/:id', '/stores/items/:id', '/stores/items/:id']);
        }
        // Undeclared, the words are not fixed and stay one generic label (nothing is guessed from the address); a declared one beside it is kept.
        const { traffic, events } = setup({ mounts: [['/shops', '/stores']] });
        const other = { stack: [layer('^\\/items(?:/([^/]+?))/?$', 'i', { route: item })] };
        const second = { _router: { stack: [layer('^\\/alex\\/?(?=\\/|$)', 'i', { handle: other })] } };
        visit(traffic, '/alex/items/1', { base: '/alex', route: item, app: second });
        // No app to read: the declared array still resolves each prefix.
        visit(traffic, '/stores/items/2', { base: '/stores', route: item });
        visit(traffic, '/shops/items/2', { base: '/shops', route: item });
        await traffic.stop();
        assert.deepEqual(events.map((e) => e.route), ['/:mount/items/:id', '/stores/items/:id', '/shops/items/:id']);
        assert.doesNotMatch(JSON.stringify(events), /alex/);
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
    ['a stalled ingest cannot hold the shutdown, and nothing is sent after it', async () => {
        const sent = [];
        const { traffic } = setup({ stopMs: 120, batchSize: 1, timeoutMs: 3000 },
            () => new Promise((resolve) => { sent.push(() => resolve(new Response(null, { status: 202 }))); }));
        visit(traffic, '/', { route: '/' });
        const sending = traffic.flush();
        visit(traffic, '/', { route: '/' });
        visit(traffic, '/', { route: '/' });
        await until(() => sent.length === 1);
        const from = performance.now();
        const first = traffic.stop();
        assert.equal(traffic.stop(), first);
        await first;
        assert.ok(performance.now() - from < 900, `took ${Math.round(performance.now() - from)} ms`);
        // the two that waited are dropped; the one on its way is still open, then counts as what became of it
        assert.deepEqual(traffic.stats(), { captured: 3, delivered: 0, dropped: 2, failedBatches: 0, buffered: 1 });
        sent[0]();
        await sending;
        assert.equal(sent.length, 1);
        assert.deepEqual(traffic.stats(), { captured: 3, delivered: 1, dropped: 2, failedBatches: 0, buffered: 0 });
        visit(traffic, '/', { route: '/' });
        assert.equal(traffic.stats().captured, 3);
    }],
    ['a token that arrives after the deadline starts no send', async () => {
        let give, asked = 0, posts = 0;
        const { traffic } = setup({
            stopMs: 60,
            async fetch(url) {
                if (!String(url).endsWith('/oauth/token')) { posts++; return new Response(null, { status: 202 }); }
                asked++;
                return new Promise((resolve) => {
                    give = () => resolve(new Response(JSON.stringify({ access_token: 'late', expires_in: 300 }), { status: 200 }));
                });
            },
        });
        visit(traffic, '/', { route: '/' });
        const sending = traffic.flush();
        await until(() => asked === 1);
        await traffic.stop();
        // what waited for a token is not kept past the deadline: it is dropped then, not when (or if) the token comes
        assert.deepEqual(traffic.stats(), { captured: 1, delivered: 0, dropped: 1, failedBatches: 1, buffered: 0 });
        give();
        await sending;
        assert.equal(posts, 0);
        const s = traffic.stats();
        assert.equal(s.captured, s.delivered + s.dropped + s.buffered);
        assert.equal(s.dropped, 1);
    }],
    ['the deadline is the time that passed, not its timer: a token answered past it starts no send', async () => {
        let give, asked = 0, posts = 0;
        const { traffic } = setup({
            stopMs: 5000,
            async fetch(url) {
                if (!String(url).endsWith('/oauth/token')) { posts++; return new Response(null, { status: 202 }); }
                asked++;
                return new Promise((resolve) => {
                    give = () => resolve(new Response(JSON.stringify({ access_token: 'late', expires_in: 300 }), { status: 200 }));
                });
            },
        });
        visit(traffic, '/', { route: '/' });
        const sending = traffic.flush();
        await until(() => asked === 1);
        const stopping = traffic.stop();
        // A busy event loop: the clock is past the deadline, the deadline's timer has not run yet.
        const realNow = performance.now;
        performance.now = () => realNow.call(performance) + 6000;
        try {
            give();
            await sending;
        } finally { delete performance.now; }
        await stopping;
        assert.equal(posts, 0);
        assert.deepEqual(traffic.stats(), { captured: 1, delivered: 0, dropped: 1, failedBatches: 1, buffered: 0 });
    }],
    ['a token ingest refuses twice is not kept for the next batch', async () => {
        const used = [];
        let issued = 0;
        const { traffic } = setup({
            async fetch(url, init) {
                if (String(url).endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: `svc-${++issued}`, expires_in: 3600 }), { status: 200 });
                used.push(new Headers(init.headers).get('authorization'));
                return new Response(null, { status: ['Bearer svc-1', 'Bearer svc-2'].includes(used.at(-1)) ? 401 : 202 });
            },
        });
        visit(traffic, '/', { route: '/' });
        await traffic.flush();
        visit(traffic, '/', { route: '/' });
        await traffic.flush();
        await traffic.stop();
        assert.deepEqual(used, ['Bearer svc-1', 'Bearer svc-2', 'Bearer svc-3']);
        assert.deepEqual(traffic.stats(), { captured: 2, delivered: 1, dropped: 1, failedBatches: 1, buffered: 0 });
    }],
    ['a token ingest refuses is replaced, for this batch and the next', async () => {
        const used = [];
        let issued = 0;
        const { traffic } = setup({
            async fetch(url, init) {
                if (String(url).endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: `svc-${++issued}`, expires_in: 3600 }), { status: 200 });
                used.push(new Headers(init.headers).get('authorization'));
                return new Response(null, { status: used.at(-1) === 'Bearer svc-1' && used.length > 1 ? 401 : 202 });
            },
        });
        for (let i = 0; i < 3; i++) { visit(traffic, '/', { route: '/' }); await traffic.flush(); }
        await traffic.stop();
        assert.deepEqual(used, ['Bearer svc-1', 'Bearer svc-1', 'Bearer svc-2', 'Bearer svc-2']);
        assert.deepEqual(traffic.stats(), { captured: 3, delivered: 3, dropped: 0, failedBatches: 0, buffered: 0 });
    }],
]);
