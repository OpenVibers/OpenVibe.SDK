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
// The window the ingest reads is around the clock of the moment, so the fixture's moment moves with it: a
// fixed date would make these cases fail on their own once it is older than thirty days.
const TIME = Date.now();

// The ingest's own rules (OpenVibe.Network, server/analytics/p1-store.js): an event that breaks one of them is
// refused as a whole. This is a port of that validator, so an emitted event is checked by the rules of the reader
// that will get it and not by this SDK's own idea of them.
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const ROUTE_RE = /^\/[A-Za-z0-9_:/.*{}@+-]{0,199}$/;
const UTM_VALUE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_+-]{0,99}$/;
const UTM_KEYS = ['source', 'medium', 'campaign', 'term', 'content'];
const DAY_MS = 86400000;

function ingestAccepts(event, now = Date.now()) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
    if (Object.keys(event).length !== FIELDS.length || !FIELDS.every((k) => Object.hasOwn(event, k))) return false;
    if (typeof event.id !== 'string' || !UUID_RE.test(event.id)) return false;
    if (typeof event.time !== 'string' || !ISO_RE.test(event.time)) return false;
    if (typeof event.site !== 'string' || !HOST_RE.test(event.site)) return false;
    if (event.route !== null && (typeof event.route !== 'string' || !ROUTE_RE.test(event.route))) return false;
    if (typeof event.method !== 'string') return false;
    if (!Number.isInteger(event.status) || event.status < 100 || event.status > 599) return false;
    if (!Number.isInteger(event.duration_ms) || event.duration_ms < 0 || event.duration_ms > 604800000) return false;
    if (event.bytes !== null && (!Number.isSafeInteger(event.bytes) || event.bytes < 0)) return false;
    if (typeof event.kind !== 'string' || typeof event.client_class !== 'string' || typeof event.device_class !== 'string') return false;
    if (event.referrer_host !== null && (typeof event.referrer_host !== 'string' || !HOST_RE.test(event.referrer_host))) return false;
    if (!event.utm || typeof event.utm !== 'object' || Array.isArray(event.utm)) return false;
    if (event.country !== null && (typeof event.country !== 'string' || !/^[A-Z]{2}$/.test(event.country) || event.country === 'XX')) return false;
    if (event.visitor !== null && (typeof event.visitor !== 'string' || !/^[a-f0-9]{64}$/.test(event.visitor))) return false;
    if (event.session !== null && (typeof event.session !== 'string' || !UUID_RE.test(event.session))) return false;
    if (event.account !== null && (typeof event.account !== 'string' || !SUBJECT_RE.test(event.account))) return false;
    if (typeof event.anonymous !== 'boolean') return false;
    if (event.anonymous && (event.visitor || event.session || event.account || event.referrer_host || Object.keys(event.utm).length)) return false;
    if (Object.entries(event.utm).some(([k, v]) => !UTM_KEYS.includes(k) || typeof v !== 'string' || !UTM_VALUE_RE.test(v))) return false;
    const time = Date.parse(event.time);
    const from = Math.floor(now / DAY_MS) * DAY_MS - 29 * DAY_MS;
    if (!Number.isFinite(time) || time < from || time > now + 5 * 60000 || new Date(time).toISOString() !== event.time) return false;
    return true;
}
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
        assert.strictEqual(ev.time, new Date(TIME).toISOString());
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
    ['the emitted event passes the validator that will read it', async () => {
        const { sent, fetch } = stub();
        await report({
            ingestUrl: INGEST, site: 'openvibe.test', serviceToken: 'service-token', kind: 'api', clientClass: 'cli',
            route: '/v1/tools/run', method: 'OTHER', status: 204, durationMs: 42, bytes: 128, deviceClass: 'desktop',
            country: 'NL', utm: { source: 'news' }, referrerHost: 'example.test', visitor: 'a'.repeat(64),
            session: '11111111-1111-4111-8111-111111111111', account: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', now: TIME, fetch,
        });
        const ev = JSON.parse(sent[0].init.body).events[0];
        assert.equal(ingestAccepts(ev), true, 'the ingest would accept the event');
    }],
    ['the events the ingest refuses are refused here', async () => {
        const { sent, fetch } = stub();
        const base = { ingestUrl: INGEST, site: 'openvibe.test', serviceToken: 'service-token', fetch };
        const host253 = 'a'.repeat(63) + '.' + 'b'.repeat(63) + '.' + 'c'.repeat(63) + '.' + 'd'.repeat(61);
        const host254 = 'a'.repeat(63) + '.' + 'b'.repeat(63) + '.' + 'c'.repeat(63) + '.' + 'd'.repeat(62);
        await assert.rejects(() => report({ ...base, referrerHost: host254 }), /referrer host/, 'a host of 254 characters is refused');
        await assert.rejects(() => report({ ...base, route: ['/api'] }), /route/, 'a route that is an array is refused');
        await assert.rejects(() => report({ ...base, now: 0 }), /time/, 'a time of zero is outside the window');
        await assert.rejects(() => report({ ...base, now: Date.now() + 10 * 60 * 1000 }), /time/, 'and so is one ten minutes ahead');
        await assert.rejects(() => report({ ...base, visitor: ['a'.repeat(64)] }), /visitor/);
        await assert.rejects(() => report({ ...base, session: ['11111111-1111-4111-8111-111111111111'] }), /session/);
        await assert.rejects(() => report({ ...base, account: ['usr_01ARZ3NDEKTSV4RRFFQ69G5FAV'] }), /account/);
        await assert.rejects(() => report({ ...base, country: ['NL'] }), /country/);
        await assert.rejects(() => report({ ...base, id: ['11111111-1111-4111-8111-111111111111'] }), /id/);
        await assert.rejects(() => report({ ...base, utm: { source: 'a', medium: 'b', campaign: 'c', term: 'd', content: 'e', extra: 'f' } }), /utm/);
        assert.strictEqual(sent.length, 0, 'none of them left');

        // a host of 253 characters is the longest the ingest reads
        const { sent: sent2, fetch: fetch2 } = stub();
        await report({ ...base, fetch: fetch2, referrerHost: host253, now: TIME });
        assert.equal(ingestAccepts(JSON.parse(sent2[0].init.body).events[0]), true, 'and the ingest takes it');
        // the same name with the optional terminal dot is the same name: the length that counts is the
        // normalized one, so the ingest takes that one too.
        const { sent: sent3, fetch: fetch3 } = stub();
        await report({ ...base, fetch: fetch3, referrerHost: host253 + '.', now: TIME });
        assert.equal(ingestAccepts(JSON.parse(sent3[0].init.body).events[0]), true, 'a host of 253 characters with a trailing dot is still that host');
        await assert.rejects(() => report({ ...base, referrerHost: host254 + '.' }), /referrer host/, 'and a host of 254 characters is refused with one as well');
    }],    ['the ESM build carries the named export', async () => {
        const mod = await import('../esm/analytics.mjs');
        assert.strictEqual(typeof mod.report, 'function', 'the ESM build exports report by name');
        assert.strictEqual(typeof mod.collect, 'function', 'and still exports collect');
    }],
]);
