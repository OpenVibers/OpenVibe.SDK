'use strict';
// openvibe-sdk/views (12-16): the two-count view client for Node and the browser — track (splits 20 a call), counts
// (refs, real; splits 50 a call), aggregate, retention and report.me — with a fake fetch; the older createViewsClient still works.
const assert = require('assert');
const {
    createViewsClient, track, counts, aggregate, retention, report, eventOf, refOf,
    MEDIA_URL, REPORT_URL, MAX_BATCH, COUNTS_BATCH, DAYS, HOWS,
} = require('../src/views');

function fakeFetch(responder) {
    const calls = [];
    const fn = async (url, init = {}) => {
        const call = {
            url: String(url),
            method: init.method || 'GET',
            headers: init.headers || {},
            body: init.body ? JSON.parse(init.body) : null,
            signal: init.signal,
        };
        calls.push(call);
        const out = responder ? await responder(call) : { status: 200, body: {} };
        if (out && out.throw) throw out.throw;
        const status = out && out.status != null ? out.status : 200;
        return { ok: status >= 200 && status < 300, status, json: async () => (out && 'body' in out ? out.body : {}) };
    };
    fn.calls = calls;
    return fn;
}

const SVG = 'anon_9f2c1e7a4b';

(async () => {
    assert.strictEqual(MEDIA_URL, 'https://openvibe.media');
    assert.strictEqual(REPORT_URL, 'https://openvibe.report');
    assert.strictEqual(MAX_BATCH, 20);
    assert.strictEqual(COUNTS_BATCH, 50);
    assert.deepStrictEqual(DAYS, [7, 30, 90]);
    assert.ok(HOWS.includes('impression') && HOWS.includes('open') && HOWS.includes('watch') && HOWS.includes('chat'));

    // The older createViewsClient(client) stays for existing callers.
    {
        const calls = [];
        const client = { json: async (input) => { calls.push(input); return { results: [{ accepted: true, counted: true, engaged: false }] }; } };
        const views = createViewsClient(client, { baseUrl: 'https://media.test/' });
        await views.record({ ref: { service: 'media', kind: 'vod', id: 42 }, how: 'preview', seconds: 2, session: SVG });
        assert.deepStrictEqual(calls[0], {
            baseUrl: 'https://media.test', path: '/api/v1/views', method: 'POST', service: 'media', signal: undefined,
            json: { events: [{ ref: { service: 'media', kind: 'vod', id: '42' }, how: 'preview', seconds: 2, session: SVG }] },
        });
        await views.record([
            { ref: { service: 'live', kind: 'stream', id: '7', site: 'network', creator: 'maticus' }, how: 'live', seconds: 61 },
            { ref: { service: 'media', kind: 'clip', id: '3' }, how: 'watch', seconds: 30, of_seconds: 90 },
        ]);
        assert.strictEqual(calls[1].json.events.length, 2);
        assert.strictEqual(calls[1].json.events[0].ref.site, 'network');
        await views.counts({ service: 'media', kind: 'vod', id: 42 });
        assert.deepStrictEqual(calls[2].query, { service: 'media', kind: 'vod', id: '42' });
        await views.counts({ service: 'media', kind: 'vod', id: 42 }, { real: true });
        assert.deepStrictEqual(calls[3].query, { service: 'media', kind: 'vod', id: '42', real: '1' });
        calls.splice(3, 1);
        // The bound client reads the same aggregate + retention the standalone functions do (plan-views item 4).
        await views.aggregate({ scope: 'creator', id: 'user_aaa', days: 7, by_day: true, people: true, real: true });
        assert.strictEqual(calls[3].path, '/api/v1/views/aggregate');
        assert.deepStrictEqual(calls[3].query, { scope: 'creator', id: 'user_aaa', days: '7', real: '1', by_day: '1', people: '1' });
        await views.retention({ service: 'media', kind: 'vod', id: 42 });
        assert.strictEqual(calls[4].path, '/api/v1/views/retention');
        assert.deepStrictEqual(calls[4].query, { service: 'media', kind: 'vod', id: '42' });
        assert.throws(() => views.aggregate({ scope: 'network' }), /scope is item, creator or site/);
        assert.throws(() => views.aggregate({ days: 0 }), /days is 1.365/);
        assert.throws(() => views.record(Array.from({ length: 21 }, () => ({ ref: { service: 'media', kind: 'clip', id: '1' }, how: 'preview', seconds: 2 }))), /at most 20/);
    }

    // Core attach: createClient().views is the bound views client over core json().
    {
        const { createClient } = require('../src/core');
        const seen = [];
        const client = createClient({
            baseUrls: { media: 'https://media.test' }, retries: 0,
            fetch: async (url, init) => { seen.push({ url: String(url), init }); return new Response(JSON.stringify({ buckets: Array(20).fill(0) }), { headers: { 'content-type': 'application/json' } }); },
        });
        assert.strictEqual(typeof client.views.aggregate, 'function');
        assert.strictEqual(typeof client.views.retention, 'function');
        assert.deepStrictEqual(await client.views.retention({ service: 'media', kind: 'vod', id: '42' }), { buckets: Array(20).fill(0) });
        assert.ok(new URL(seen[0].url).pathname === '/api/v1/views/retention', seen[0].url);
        assert.strictEqual(new URL(seen[0].url).origin, 'https://media.test', 'client.views uses baseUrls.media, not production Media');
        await client.views.record({ ref: { service: 'media', kind: 'vod', id: 42 }, how: 'preview', seconds: 2, session: SVG });
        await client.views.counts({ service: 'media', kind: 'vod', id: 42 });
        await client.views.aggregate({ scope: 'item', id: '42', days: 7 });
        assert.deepStrictEqual(seen.map((c) => new URL(c.url).origin), Array(4).fill('https://media.test'), 'every client.views call stays on the configured Media');
    }

    // client.views.counts asks for the real numbers with { real: true }, like the standalone counts(); the client's own
    // token (the creator's, an admin's or a service's) goes with it, and without real the read stays the public one.
    {
        const { createClient } = require('../src/core');
        const seen = [];
        const client = createClient({
            baseUrls: { media: 'https://media.test' }, token: 'creatortoken', retries: 0,
            fetch: async (url, init) => {
                seen.push({ url: new URL(String(url)), auth: new Headers(init && init.headers).get('authorization') });
                return new Response(JSON.stringify({ ref: { service: 'media', kind: 'vod', id: '42' }, counts: { views: 9, peak_concurrent: null, real: { people: 4 } } }), { headers: { 'content-type': 'application/json' } });
            },
        });
        const out = await client.views.counts({ service: 'media', kind: 'vod', id: 42 }, { real: true });
        assert.deepStrictEqual(out.counts.real, { people: 4 });
        assert.strictEqual(seen[0].url.pathname, '/api/v1/views/counts');
        assert.strictEqual(seen[0].url.searchParams.get('real'), '1', 'client.views.counts sends real=1 when asked');
        assert.strictEqual(seen[0].url.searchParams.get('id'), '42');
        assert.strictEqual(seen[0].auth, 'Bearer creatortoken');
        await client.views.counts({ service: 'media', kind: 'vod', id: 42 });
        assert.strictEqual(seen[1].url.searchParams.has('real'), false, 'no real=1 unless asked');
        await client.views.counts({ service: 'media', kind: 'vod', id: 42 }, { real: false });
        assert.strictEqual(seen[2].url.searchParams.has('real'), false);
    }

    // Core attach with no baseUrls.media: discovery gives the Media origin; a token never goes to openvibe.media.
    {
        const { createClient } = require('../src/core');
        const seen = [];
        const client = createClient({
            network: 'https://network.staging.test', token: 'stagingtoken', retries: 0,
            fetch: async (url, init) => {
                seen.push({ url: String(url), auth: new Headers(init && init.headers).get('authorization') });
                const body = String(url).endsWith('/.well-known/openvibe')
                    ? { services: [{ id: 'media', origin: 'https://media.staging.test/' }], contracts: { version: '0.0.0' } }
                    : { buckets: Array(20).fill(0) };
                return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
            },
            onWarning: () => {},
        });
        await client.views.retention({ service: 'media', kind: 'vod', id: '42' });
        const media = seen.filter((c) => !c.url.endsWith('/.well-known/openvibe'));
        assert.strictEqual(media.length, 1);
        assert.strictEqual(new URL(media[0].url).origin, 'https://media.staging.test');
        assert.ok(!seen.some((c) => c.url.startsWith(MEDIA_URL)), 'nothing goes to production Media');
    }

    // createViewsClient(client) with no baseUrl leaves it out (service: 'media' finds the origin); aggregate passes
    // signal, timeoutMs and deadlineMs to the call.
    {
        const calls = [];
        const views = createViewsClient({ json: async (input) => { calls.push(input); return {}; } });
        await views.retention({ service: 'media', kind: 'vod', id: 1 });
        assert.strictEqual(calls[0].baseUrl, undefined);
        assert.strictEqual(calls[0].service, 'media');
        const ac = new AbortController();
        await views.aggregate({ scope: 'site', id: 'network', signal: ac.signal, timeoutMs: 1500, deadlineMs: 4000 });
        assert.strictEqual(calls[1].signal, ac.signal);
        assert.strictEqual(calls[1].timeoutMs, 1500);
        assert.strictEqual(calls[1].deadlineMs, 4000);
        assert.deepStrictEqual(calls[1].query, { scope: 'site', id: 'network' });
    }

    // The docs list the views client's four methods and client.views.
    {
        const fs = require('fs');
        const path = require('path');
        const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
        const row = readme.split('\n').find((l) => l.startsWith('| `openvibe-sdk/views`'));
        const guide = fs.readFileSync(path.join(__dirname, '..', 'docs', 'views.md'), 'utf8');
        const section = guide.slice(guide.indexOf('## `createViewsClient(client)`'));
        for (const text of [row, section]) {
            for (const word of ['`record`', '`counts`', '`aggregate', '`retention', 'client.views', 'baseUrls.media']) {
                assert.ok(text.includes(word.replace(/`$/, '')), `docs mention ${word}`);
            }
        }
    }

    // eventOf and refOf validate the new fields.
    assert.deepStrictEqual(
        eventOf({ ref: { service: 'live', kind: 'stream', id: 7 }, how: 'watch', seconds: 4, start: true, of_seconds: 42 }),
        { ref: { service: 'live', kind: 'stream', id: '7' }, how: 'watch', seconds: 4, start: true, of_seconds: 42 },
    );
    assert.deepStrictEqual(
        eventOf({ ref: { service: 'network', kind: 'feed', id: 'p1' }, how: 'bot', seconds: 0, agent: 'GPTBot' }),
        { ref: { service: 'network', kind: 'feed', id: 'p1' }, how: 'bot', seconds: 0, agent: 'GPTBot' },
    );
    const SUBJECT = 'usr_01JZ00000000000000000000D1';
    assert.deepStrictEqual(
        eventOf({ ref: { service: 'chat', kind: 'dm', id: 'c1' }, how: 'chat', seconds: 0, subject: SUBJECT }),
        { ref: { service: 'chat', kind: 'dm', id: 'c1' }, how: 'chat', seconds: 0, subject: SUBJECT },
        'a service can record a person posting as engaged and name the person for Media to credit',
    );
    assert.throws(() => eventOf({ ref: { service: 'chat', kind: 'dm', id: 'c1' }, how: 'chat', seconds: 0, subject: 'not-a-subject' }), /subject is a person subject/);
    assert.throws(() => eventOf({ ref: { service: 'media', kind: 'clip', id: '1' }, how: 'scroll', seconds: 2 }), /how is/);
    assert.throws(() => refOf({ service: 'Media', kind: 'clip', id: '1' }), /service is a service id/);
    assert.throws(() => eventOf({ ref: { service: 'media', kind: 'clip', id: '1' }, how: 'watch', seconds: 1, session: 'short' }), /session is/);
    assert.throws(() => eventOf({ ref: { service: 'network', kind: 'feed', id: '1' }, how: 'bot', seconds: 0, agent: 'a/b' }), /agent is/);

    // track: 45 events become 3 POSTs of 20, 20 and 5; the token, default session and service go on each.
    {
        const fetchImpl = fakeFetch((call) => ({
            body: { results: call.body.events.map((e, i) => ({ accepted: true, counted: false, engaged: false, public: true, n: e.ref.id })) },
        }));
        const events = Array.from({ length: 45 }, (_, i) => ({ ref: { kind: 'post', id: String(i) }, how: 'impression', seconds: 1 }));
        const out = await track(events, { token: 'testtoken', session: SVG, service: 'community', fetchImpl });
        assert.strictEqual(fetchImpl.calls.length, 3);
        assert.deepStrictEqual(fetchImpl.calls.map((c) => c.body.events.length), [20, 20, 5]);
        for (const call of fetchImpl.calls) {
            assert.strictEqual(call.url, 'https://openvibe.media/api/v1/views');
            assert.strictEqual(call.method, 'POST');
            assert.strictEqual(call.headers.Authorization, 'Bearer testtoken');
            assert.strictEqual(call.headers['Content-Type'], 'application/json');
            for (const e of call.body.events) {
                assert.strictEqual(e.session, SVG);
                assert.strictEqual(e.ref.service, 'community');
            }
        }
        assert.strictEqual(out.results.length, 45);
        assert.strictEqual(out.results[44].n, '44');

        const fetch2 = fakeFetch(() => ({ body: { results: [{ accepted: true, counted: false, engaged: false }] } }));
        await track({ ref: { service: 'community', kind: 'post', id: '1' }, how: 'open', seconds: 0 }, { fetchImpl: fetch2 });
        assert.strictEqual(fetch2.calls[0].headers.Authorization, undefined);
        assert.strictEqual(fetch2.calls[0].body.events[0].session, undefined);
        await track({ ref: { service: 'chat', kind: 'dm', id: '1' }, how: 'chat', seconds: 0, subject: SUBJECT }, { token: 'svctoken', fetchImpl: fetch2 });
        assert.strictEqual(fetch2.calls[1].body.events[0].subject, SUBJECT, 'the posting person subject reaches Media');
        await assert.rejects(() => track([], { fetchImpl }), /at least one event/);
    }

    // counts: refs array, real=1 with the token, more than 50 split into calls of 50, merged by key.
    {
        const fetchImpl = fakeFetch((call) => {
            const refs = JSON.parse(new URL(call.url).searchParams.get('refs'));
            return { body: { counts: Object.fromEntries(refs.map((r) => [`${r.service}:${r.kind}:${r.id}`, { views: Number(r.id), peak_concurrent: null }])) } };
        });
        const refs = Array.from({ length: 51 }, (_, i) => ({ service: 'media', kind: 'vod', id: String(i) }));
        const out = await counts(refs, { token: 'svctoken', real: true, fetchImpl });
        assert.strictEqual(fetchImpl.calls.length, 2);
        const q0 = new URL(fetchImpl.calls[0].url);
        assert.strictEqual(q0.origin + q0.pathname, 'https://openvibe.media/api/v1/views/counts');
        assert.strictEqual(JSON.parse(q0.searchParams.get('refs')).length, 50);
        assert.strictEqual(q0.searchParams.get('real'), '1');
        assert.strictEqual(fetchImpl.calls[0].headers.Authorization, 'Bearer svctoken');
        assert.strictEqual(JSON.parse(new URL(fetchImpl.calls[1].url).searchParams.get('refs')).length, 1);
        assert.strictEqual(Object.keys(out.counts).length, 51);
        assert.deepStrictEqual(out.counts['media:vod:0'], { views: 0, peak_concurrent: null });

        const fetch3 = fakeFetch((call) => {
            const refs = JSON.parse(new URL(call.url).searchParams.get('refs'));
            return { body: { counts: { [`${refs[0].service}:${refs[0].kind}:${refs[0].id}`]: { views: 3, peak_concurrent: null } } } };
        });
        const one = await counts({ service: 'media', kind: 'clip', id: '9' }, { fetchImpl: fetch3 });
        assert.strictEqual(new URL(fetch3.calls[0].url).searchParams.get('real'), null);
        assert.strictEqual(fetch3.calls[0].headers.Authorization, undefined);
        assert.deepStrictEqual(one.counts, { 'media:clip:9': { views: 3, peak_concurrent: null } });
        const empty = await counts([], { fetchImpl: fetch3 });
        assert.deepStrictEqual(empty, { counts: {} });
        assert.strictEqual(fetch3.calls.length, 1);
    }

    // aggregate: Media's aggregate read with scope, id, days, real and the optional filters.
    {
        const fetchImpl = fakeFetch(() => ({ body: { scope: 'creator', id: 'usr_x', days: 7, from: '2026-12-10', to: '2026-12-16', real: true, rows: [], totals: { views: 5 }, daily: [],
            hours: [{ hour: '2026-12-16T14', views: 3, engaged: 1 }], by_kind: [{ service: 'live', kind: 'clip', views: 2, watched: 1 }],
            people: { total: 5, new: 4, returning: 1 } } }));
        const out = await aggregate({
            scope: 'creator', id: 'usr_x', days: 7, real: true, token: 'svctoken',
            creator: 'usr_x', limit: 20, offset_days: 7, by_day: true, by_agent: true, by_hour: true, by_kind: true, people: true, fetchImpl,
        });
        assert.strictEqual(fetchImpl.calls.length, 1);
        const u = new URL(fetchImpl.calls[0].url);
        assert.strictEqual(u.origin + u.pathname, 'https://openvibe.media/api/v1/views/aggregate');
        assert.strictEqual(u.searchParams.get('scope'), 'creator');
        assert.strictEqual(u.searchParams.get('id'), 'usr_x');
        assert.strictEqual(u.searchParams.get('days'), '7');
        assert.strictEqual(u.searchParams.get('real'), '1');
        assert.strictEqual(u.searchParams.get('creator'), 'usr_x');
        assert.strictEqual(u.searchParams.get('limit'), '20');
        assert.strictEqual(u.searchParams.get('offset_days'), '7');
        assert.strictEqual(u.searchParams.get('by_day'), '1');
        assert.strictEqual(u.searchParams.get('by_agent'), '1', 'which crawlers looked reaches Media');
        assert.strictEqual(u.searchParams.get('by_hour'), '1', 'views by hour reaches Media');
        assert.strictEqual(u.searchParams.get('by_kind'), '1', 'views by kind reaches Media');
        assert.strictEqual(u.searchParams.get('people'), '1', 'new vs returning people reaches Media');
        assert.strictEqual(fetchImpl.calls[0].headers.Authorization, 'Bearer svctoken');
        assert.strictEqual(out.totals.views, 5);
        assert.deepStrictEqual(out.hours, [{ hour: '2026-12-16T14', views: 3, engaged: 1 }]);
        assert.deepStrictEqual(out.by_kind, [{ service: 'live', kind: 'clip', views: 2, watched: 1 }]);
        assert.deepStrictEqual(out.people, { total: 5, new: 4, returning: 1 });
        const plain = fakeFetch(() => ({ body: { scope: 'item', id: null, days: 7, from: '2026-12-10', to: '2026-12-16', real: false, rows: [], totals: { views: 1 } } }));
        await aggregate({ scope: 'item', fetchImpl: plain });
        const plainUrl = new URL(plain.calls[0].url);
        assert.strictEqual(plainUrl.searchParams.get('by_hour'), null, 'not asked unless asked');
        assert.strictEqual(plainUrl.searchParams.get('by_kind'), null, 'not asked unless asked');
        assert.strictEqual(plainUrl.searchParams.get('people'), null, 'not asked unless asked');
        await assert.rejects(() => aggregate({ scope: 'world', fetchImpl }), /scope is item, creator or site/);
        await assert.rejects(() => aggregate({ scope: 'creator', days: 0, fetchImpl }), /days is 1–365/);
        await assert.rejects(() => aggregate({ scope: 'creator', limit: 0, fetchImpl }), /limit is 1–500/);
    }

    // retention: Media's 20-bucket watch-through curve, private to the creator, an admin or a service.
    {
        const fetchImpl = fakeFetch(() => ({ body: { buckets: Array.from({ length: 20 }, (_, i) => 100 - i) } }));
        const out = await retention({ service: 'media', kind: 'vod', id: 42 }, { token: 'svctoken', baseUrl: 'https://media.test/', fetchImpl });
        assert.strictEqual(fetchImpl.calls.length, 1);
        const u = new URL(fetchImpl.calls[0].url);
        assert.strictEqual(u.origin + u.pathname, 'https://media.test/api/v1/views/retention');
        assert.strictEqual(u.searchParams.get('service'), 'media');
        assert.strictEqual(u.searchParams.get('kind'), 'vod');
        assert.strictEqual(u.searchParams.get('id'), '42');
        assert.strictEqual(fetchImpl.calls[0].method, 'GET');
        assert.strictEqual(fetchImpl.calls[0].headers.Authorization, 'Bearer svctoken');
        assert.strictEqual(out.buckets.length, 20);
        assert.strictEqual(out.buckets[0], 100);
        await retention({ service: 'live', kind: 'stream', id: 's1' }, { token: () => 'fntoken', fetchImpl });
        assert.strictEqual(fetchImpl.calls[1].headers.Authorization, 'Bearer fntoken');
        await assert.rejects(() => retention({ service: 'media', kind: 'vod', id: '' }, { fetchImpl }), /id is 1/);
        const forbidden = fakeFetch(() => ({ status: 403, body: { status: 403, code: 'views.retention', detail: "Only the item's creator, an admin or a service reads its retention" } }));
        await assert.rejects(() => retention({ service: 'media', kind: 'vod', id: '42' }, { fetchImpl: forbidden }), (err) => {
            assert.strictEqual(err.name, 'OpenVibeError');
            assert.strictEqual(err.status, 403);
            assert.strictEqual(err.code, 'views.retention');
            return true;
        });
    }

    // report.me: Report's /api/v1/views/me with the person's token and 7, 30 or 90 days.
    {
        const fetchImpl = fakeFetch(() => ({ body: { subject: 'usr_x', days: 30, from: '2026-11-17', to: '2026-12-16', totals: { views: 10 }, previous: { from: '2026-10-18', to: '2026-11-16', totals: { views: 8 } }, change_pct: { views: 25 }, funnel: [], by_site: [], by_day: [], top_items: [] } }));
        const out = await report.me({ token: 'testtoken', days: 30, fetchImpl });
        assert.strictEqual(fetchImpl.calls[0].url, 'https://openvibe.report/api/v1/views/me?days=30');
        assert.strictEqual(fetchImpl.calls[0].headers.Authorization, 'Bearer testtoken');
        assert.strictEqual(out.change_pct.views, 25);
        await report.me({ token: 'testtoken', fetchImpl });
        assert.strictEqual(fetchImpl.calls[1].url, 'https://openvibe.report/api/v1/views/me');
        await assert.rejects(() => report.me({ token: 'testtoken', days: 14, fetchImpl }), /days is one of 7, 30, 90/);
        const custom = fakeFetch(() => ({ body: { subject: 'usr_x' } }));
        await report.me({ token: () => 'fntoken', baseUrl: 'https://report.test/', fetchImpl: custom });
        assert.strictEqual(custom.calls[0].url, 'https://report.test/api/v1/views/me');
        assert.strictEqual(custom.calls[0].headers.Authorization, 'Bearer fntoken');
    }

    // Errors are OpenVibeError: a problem+json carries status, code and detail; a network failure is sdk.network_error.
    {
        const down = fakeFetch(() => ({ status: 400, body: { status: 400, code: 'views.refs', detail: 'refs is an array of at most 50 refs' } }));
        await assert.rejects(() => counts({ service: 'media', kind: 'clip', id: '1' }, { fetchImpl: down }), (err) => {
            assert.strictEqual(err.name, 'OpenVibeError');
            assert.strictEqual(err.status, 400);
            assert.strictEqual(err.code, 'views.refs');
            assert.match(err.detail, /at most 50/);
            return true;
        });
        const broken = fakeFetch(() => ({ throw: new Error('connect ECONNREFUSED') }));
        await assert.rejects(() => track({ ref: { service: 'media', kind: 'clip', id: '1' }, how: 'preview', seconds: 1 }, { fetchImpl: broken }), (err) => {
            assert.strictEqual(err.name, 'OpenVibeError');
            assert.strictEqual(err.code, 'sdk.network_error');
            return true;
        });
    }

    console.log('views: track splits 20, counts reads refs with real, aggregate/retention read Media, report.me reads Report and chat is a how');
})().catch((error) => { console.error(error); process.exitCode = 1; });
