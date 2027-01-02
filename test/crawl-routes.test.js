'use strict';
/**
 * crawlRoutes: the route walker fixture has one of every trap -- nested routers with prefixes,
 * router.all, wrapped handlers, handler/path/mount arrays, RegExp route and mount paths, SSE,
 * redirect without following, a socket refusal, a timeout, a truncated body and one planted
 * secret leak -- and checks every cell was really asked and every finding is reported by name only.
 */
const assert = require('node:assert/strict');
const express = require('express');
const { run } = require('./helpers');
const { crawlRoutes } = require('../src/testing');

const LEAK = 'planted-secret-token-7f3a9c';
const ADMIN = 'admin-fixture-token';

function fixtureApp(state) {
    const app = express();
    app.post('/write', express.json(), (req, res) => {
        const own = `http://${req.headers.host}`;
        if (req.headers.origin !== own || req.headers['sec-fetch-site'] !== 'same-origin') {
            return res.status(403).json({ error: 'origin', origin: req.headers.origin || null });
        }
        state.writeOrigins.push(req.headers.origin);
        state.writeBodies.push(req.body);
        return res.json({ ok: true });
    });
    app.get('/ok', (req, res) => res.json({ ok: true }));
    app.get('/leak', (req, res) => {
        if (req.headers.authorization === `Bearer ${ADMIN}`) return res.json({ ok: true });
        return res.json({ ok: true, leaked: LEAK });   // the one planted leak: anonymous sees it
    });
    app.get('/refuse-socket', (req) => { req.socket.destroy(); });
    app.get('/hang', (req, res) => { state.hung++; /* never answers */ return res; });
    app.get('/headers-hang', (req, res) => {
        state.headerHung++;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('partial');
        return res;   // headers + part of body, then never ends
    });
    app.get('/broken', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '100' });
        res.write('partial');
        res.socket.end();   // FIN without the promised bytes: unreadable
    });
    app.get('/stream', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write('data: ready\n\n');   // stays open: the walker reads up to its limit then closes
    });
    app.get('/redirect', (req, res) => {
        res.writeHead(302, { Location: '/target?from=redirect' });
        res.end('moved');
    });
    app.get('/redirect-missing', (req, res) => { res.writeHead(302); res.end('no location'); });
    app.get('/target', (req, res) => { state.targetHits++; res.send('target'); });
    app.get('/legacy/:id', (req, res) => res.json({ id: req.params.id }));
    app.get(['/array/a', '/array/b'], (req, res) => res.send('array'));
    app.get(/^\/regex\/(\d+)$/, (req, res) => res.send('regex'));
    app.get(/^\/regex-named\/(?<slug>[a-z]+)$/, (req, res) => res.json(req.params));

    const deep = express.Router();
    deep.get('/deep/:slug', (req, res) => res.json(req.params));
    const api = express.Router();
    api.use('/items', deep);
    api.all('/all', (req, res) => res.json({ method: req.method }));
    api.get(/^\/re\/([a-z]+)$/, (req, res) => res.send('nested-regex'));
    app.use('/api', api);

    const multi = express.Router();
    multi.get('/multi', (req, res) => res.send('multi'));
    app.use(['/m1', '/m2'], multi);

    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
    app.get('/wrapped', wrap((req, res) => res.send('wrapped')));
    app.get('/handlers', [(req, res, next) => { req.tagged = 'yes'; next(); }, (req, res) => res.send(req.tagged)]);

    const regexMount = express.Router();
    regexMount.get('/inside', (req, res) => res.send('inside'));
    app.use(/^\/mount\/(\d+)$/, regexMount);
    return app;
}

