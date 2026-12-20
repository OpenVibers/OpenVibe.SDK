'use strict';
/** The analytics query client (plan-analytics-1219.md, module 7): the request the contract names, the answer it
 *  gives, and every refusal that has to happen before the network is asked. */
const assert = require('node:assert/strict');
const { stubServer, send, problem, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createAnalyticsQueryClient } = require('../src/analytics-query');

const RANGE = { from: '2026-12-01', to: '2026-12-19', granularity: 'day' };
const ANSWER = {
    buckets: [{ key: { day: '2026-12-01', site: 'openvibe.live' }, values: { views: 12, visitors: 7 } }],
    totals: { views: 120, visitors: 64, errors: null },
    compare: { totals: { views: 100, visitors: 55 }, buckets: [] },
    next_cursor: 'cursor-2',
    truncated: true,
    generated_at: '2026-12-19T12:00:00Z',
};

/** The Network that answers; the default one answers the contract's answer. */
async function network(handler) {
    return stubServer(async (req, res, body) => {
        const u = new URL(req.url, 'http://x');
        const json = body && body.length ? JSON.parse(body.toString()) : {};
        if (handler) return handler(req, res, json);
        if (u.pathname === '/v1/analytics/query' && req.method === 'POST') return send(res, 200, ANSWER);
        return problem(res, 404, 'analytics.not_found', 'Missing');
    });
}

/** The query client over the stub Network, with the token of the site's owner. */
function analytics(srv, options = {}) {
    return createAnalyticsQueryClient(createClient({ baseUrls: { network: srv.url }, token: 'owner-token', retries: 0, ...options }));
}

