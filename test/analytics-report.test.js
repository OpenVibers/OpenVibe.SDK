'use strict';
// An app or an agent reports one analytics event in the same shape the server collector sends
// (plan-analytics-1219, P2: apps and agents report the same way, with their own token). What
// this proves:
//   - the event carries every field the ingest insists on, and nothing else;
//   - the token is the caller's own and travels as a bearer;
//   - an anonymous event carries no attribution at all;
//   - a client that is not making a request says so (method OTHER);
//   - a bad event never leaves.
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { report } = require('openvibe-sdk/analytics');

const INGEST = 'https://network.test/api/v1/analytics/ingest';
const FIELDS = 'id time site route method status duration_ms bytes kind client_class device_class referrer_host utm country visitor session account anonymous'.split(' ');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TIME = Date.parse('2026-12-19T03:00:00.000Z');

function stub(status = 202) {
    const sent = [];
    const fetch = async (url, init) => { sent.push({ url, init }); return new Response(null, { status }); };
    return { sent, fetch };
}

run([
    ['the event carries the fields the ingest insists on', async () => {
        const { sent, fetch } = stub();
        const res = await report({
            ingestUrl: INGEST, site: 'openvibe.test', token: 'app-token', kind: 'api', clientClass: 'cli',
            route: '/v1/tools/run', method: 'OTHER', status: 204, durationMs: 42, bytes: 128,
            deviceClass: 'desktop', country: 'NL', now: TIME, fetch,
        });
        assert.deepStrictEqual(res, { delivered: true, status: 202 });
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].url, INGEST);
        assert.strictEqual(sent[0].init.method, 'POST');
        assert.strictEqual(sent[0].init.redirect, 'error');
        assert.strictEqual(sent[0].init.headers['content-type'], 'application/json');
        assert.strictEqual(sent[0].init.headers.authorization, 'Bearer app-token');
        const body = JSON.parse(sent[0].init.body);
        assert.deepStrictEqual(Object.keys(body), ['events']);
        assert.strictEqual(body.events.length, 1);
        const ev = body.events[0];
        assert.deepStrictEqual(Object.keys(ev).sort(), FIELDS.slice().sort());
        assert.match(ev.id, UUID);
        assert.strictEqual(ev.time, '2026-12-19T03:00:00.000Z');
        assert.strictEqual(ev.site, 'openvibe.test');
        assert.strictEqual(ev.route, '/v1/tools/run');
        assert.strictEqual(ev.method, 'OTHER');
        assert.strictEqual(ev.status, 204);
        assert.strictEqual(ev.duration_ms, 42);
        assert.strictEqual(ev.bytes, 128);
        assert.strictEqual(ev.kind, 'api');
        assert.strictEqual(ev.client_class, 'cli');
        assert.strictEqual(ev.device_class, 'desktop');
        assert.strictEqual(ev.country, 'NL');
        assert.strictEqual(ev.anonymous, false);
    }],
    ['an anonymous event carries no attribution', async () => {
        const { sent, fetch } = stub();
        await report({
            ingestUrl: INGEST, site: 'openvibe.test', token: 'app-token', anonymous: true,
            visitor: 'a'.repeat(64), session: '11111111-1111-4111-8111-111111111111',
            account: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', referrerHost: 'example.test', utm: { source: 'x' }, fetch,
        });
        const ev = JSON.parse(sent[0].init.body).events[0];
        assert.strictEqual(ev.anonymous, true);
        assert.strictEqual(ev.visitor, null);
        assert.strictEqual(ev.session, null);
        assert.strictEqual(ev.account, null);
        assert.strictEqual(ev.referrer_host, null);
        assert.deepStrictEqual(ev.utm, {});
    }],
    ['a bad event never leaves', async () => {
        const { sent, fetch } = stub();
        const base = { ingestUrl: INGEST, fetch };
        await assert.rejects(() => report({ ...base, site: 'openvibe.test' }), /token/);
        await assert.rejects(() => report({ ...base, token: 'app-token' }), /site/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', token: 'app-token', kind: 'nope' }), /kind/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', token: 'app-token', clientClass: 'nope' }), /client class/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', token: 'app-token', deviceClass: 'nope' }), /device class/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', token: 'app-token', method: 'nope' }), /method/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', token: 'app-token', route: 'not a route' }), /route/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', token: 'app-token', account: 'nope' }), /account/);
        assert.strictEqual(sent.length, 0);
    }],
    ['without an ingest url nothing is sent', async () => {
        const { sent, fetch } = stub();
        const res = await report({ ingestUrl: '', site: 'openvibe.test', token: 'app-token', fetch });
        assert.deepStrictEqual(res, { delivered: false, status: 0 });
        assert.strictEqual(sent.length, 0);
    }],
]);