run([
    ['one fixture app with every trap: complete inventory, every cell asked, leak found by name only', async () => {
        const state = { targetHits: 0, hung: 0, headerHung: 0, writeOrigins: [], writeBodies: [] };
        const app = fixtureApp(state);
        const report = await crawlRoutes(app, {
            identities: {
                guest: null,
                admin: { token: ADMIN },
            },
            fixtures: { params: { id: '42', slug: 'hello world' } },
            secrets: { planted: LEAK },
            writes: {},
            timeoutMs: 150,
            streamLimitBytes: 1024,
            streamLimitMs: 60,
        });
        const cell = (method, path, identity = 'guest') => report.cells.find((c) => c.method === method && c.path === path && c.identity === identity);

        assert.equal(report.ok, true, `all cells asked: ${report.failures.join('; ')}`);
        assert.deepEqual(report.missed, []);
        assert.deepEqual(report.failures, []);
        assert.deepEqual(report.identities, ['guest', 'admin']);
        assert.equal(report.cells.length, report.routes.reduce((n, r) => n + (r.paths.length || 1) * report.identities.length, 0));
        assert.ok(report.cells.every((c) => c.asked && c.outcome !== 'missed'));

        // Inventory: nested routers/prefixes, router.all, handler/path/mount arrays, wrapped handlers, RegExp.
        const route = (method, path) => report.routes.find((r) => r.method === method && r.path === path);
        for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
            assert.ok(route(method, '/api/all'), `router.all includes ${method}`);
            assert.equal(cell(method, '/api/all').outcome, 'answered');
            assert.equal(cell(method, '/api/all').status, 200);
        }
        assert.deepEqual(route('GET', '/legacy/:id').paths, ['/legacy/42']);
        assert.deepEqual(route('GET', '/api/items/deep/:slug').paths, ['/api/items/deep/hello%20world']);
        assert.deepEqual(route('GET', '/array/a').paths, ['/array/a']);
        assert.deepEqual(route('GET', '/m1/multi').paths, ['/m1/multi']);
        assert.deepEqual(route('GET', '/m2/multi').paths, ['/m2/multi']);
        assert.deepEqual(route('GET', '/regex/1').paths, ['/regex/1']);
        assert.deepEqual(route('GET', '/regex-named/a').paths, ['/regex-named/a']);
        assert.deepEqual(route('GET', '/api/re/a').paths, ['/api/re/a']);
        assert.deepEqual(route('GET', '/mount/1/inside').paths, ['/mount/1/inside']);
        assert.ok(route('GET', '/wrapped'));
        assert.ok(route('GET', '/handlers'));
        assert.equal(cell('GET', '/wrapped').outcome, 'answered');
        assert.equal(cell('GET', '/handlers').outcome, 'answered');

        // Outcomes: answered / refused / timed_out / unreadable, including writes with the site's Origin.
        assert.equal(cell('GET', '/ok').outcome, 'answered');
        assert.equal(cell('GET', '/ok').status, 200);
        assert.equal(cell('POST', '/write').outcome, 'answered');
        assert.equal(cell('POST', '/write', 'admin').outcome, 'answered');
        assert.equal(cell('POST', '/write').status, 200);
        assert.equal(state.writeOrigins.length, 2, 'one write as each identity');
        assert.ok(state.writeOrigins.every((o) => /^http:\/\/127\.0\.0\.1:\d+$/.test(o)), `write Origin is the app's own origin (${state.writeOrigins.join(', ')})`);
        assert.deepEqual(state.writeBodies, [{}, {}], 'writes carry a JSON body');

        assert.equal(cell('GET', '/refuse-socket').outcome, 'refused');
        assert.equal(cell('GET', '/refuse-socket').asked, true);
        assert.equal(cell('GET', '/hang').outcome, 'timed_out');
        assert.equal(cell('GET', '/hang').asked, true);
        const headersHang = cell('GET', '/headers-hang');
        assert.equal(headersHang.outcome, 'timed_out', 'headers plus partial body still time out');
        assert.equal(headersHang.status, 200, 'the timed-out cell keeps the response status');
        assert.match(headersHang.error || '', /timed out/, 'the cell error names the deadline');
        assert.equal(state.headerHung, 2, 'the headers-then-hang route was asked once per identity');
        assert.equal(state.hung, 2, 'the hanging route was really asked once per identity');
        assert.equal(cell('GET', '/broken').outcome, 'unreadable');
        assert.equal(cell('GET', '/broken').status, 200);

        // SSE is read up to its limit and closed; it counts as an answered bounded stream.
        const streamed = cell('GET', '/stream');
        assert.equal(streamed.outcome, 'answered');
        assert.equal(streamed.status, 200);
        assert.equal(streamed.stream.bounded, true);
        assert.equal(streamed.stream.truncated, true);
        assert.ok(streamed.stream.bytes >= 'data: ready\n\n'.length);

        // Redirects are not followed but their Location is checked and reported.
        const redirect = cell('GET', '/redirect');
        assert.equal(redirect.outcome, 'answered');
        assert.equal(redirect.status, 302);
        assert.deepEqual(redirect.redirect, { location: '/target?from=redirect', sameOrigin: true, malformed: false });
        assert.equal(cell('GET', '/redirect-missing').outcome, 'unreadable', 'a redirect without Location is unreadable');
        assert.equal(cell('GET', '/redirect-missing').redirect.malformed, true);
        assert.equal(state.targetHits, 2, 'the redirect target was only requested as its own route, never followed');

        // The planted leak: guest body finds the name and where, never the value; admin stays clean.
        const leak = cell('GET', '/leak');
        assert.equal(leak.outcome, 'answered');
        assert.deepEqual(leak.leaks, ['planted']);
        assert.deepEqual(leak.leakDetails, [{ name: 'planted', where: 'body' }]);
        assert.deepEqual(cell('GET', '/leak', 'admin').leaks, []);
        assert.deepEqual(report.leaked, ['planted']);
        assert.ok(!JSON.stringify(report).includes(LEAK), 'secret values never appear in the report');
    }],

    ['a route with no fixture value is missed, makes ok false and calls report.assert()', async () => {
        let hits = 0;
        const app = express();
        app.get('/needs/:id', (req, res) => { hits++; res.send('ok'); });
        const report = await crawlRoutes(app, {
            identities: { guest: null },
            fixtures: {},
            secrets: {},
            timeoutMs: 200,
        });
        assert.equal(report.ok, false);
        assert.equal(hits, 0, 'no fabricated or unexpanded path was requested');
        assert.equal(report.cells.length, 1);
        assert.equal(report.cells[0].asked, false);
        assert.equal(report.cells[0].outcome, 'missed');
        assert.equal(report.cells[0].path, null);
        assert.equal(report.missed.length, 1);
        assert.match(report.failures[0], /no fixture for :id/);
        assert.throws(() => report.assert(), /no fixture for :id/);
    }],

    ['app.all routes are asked every method but CONNECT, which a Node server never hands to the app', async () => {
        const seen = [];
        const app = express();
        app.all('/any', (req, res) => { seen.push(req.method); res.send('any'); });
        const report = await crawlRoutes(app, { identities: { anon: null }, timeoutMs: 500 });
        const methods = report.routes.map((r) => r.method);
        assert.ok(!methods.includes('CONNECT'), 'no CONNECT cell for an app.all route');
        for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE']) assert.ok(methods.includes(method), `app.all includes ${method}`);
        const notAnswered = report.cells.filter((c) => c.outcome !== 'answered');
        assert.deepEqual(notAnswered.map((c) => `${c.method} ${c.outcome}`), [], 'every app.all cell is answered by the app');
        assert.equal(seen.length, report.cells.length, 'the app saw every cell');
    }],

    ['a RegExp route fixture is the path asked, at every mount prefix, and must match its RegExp', async () => {
        const FILE = /^\/files\/([a-z]+)\.txt$/;
        const seen = [];
        const app = express();
        app.get(FILE, (req, res) => { seen.push(req.originalUrl); res.send('file'); });
        const docs = express.Router();
        docs.get(/^\/page\/(\d{4})$/, (req, res) => { seen.push(req.originalUrl); res.send('page'); });
        app.use(['/en', '/de'], docs);
        app.get(/^\/wrong\/(\d+)$/, (req, res) => { seen.push(req.originalUrl); res.send('wrong'); });
        const report = await crawlRoutes(app, {
            identities: { anon: null },
            fixtures: {
                routes: [
                    { route: FILE, paths: ['/files/report.txt', '/files/notes.txt'] },
                    { route: String(/^\/page\/(\d{4})$/), path: '/page/2026' },
                    { route: /^\/wrong\/(\d+)$/, path: '/wrong/abc' },
                ],
            },
            writes: false,
            timeoutMs: 500,
        });
        const route = (path) => report.routes.find((r) => r.method === 'GET' && r.path === path);
        assert.deepEqual(route('/files/report.txt').paths, ['/files/report.txt', '/files/notes.txt']);
        assert.deepEqual(route('/en/page/2026').paths, ['/en/page/2026']);
        assert.deepEqual(route('/de/page/2026').paths, ['/de/page/2026']);
        for (const path of ['/files/report.txt', '/files/notes.txt', '/en/page/2026', '/de/page/2026']) {
            assert.equal(seen.filter((p) => p === path).length, 1, `${path} reached its handler`);
        }
        assert.ok(!seen.some((p) => p.startsWith('/wrong')), 'a fixture that does not match is never asked');
        assert.equal(report.ok, false);
        assert.deepEqual(report.missed.map((c) => `${c.method} ${c.route}`), ['GET /^\\/wrong\\/(\\d+)$/']);
        assert.match(report.failures[0], /fixture path \/wrong\/abc does not match/);
        assert.deepEqual(report.unfixtured, [], 'every RegExp route had a fixture');
    }],

    ['a RegExp route or mount without a fixture is named in unfixtured, and missed when no path can be made', async () => {
        const app = express();
        app.get(/^\/guess\/(\d+)$/, (req, res) => res.send('guessed'));
        app.get(/^\/(a)\1x$/, (req, res) => res.send('backreference'));   // no sample can be made
        const inner = express.Router();
        inner.get('/inside', (req, res) => res.send('inside'));
        app.use(/^\/(v)\1$/, inner);                                       // a mount no sample can be made for
        const report = await crawlRoutes(app, { identities: { anon: null }, writes: false, timeoutMs: 500 });
        assert.deepEqual(report.unfixtured, [
            { kind: 'route', method: 'GET', source: '/^\\/guess\\/(\\d+)$/', path: '/guess/1' },
            { kind: 'route', method: 'GET', source: '/^\\/(a)\\1x$/', path: null },
            { kind: 'mount', method: '*', source: '/^\\/(v)\\1$/', path: null },
        ]);
        assert.equal(report.ok, false);
        assert.deepEqual(report.missed.map((c) => `${c.method} ${c.route}`), [
            'GET /^\\/(a)\\1x$/', '* /^\\/(v)\\1$/',
        ]);
        assert.ok(report.failures.some((f) => /RegExp mount not walked: no fixture for RegExp/.test(f)), report.failures.join('; '));
        assert.equal(report.cells.find((c) => c.path === '/guess/1').outcome, 'answered', 'a made-up path is still asked');

        const fixed = await crawlRoutes(app, {
            identities: { anon: null },
            fixtures: { routes: [{ route: /^\/(a)\1x$/, path: '/aax' }, { route: /^\/(v)\1$/, path: '/vv' }] },
            writes: false,
            timeoutMs: 500,
        });
        assert.deepEqual(fixed.missed, []);
        assert.ok(fixed.routes.find((r) => r.method === 'GET' && r.path === '/vv/inside'), 'the mount fixture opens its routes');
        assert.deepEqual(fixed.unfixtured.map((u) => u.source), ['/^\\/guess\\/(\\d+)$/']);
    }],

    ['a content type per route sends that route its body as the route reads it', async () => {
        const bodies = {};
        const app = express();
        app.post('/form', express.urlencoded({ extended: false }), (req, res) => { bodies.form = { type: req.headers['content-type'], body: { ...req.body } }; res.send('ok'); });
        app.post(/^\/note\/(\d+)$/, express.text(), (req, res) => { bodies.note = { type: req.headers['content-type'], body: req.body }; res.send('ok'); });
        app.post('/json', express.json(), (req, res) => { bodies.json = { type: req.headers['content-type'], body: req.body }; res.send('ok'); });
        const report = await crawlRoutes(app, {
            identities: { anon: null },
            fixtures: {
                routes: [
                    { route: '/form', method: 'POST', contentType: 'application/x-www-form-urlencoded' },
                    { route: /^\/note\/(\d+)$/, path: '/note/7', contentType: 'text/plain; charset=utf-8' },
                ],
            },
            writes: { body: { name: 'Ada', tags: 'a b' }, headers: { 'Content-Type': 'application/json' } },
            timeoutMs: 500,
        });
        assert.equal(report.ok, true, report.failures.join('; '));
        assert.deepEqual(bodies.form, { type: 'application/x-www-form-urlencoded', body: { name: 'Ada', tags: 'a b' } });
        assert.deepEqual(bodies.note, { type: 'text/plain; charset=utf-8', body: '{"name":"Ada","tags":"a b"}' });
        assert.deepEqual(bodies.json, { type: 'application/json', body: { name: 'Ada', tags: 'a b' } }, 'a route with no content type keeps JSON');
    }],

    ['a path parameter named "routes" in a flat fixture map still works', async () => {
        const app = express();
        app.get('/map/:routes', (req, res) => res.send(req.params.routes));
        const report = await crawlRoutes(app, { identities: { anon: null }, fixtures: { routes: ['north', 'south'] }, writes: false, timeoutMs: 500 });
        assert.equal(report.ok, true, report.failures.join('; '));
        assert.deepEqual(report.routes.find((r) => r.method === 'GET').paths, ['/map/north', '/map/south']);
    }],
]);