run([
    ['the query is the request the contract names and the answer comes back', async () => {
        const srv = await network();
        try {
            const answer = await analytics(srv).query({
                metrics: ['views', 'visitors'],
                dimensions: ['day', 'site'],
                filters: [{ field: 'kind', op: 'eq', value: 'page' }, { field: 'country', op: 'in', value: ['DE', 'NL'] }],
                range: RANGE,
                compare: 'previous_period',
                timezone: 'Europe/Berlin',
                limit: 50,
            });
            const sent = srv.requests.at(-1);
            assert.strictEqual(sent.method, 'POST');
            assert.strictEqual(sent.url, '/v1/analytics/query');
            assert.strictEqual(sent.headers.authorization, 'Bearer owner-token');
            assert.deepStrictEqual(JSON.parse(sent.body.toString()), {
                metrics: ['views', 'visitors'],
                dimensions: ['day', 'site'],
                filters: [{ field: 'kind', op: 'eq', value: 'page' }, { field: 'country', op: 'in', value: ['DE', 'NL'] }],
                range: { from: '2026-12-01', to: '2026-12-19', granularity: 'day' },
                compare: 'previous_period',
                timezone: 'Europe/Berlin',
                limit: 50,
            });
            assert.strictEqual(answer.buckets[0].values.views, 12);
            assert.strictEqual(answer.totals.views, 120);
            assert.strictEqual(answer.totals.errors, null, 'a count under five is null');
            assert.strictEqual(answer.compare.totals.views, 100);
            assert.strictEqual(answer.next_cursor, 'cursor-2');
        } finally { await srv.close(); }
    }],

    ['a page carries the cursor of the last answer', async () => {
        const srv = await network();
        try {
            await analytics(srv).query({ metrics: ['views'], range: RANGE, cursor: 'cursor-2' });
            assert.strictEqual(JSON.parse(srv.requests.at(-1).body.toString()).cursor, 'cursor-2');
        } finally { await srv.close(); }
    }],

    ['a nonsense query is refused before the network is asked', async () => {
        const srv = await network();
        try {
            const a = analytics(srv);
            assert.throws(() => a.query({ metrics: [], range: RANGE }), TypeError);                      // nothing counted
            assert.throws(() => a.query({ metrics: ['views', 'views'], range: RANGE }), TypeError);        // counted twice
            assert.throws(() => a.query({ metrics: ['people'], range: RANGE }), TypeError);               // not a measure
            assert.throws(() => a.query({ metrics: ['views'] }), TypeError);                             // no window
            assert.throws(() => a.query({ metrics: ['views'], dimensions: ['day', 'day'] }), TypeError);  // grouped twice
            assert.throws(() => a.query({ metrics: ['views'], dimensions: ['a', 'b', 'c', 'd', 'e'] }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: { ...RANGE, from: '2026-12-19', to: '2026-12-01' } }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: { ...RANGE, from: '2026-02-30' } }), TypeError);   // not a day
            assert.throws(() => a.query({ metrics: ['views'], range: { ...RANGE, from: 'yesterday' } }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: { ...RANGE, granularity: 'minute' } }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: { ...RANGE, extra: 1 } }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], filters: [{ field: 'visitor', op: 'eq', value: 'x' }] }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], filters: [{ field: 'kind', op: 'like', value: 'x' }] }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], filters: [{ field: 'kind', op: 'in', value: 'page' }] }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], filters: [{ field: 'kind', op: 'eq', value: 'x'.repeat(301) }] }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: RANGE, limit: 0 }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: RANGE, limit: 1001 }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: RANGE, cursor: 'x'.repeat(301) }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: RANGE, timezone: 'Europe' }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: RANGE, compare: 'yesterday' }), TypeError);
            assert.throws(() => a.query(null), TypeError);
            assert.throws(() => createAnalyticsQueryClient(null), TypeError);
            assert.strictEqual(srv.requests.length, 0, 'no request left the client');
        } finally { await srv.close(); }
    }],

    ['a window that ends on a day covers that day', async () => {
        const srv = await network();
        try {
            await analytics(srv).query({ metrics: ['views'], range: { from: '2026-12-19T05:00:00Z', to: '2026-12-19', granularity: 'hour' } });
            assert.strictEqual(srv.requests.length, 1, 'the moment and the day of the same day are a window');
        } finally { await srv.close(); }
    }],

    ['a refusal carries the problem the service answered', async () => {
        const srv = await network((req, res) => problem(res, 403, 'analytics.forbidden', 'Not your site.'));
        try {
            await assert.rejects(() => analytics(srv).query({ metrics: ['views'], range: RANGE }),
                (err) => err.status === 403 && err.code === 'analytics.forbidden');
        } finally { await srv.close(); }
    }],

    ['a redirect is never followed', async () => {
        let srv = null;
        srv = await network((req, res) => { res.writeHead(302, { Location: `${srv.url}/v1/analytics/query` }); res.end(); });
        try {
            await assert.rejects(() => analytics(srv).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.network_error');
            assert.strictEqual(srv.requests.length, 1, 'the redirect was not followed');
        } finally { await srv.close(); }
    }],

    ['a query that is never answered times out', async () => {
        const srv = await network(() => { /* the service never answers */ });
        try {
            await assert.rejects(() => analytics(srv, { timeoutMs: 150 }).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.timeout');
        } finally { await srv.close(); }
    }],

    ['an answer that is not the contract is refused', async () => {
        const srv = await network((req, res) => send(res, 200, { buckets: 'none', totals: {} }));
        try {
            await assert.rejects(() => analytics(srv).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await srv.close(); }
    }],

    ['an answer that carries a person is refused', async () => {
        const withPerson = await network((req, res) => send(res, 200, {
            buckets: [{ key: { day: '2026-12-01', visitor: 'a1b2' }, values: { views: 12 } }], totals: { views: 120 },
        }));
        try {
            await assert.rejects(() => analytics(withPerson).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await withPerson.close(); }
        const withMeasure = await network((req, res) => send(res, 200, { buckets: [], totals: { people: 3 } }));
        try {
            await assert.rejects(() => analytics(withMeasure).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await withMeasure.close(); }
    }],

    ['an answer that is not JSON is refused', async () => {
        const srv = await network((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>sign in</html>'); });
        try {
            await assert.rejects(() => analytics(srv).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await srv.close(); }
    }],
]);
