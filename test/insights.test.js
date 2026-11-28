'use strict';
// openvibe-sdk/insights: one way in to the network's numbers (plan §4, §V.1). Public reads with no token, each to its
// service's own origin, each answer passed through; the arguments are checked before any call.
const assert = require('assert');
const { createInsightsClient, DAYS, METRICS, REPORT_URL, COMPARE_URL, EXCHANGE_URL } = require('../src/insights');

const calls = [];
const client = { json: async (o) => { calls.push(o); return { ok: true, path: o.path }; } };
const insights = createInsightsClient(client);

(async () => {
    assert.throws(() => createInsightsClient({}), /needs an openvibe-sdk client/);

    await insights.metrics.query();
    assert.deepStrictEqual(calls.pop(), { service: 'report', baseUrl: REPORT_URL, path: METRICS.stats, query: { days: 7 }, signal: undefined, auth: false }, 'stats for a week, no token');
    await insights.metrics.query({ metric: 'traffic', days: 1 });
    assert.strictEqual(calls.pop().path, '/api/v1/traffic', 'traffic: people apart from bots');
    assert.throws(() => insights.metrics.query({ days: 3 }), /days is one of 1, 7, 30, 90/);
    assert.throws(() => insights.metrics.query({ metric: 'secrets' }), /metric is one of stats, traffic/);
    assert.deepStrictEqual(DAYS, [1, 7, 30, 90]);

    await insights.ratings.kinds();
    assert.deepStrictEqual([calls[0].service, calls[0].baseUrl, calls[0].path, calls[0].auth], ['compare', COMPARE_URL, '/api/v1/kinds', false]);
    calls.length = 0;
    await insights.ratings.get('chat.arena', { category: 'coding' });
    const r = calls.pop();
    assert.deepStrictEqual([r.baseUrl, r.path, r.query, r.auth], [COMPARE_URL, '/api/v1/ratings/chat.arena', { category: 'coding' }, false], 'a kind\'s board on Compare');
    ['', '../x', 'Chat Arena', null].forEach((bad) => assert.throws(() => insights.ratings.get(bad), /takes a kind id/, String(bad)));

    await insights.offers.find('Qwen/Qwen3-Coder');
    const o = calls.pop();
    assert.deepStrictEqual([o.service, o.baseUrl, o.path, o.auth], ['exchange', EXCHANGE_URL, '/api/v1/exchange/models/qwen/qwen3-coder', false], 'a model\'s offers on Exchange, by its id');
    ['', '/x', 'a b', 'x//y', '../etc'].forEach((bad) => assert.throws(() => insights.offers.find(bad), /takes a model id/, bad));

    // Another origin when a deployment says so; a signal passes through.
    const own = createInsightsClient(client, { reportUrl: 'http://127.0.0.1:9' });
    const ac = new AbortController();
    await own.metrics.query({ days: 30, signal: ac.signal });
    const c = calls.pop();
    assert.strictEqual(c.baseUrl, 'http://127.0.0.1:9');
    assert.strictEqual(c.signal, ac.signal);

    const pkg = require('../package.json');
    assert.deepStrictEqual(pkg.exports['./insights'], { types: './types/insights.d.ts', import: './esm/insights.mjs', default: './src/insights.js' }, 'exported as openvibe-sdk/insights');
    console.log('insights: Report, Compare\'s ratings and Exchange\'s offers through one client, public reads, checked arguments');
})().catch((e) => { console.error(e); process.exit(1); });
