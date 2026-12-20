'use strict';
// One analytics event, in the shape the server collector sends (plan-analytics-1219, P2). What this proves:
//   - the event carries every field the ingest insists on, and nothing else;
//   - the bearer is the reporting service's own, and it never travels to an address that is not https;
//   - an anonymous event carries no attribution at all;
//   - a client that is not making a request says so (method OTHER);
//   - the event is built the way the ingest counts it (whole milliseconds, the ingest's own rules);
//   - a bad event never leaves;
//   - the ESM build carries the named export.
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
            ingestUrl: INGEST, site: 'openvibe.test', serviceToken: 'service-token', kind: 'api', clientClass: 'cli',
            route: '/v1/tools/run', method: 'OTHER', status: 204, durationMs: 42, bytes: 128,
            deviceClass: 'desktop', country: 'NL', now: TIME, fetch,
        });
        assert.deepStrictEqual(res, { delivered: true, status: 202 });
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].url, INGEST);
        assert.strictEqual(sent[0].init.method, 'POST');
        assert.strictEqual(sent[0].init.redirect, 'error');
        assert.strictEqual(sent[0].init.headers['content-type'], 'application/json');
        assert.strictEqual(sent[0].init.headers.authorization, 'Bearer service-token');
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
    ['the bearer never travels to an address that is not https', async () => {
        const { sent, fetch } = stub();
        await assert.rejects(() => report({ ingestUrl: 'http://network.test/api/v1/analytics/ingest', site: 'openvibe.test', serviceToken: 'service-token', fetch }),
            /ingestUrl/, 'a plain http ingest is refused');
        await assert.rejects(() => report({ ingestUrl: 'https://user:pw@network.test/api/v1/analytics/ingest', site: 'openvibe.test', serviceToken: 'service-token', fetch }),
            /ingestUrl/, 'credentials in the ingest url are refused');
        assert.strictEqual(sent.length, 0, 'and the bearer never left');
        // the collector's own exception: http on an explicit loopback host is a local ingest.
        const local = stub();
        await report({ ingestUrl: 'http://127.0.0.1:9/api/v1/analytics/ingest', site: 'openvibe.test', serviceToken: 'service-token', fetch: local.fetch });
        assert.strictEqual(local.sent.length, 1, 'a loopback ingest is asked');
    }],
    ['the event is built the way the ingest counts it', async () => {
        const { sent, fetch } = stub();
        await report({ ingestUrl: INGEST, site: 'openvibe.test', serviceToken: 'service-token', durationMs: 12.5, now: TIME, fetch });
        const ev = JSON.parse(sent[0].init.body).events[0];
        assert.strictEqual(ev.duration_ms, 13, 'the ingest counts whole milliseconds');

        const { sent: sent2, fetch: fetch2 } = stub();
        await report({ ingestUrl: INGEST, site: 'openvibe.test', serviceToken: 'service-token', now: TIME,
            utm: { source: 'news', medium: 'mail' }, visitor: 'a'.repeat(64), session: '11111111-1111-4111-8111-111111111111',
            account: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', referrerHost: 'example.test', fetch: fetch2 });
        const ev2 = JSON.parse(sent2[0].init.body).events[0];
        assert.deepStrictEqual(ev2.utm, { source: 'news', medium: 'mail' });
        assert.strictEqual(ev2.visitor, 'a'.repeat(64));
        assert.strictEqual(ev2.session, '11111111-1111-4111-8111-111111111111');
        assert.strictEqual(ev2.account, 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV');
        assert.strictEqual(ev2.referrer_host, 'example.test');
        const { sent: sent2b, fetch: fetch2b } = stub();
        await report({ ingestUrl: INGEST, site: 'openvibe.test', serviceToken: 'service-token', now: TIME, referrerHost: 'Example.TEST.', fetch: fetch2b });
        assert.strictEqual(JSON.parse(sent2b[0].init.body).events[0].referrer_host, 'example.test', 'the host is sent the way the ingest reads it');

        // and the malformed ones never leave
        const { sent: sent3, fetch: fetch3 } = stub();
        const base = { ingestUrl: INGEST, site: 'openvibe.test', serviceToken: 'service-token', fetch: fetch3 };
        await assert.rejects(() => report({ ...base, durationMs: -1 }), /duration/);
        await assert.rejects(() => report({ ...base, bytes: 1.5 }), /bytes/);
        await assert.rejects(() => report({ ...base, bytes: -1 }), /bytes/);
        await assert.rejects(() => report({ ...base, country: 'xx' }), /country/);
        await assert.rejects(() => report({ ...base, country: 'XX' }), /country/);
        await assert.rejects(() => report({ ...base, visitor: 'not-a-visitor' }), /visitor/);
        await assert.rejects(() => report({ ...base, session: 'not-a-session' }), /session/);
        await assert.rejects(() => report({ ...base, referrerHost: 'not a host' }), /referrer host/);
        await assert.rejects(() => report({ ...base, utm: { nope: 'x' } }), /utm/);
        await assert.rejects(() => report({ ...base, utm: { source: '' } }), /utm/);
        await assert.rejects(() => report({ ...base, id: 'not-an-id' }), /id/);
        assert.strictEqual(sent3.length, 0, 'none of them left');
    }],
    ['an anonymous event carries no attribution', async () => {
        const { sent, fetch } = stub();
        await report({
            ingestUrl: INGEST, site: 'openvibe.test', serviceToken: 'service-token', anonymous: true,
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
    ['an anonymous event drops its account instead of being refused for it', async () => {
        const { sent, fetch } = stub();
        await report({ ingestUrl: INGEST, site: 'openvibe.test', serviceToken: 'service-token', anonymous: true, account: 'not-an-account', fetch });
        const ev = JSON.parse(sent[0].init.body).events[0];
        assert.strictEqual(ev.anonymous, true);
        assert.strictEqual(ev.account, null, 'the account is gone, and the event is not refused for it');
    }],
    ['a bad event never leaves', async () => {
        const { sent, fetch } = stub();
        const base = { ingestUrl: INGEST, fetch };
        await assert.rejects(() => report({ ...base, site: 'openvibe.test' }), /service token/);
        await assert.rejects(() => report({ ...base, serviceToken: 'service-token' }), /site/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', serviceToken: 'service-token', kind: 'nope' }), /kind/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', serviceToken: 'service-token', clientClass: 'nope' }), /client class/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', serviceToken: 'service-token', deviceClass: 'nope' }), /device class/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', serviceToken: 'service-token', method: 'nope' }), /method/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', serviceToken: 'service-token', route: 'not a route' }), /route/);
        await assert.rejects(() => report({ ...base, site: 'openvibe.test', serviceToken: 'service-token', account: 'nope' }), /account/);
        assert.strictEqual(sent.length, 0);
    }],
    ['without an ingest url nothing is sent', async () => {
        const { sent, fetch } = stub();
        const res = await report({ ingestUrl: '', site: 'openvibe.test', serviceToken: 'service-token', fetch });
        assert.deepStrictEqual(res, { delivered: false, status: 0 });
        assert.strictEqual(sent.length, 0);
    }],
    ['the ESM build carries the named export', async () => {
        const mod = await import('../esm/analytics.mjs');
        assert.strictEqual(typeof mod.report, 'function', 'the ESM build exports report by name');
        assert.strictEqual(typeof mod.collect, 'function', 'and still exports collect');
    }],
]);
