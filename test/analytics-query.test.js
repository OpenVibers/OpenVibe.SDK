'use strict';
/** The analytics query client (plan-analytics-1219.md, module 7): the request the contract names, the answer it
 *  gives, and every refusal that has to happen before the network is asked. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stubServer, send, problem, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createAnalyticsQueryClient } = require('../src/analytics-query');

const RANGE = { from: '2026-12-01', to: '2026-12-19', granularity: 'day' };
const ANSWER = {
    buckets: [{ key: { day: '2026-12-01', site: 'live' }, values: { views: 12, visitors: 7 } }],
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

    ['an answer that carries a field nobody declared is refused', async () => {
        const withField = await network((req, res) => send(res, 200, { ...ANSWER, rows: [{ person: 'usr_01J8Z5RQ4M6T7V8X9Y0Z1A2B3C' }] }));
        try {
            await assert.rejects(() => analytics(withField).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await withField.close(); }
        const withCompareField = await network((req, res) => send(res, 200, { ...ANSWER, compare: { totals: {}, person: 'usr_01J8Z5RQ4M6T7V8X9Y0Z1A2B3C' } }));
        try {
            await assert.rejects(() => analytics(withCompareField).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await withCompareField.close(); }
        const withBucketField = await network((req, res) => send(res, 200, { buckets: [{ key: { day: '2026-12-01' }, values: { views: 12 }, visitor: 'a1b2' }], totals: { views: 120 } }));
        try {
            await assert.rejects(() => analytics(withBucketField).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await withBucketField.close(); }
    }],

    ['a malformed comparison bucket is a refusal, not a crash', async () => {
        const srv = await network((req, res) => send(res, 200, { ...ANSWER, compare: { buckets: { not: 'a list' } } }));
        try {
            await assert.rejects(() => analytics(srv).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await srv.close(); }
    }],

    ['a dimension that is not a name is refused', async () => {
        const withObject = await network((req, res) => send(res, 200, { buckets: [{ key: { day: { person: 'x' } }, values: { views: 12 } }], totals: { views: 120 } }));
        try {
            await assert.rejects(() => analytics(withObject).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await withObject.close(); }
        const withPerson = await network((req, res) => send(res, 200, { buckets: [{ key: { site: 'usr_01J8Z5RQ4M6T7V8X9Y0Z1A2B3C' }, values: { views: 12 } }], totals: { views: 120 } }));
        try {
            await assert.rejects(() => analytics(withPerson).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response');
        } finally { await withPerson.close(); }
    }],

    ['a moment that names a day that does not exist never reaches the network', async () => {
        const srv = await network();
        try {
            const a = analytics(srv);
            // Both parse to another moment, so both have to be refused before the request.
            assert.throws(() => a.query({ metrics: ['views'], range: { from: '2026-02-30T10:00:00Z', to: '2026-12-19', granularity: 'day' } }), TypeError);
            // The window allows it (the hour of 24 is the start of the next day), so only the moment itself
            // can refuse it.
            assert.throws(() => a.query({ metrics: ['views'], range: { from: '2026-12-19T24:00:00Z', to: '2026-12-20', granularity: 'day' } }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: { from: '2026-12-19T10:00:00Z', to: '2026-02-30', granularity: 'day' } }), TypeError);
            assert.strictEqual(srv.requests.length, 0, 'no request left the client');
        } finally { await srv.close(); }
    }],

    ['a zone nobody has never reaches the network', async () => {
        const srv = await network();
        try {
            const a = analytics(srv);
            assert.throws(() => a.query({ metrics: ['views'], range: RANGE, timezone: 'Mars/Phobos' }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: RANGE, timezone: 'Nowhere/Special' }), TypeError);
            assert.strictEqual(srv.requests.length, 0, 'no request left the client');
        } finally { await srv.close(); }
    }],

    ['a name of emoji is as long as it looks', async () => {
        const srv = await network();
        try {
            const a = analytics(srv);
            const name = '🌍'.repeat(300);              // 300 characters, 600 UTF-16 code units
            await a.query({ metrics: ['views'], filters: [{ field: 'route', op: 'eq', value: name }], range: RANGE });
            assert.strictEqual(JSON.parse(srv.requests.at(-1).body.toString()).filters[0].value, name, 'the name reached the network whole');
            await a.query({ metrics: ['views'], filters: [{ field: 'route', op: 'in', value: [name, 'x'] }], range: RANGE });
            const list = JSON.parse(srv.requests.at(-1).body.toString()).filters[0].value;
            assert.strictEqual(list.length, 2, 'the list has both names');
            assert.strictEqual(list[0], name, 'the long name reached the network whole');
            await a.query({ metrics: ['views'], range: RANGE, cursor: name });
            assert.strictEqual(JSON.parse(srv.requests.at(-1).body.toString()).cursor, name, 'the cursor reached the network whole');
            // One character too many is refused, counted in characters.
            assert.throws(() => a.query({ metrics: ['views'], filters: [{ field: 'route', op: 'eq', value: '🌍'.repeat(301) }], range: RANGE }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: RANGE, cursor: '🌍'.repeat(301) }), TypeError);
        } finally { await srv.close(); }
    }],

    ['a dimension that is not the shape the contract names is refused', async () => {
        const bad = [
            { key: { day: '2026-13-01' }, why: 'a month that does not exist' },
            { key: { day: '2026-02-30' }, why: 'a day that does not exist' },
            { key: { day: '2026-12-1' }, why: 'a day that is not a shape' },
            { key: { hour: '2026-12-19T24:00:00Z' }, why: 'an hour of 24' },
            { key: { hour: '2026-12-19T10:60:00Z' }, why: 'a minute of 60' },
            { key: { hour: '2026-12-19T10:00:00.000Z' }, why: 'a fraction the contract does not allow' },
            { key: { status: 99 }, why: 'a status under 100' },
            { key: { status: 600 }, why: 'a status over 599' },
            { key: { status: '200' }, why: 'a status that is not a number' },
            { key: { status: 200.5 }, why: 'a status that is not a whole number' },
            { key: { kind: 'page-ish' }, why: 'a kind that is not in the list' },
            { key: { client: 'robot' }, why: 'a client that is not in the list' },
            { key: { device: 'watch' }, why: 'a device that is not in the list' },
            { key: { site: 'openvibe.live' }, why: 'a site that is not its own id' },
            { key: { site: 'OpenVibe-Live' }, why: 'a site in capitals' },
            { key: { route: 'api/v1/thing' }, why: 'a route that is not a path' },
            { key: { route: '/api/' + 'x'.repeat(200) }, why: 'a route over 200 characters' },
            { key: { method: 'get' }, why: 'a method in lower case' },
            { key: { method: 'M'.repeat(21) }, why: 'a method over 20 characters' },
            { key: { referrer: 'not a host' }, why: 'a referrer that is not a host' },
            { key: { utm: 'two words' }, why: 'a campaign that is not one word' },
            { key: { country: 'DEU' }, why: 'a country that is not two letters' },
            { key: { country: 'de' }, why: 'a country in lower case' },
        ];
        for (const { key, why } of bad) {
            const srv = await network((req, res) => send(res, 200, { buckets: [{ key, values: { views: 12 } }], totals: { views: 120 } }));
            try {
                await assert.rejects(() => analytics(srv).query({ metrics: ['views'], range: RANGE }),
                    (err) => err.code === 'sdk.bad_response', why);
            } finally { await srv.close(); }
        }
        // The compared period is held to the same rules as the period it is compared with.
        const compared = await network((req, res) => send(res, 200, {
            ...ANSWER, compare: { totals: { views: 100 }, buckets: [{ key: { status: 99 }, values: { views: 3 } }] },
        }));
        try {
            await assert.rejects(() => analytics(compared).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response', 'a status under 100 in the compared period');
        } finally { await compared.close(); }
    }],

    ['an optional field that is null is a refusal', async () => {
        const nulls = [
            { compare: null },
            { compare: { totals: null } },
            { compare: { buckets: null } },
            { next_cursor: null },
            { truncated: null },
            { generated_at: null },
            { in_progress: null },
        ];
        for (const extra of nulls) {
            const srv = await network((req, res) => send(res, 200, { ...ANSWER, ...extra }));
            try {
                await assert.rejects(() => analytics(srv).query({ metrics: ['views'], range: RANGE }),
                    (err) => err.code === 'sdk.bad_response', JSON.stringify(extra));
            } finally { await srv.close(); }
        }
        // A field that is left out is not a field that is null.
        const bare = await network((req, res) => send(res, 200, { buckets: [], totals: { views: 120 } }));
        try {
            const answer = await analytics(bare).query({ metrics: ['views'], range: RANGE });
            assert.deepStrictEqual(Object.keys(answer).sort(), ['buckets', 'totals'], 'the answer carries only what it declares');
        } finally { await bare.close(); }
    }],

    ['a range that is reversed only in the fraction is refused', async () => {
        const srv = await network();
        try {
            const a = analytics(srv);
            // Both ends parse to the same millisecond, so only the precision they were written at tells them apart.
            assert.throws(() => a.query({ metrics: ['views'], range: { from: '2026-12-19T10:00:00.0009Z', to: '2026-12-19T10:00:00.0001Z', granularity: 'day' } }), TypeError);
            // A range that is in order is still in order.
            const answer = await a.query({ metrics: ['views'], range: { from: '2026-12-19T10:00:00.0001Z', to: '2026-12-19T10:00:00.0009Z', granularity: 'day' } });
            assert.ok(answer && answer.buckets, 'the range in order goes out');
            assert.strictEqual(srv.requests.length, 1, 'only the range in order left the client');
        } finally { await srv.close(); }
    }],

    ['a zone the contract names reaches the network', async () => {
        const srv = await network();
        try {
            const a = analytics(srv);
            // The spellings the contract names: a place with more than one part, a dash in the name and the
            // one-name zones the platform still knows. The old check refused all four before the request.
            for (const zone of ['America/Indiana/Indianapolis', 'America/Port-au-Prince', 'Japan', 'EST']) {
                await a.query({ metrics: ['views'], range: RANGE, timezone: zone });
                assert.strictEqual(JSON.parse(srv.requests.at(-1).body.toString()).timezone, zone, zone + ' reached the network');
            }
        } finally { await srv.close(); }
    }],

    ['a week or a month is not a bucket the answer carries', async () => {
        const srv = await network();
        try {
            const a = analytics(srv);
            assert.throws(() => a.query({ metrics: ['views'], range: { ...RANGE, granularity: 'week' } }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: { ...RANGE, granularity: 'month' } }), TypeError);
            assert.strictEqual(srv.requests.length, 0, 'no request left the client');
        } finally { await srv.close(); }
    }],

    ['a count the answer publishes is a whole number of five or more', async () => {
        for (const count of [4, 0, 3.5, -1]) {
            const srv = await network((req, res) => send(res, 200, { buckets: [], totals: { views: count } }));
            try {
                await assert.rejects(() => analytics(srv).query({ metrics: ['views'], range: RANGE }),
                    (err) => err.code === 'sdk.bad_response', 'a count of ' + count + ' is not published');
            } finally { await srv.close(); }
        }
        const published = await network((req, res) => send(res, 200, { buckets: [], totals: { views: 5, errors: null } }));
        try {
            const answer = await analytics(published).query({ metrics: ['views'], range: RANGE });
            assert.strictEqual(answer.totals.views, 5, 'a published count comes back whole');
            assert.strictEqual(answer.totals.errors, null, 'a count the answer hides is null');
        } finally { await published.close(); }
    }],


    ['the packed entry loads from CommonJS and from ESM', async () => {
        // The client is a packed entry: a consumer installs the package and imports the subpath by name.
        const pkg = require('../package.json');
        const entry = pkg.exports['./analytics-query'];
        assert.ok(entry, 'the analytics query client is a packed entry');
        assert.strictEqual(entry.types, './types/analytics-query.d.ts', 'the entry is typed');
        assert.ok(fs.existsSync(path.join(__dirname, '..', 'types', 'analytics-query.d.ts')), 'the types are there');
        const cjs = require('openvibe-sdk/analytics-query');
        const esm = await import('openvibe-sdk/analytics-query');
        assert.strictEqual(typeof cjs.createAnalyticsQueryClient, 'function', 'the client is there');
        assert.strictEqual(esm.createAnalyticsQueryClient, cjs.createAnalyticsQueryClient, 'import and require share one module');
        assert.strictEqual(esm.default, cjs);
    }],

    ['a window that is reversed never reaches the network', async () => {
        const srv = await network();
        try {
            const a = analytics(srv);
            // Two whole seconds: the window that starts after it ends.
            assert.throws(() => a.query({ metrics: ['views'], range: { from: '2026-12-19T10:00:00Z', to: '2026-12-19T09:00:00Z', granularity: 'day' } }), TypeError);
            // A whole second and a fraction: only the tail of the second tells them apart.
            assert.throws(() => a.query({ metrics: ['views'], range: { from: '2026-12-19T10:00:00.0009Z', to: '2026-12-19T10:00:00Z', granularity: 'day' } }), TypeError);
            // A whole second and a day.
            assert.throws(() => a.query({ metrics: ['views'], range: { from: '2026-12-20', to: '2026-12-19T10:00:00Z', granularity: 'day' } }), TypeError);
            assert.throws(() => a.query({ metrics: ['views'], range: { from: '2026-12-19T10:00:00Z', to: '2026-12-18', granularity: 'day' } }), TypeError);
            // A day as the end is the end of that day's last second: the whole day is in the window, the tail
            // of that second included.
            await a.query({ metrics: ['views'], range: { from: '2026-12-19T23:59:59.9995Z', to: '2026-12-19', granularity: 'day' } });
            // The next midnight is not in that day, so a window that starts there and ends on the day is reversed.
            assert.throws(() => a.query({ metrics: ['views'], range: { from: '2026-12-20T00:00:00Z', to: '2026-12-19', granularity: 'day' } }), TypeError);
            // The windows that are in order go out.
            await a.query({ metrics: ['views'], range: { from: '2026-12-19T10:00:00Z', to: '2026-12-19T11:00:00Z', granularity: 'day' } });
            await a.query({ metrics: ['views'], range: { from: '2026-12-19T10:00:00Z', to: '2026-12-19', granularity: 'day' } });
            await a.query({ metrics: ['views'], range: { from: '2026-12-19', to: '2026-12-19T10:00:00Z', granularity: 'day' } });
            assert.strictEqual(srv.requests.length, 4, 'only the windows in order left the client');
        } finally { await srv.close(); }
    }],

    ['the labels the contract names come back whole', async () => {
        const srv = await network((req, res) => send(res, 200, {
            buckets: [{ key: { day: '2026-12-01', site: 'live', route: '/watch/:id', method: 'GET', status: 200, kind: 'page', client: 'browser', device: 'desktop', referrer: 'example.com', utm: 'launch', country: 'DE' }, values: { views: 12 } }],
            totals: { views: 120 },
            compare: { totals: { views: 100 }, buckets: [{ key: { route: null, referrer: null, utm: null, country: null }, values: { views: 12 } }] },
        }));
        try {
            const answer = await analytics(srv).query({ metrics: ['views'], range: RANGE });
            assert.strictEqual(answer.buckets[0].key.site, 'live');
            assert.strictEqual(answer.buckets[0].key.route, '/watch/:id');
            assert.strictEqual(answer.buckets[0].key.method, 'GET');
            assert.strictEqual(answer.compare.buckets[0].key.route, null, 'the label of a thing that was not there is null');
            assert.strictEqual(answer.compare.buckets[0].key.country, null);
        } finally { await srv.close(); }
    }],

    ['the answer carries a thousand rows at most', async () => {
        const rows = (n) => Array.from({ length: n }, () => ({ key: { day: '2026-12-01' }, values: { views: 12 } }));
        const thousand = await network((req, res) => send(res, 200, { buckets: rows(1000), totals: { views: 120 } }));
        try {
            const answer = await analytics(thousand).query({ metrics: ['views'], range: RANGE });
            assert.strictEqual(answer.buckets.length, 1000, 'a thousand rows come back whole');
        } finally { await thousand.close(); }
        const tooMany = await network((req, res) => send(res, 200, { buckets: rows(1001), totals: { views: 120 } }));
        try {
            await assert.rejects(() => analytics(tooMany).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response', 'a thousand and one rows are not the answer');
        } finally { await tooMany.close(); }
        const compared = await network((req, res) => send(res, 200, { buckets: [], totals: { views: 120 }, compare: { buckets: rows(1001) } }));
        try {
            await assert.rejects(() => analytics(compared).query({ metrics: ['views'], range: RANGE }),
                (err) => err.code === 'sdk.bad_response', 'the compared rows are held to the same cap');
        } finally { await compared.close(); }
    }],

    ['the running period is named, never carried', async () => {
        const running = await network((req, res) => send(res, 200, { ...ANSWER, in_progress: 'day' }));
        try {
            const answer = await analytics(running).query({ metrics: ['views'], range: RANGE });
            assert.strictEqual(answer.in_progress, 'day', 'the running period comes back');
        } finally { await running.close(); }
        for (const bad of [null, 'week', 'month', 'minutes', 3]) {
            const srv = await network((req, res) => send(res, 200, { ...ANSWER, in_progress: bad }));
            try {
                await assert.rejects(() => analytics(srv).query({ metrics: ['views'], range: RANGE }),
                    (err) => err.code === 'sdk.bad_response', 'the running period is ' + JSON.stringify(bad));
            } finally { await srv.close(); }
        }
    }],

]);
