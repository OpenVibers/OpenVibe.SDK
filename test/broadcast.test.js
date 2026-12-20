'use strict';
/**
 * openvibe-sdk/broadcast: the owner's canonical-broadcast reads on OpenVibe.Media
 * (GET /v1/broadcasts, /:objectId, /parts, /health, /events) through a real core client
 * against one local stub: routes, the openvibe.media audience, id/limit checks done
 * before any call, and a refused (401) caller surfacing the core error untouched.
 *
 *   node test/broadcast.test.js
 */
const assert = require('assert');
const http = require('http');
const { createClient } = require('../src/core');
const { createBroadcastClient } = require('../src/broadcast');

const OBJECT = `med_${'01JAB2C3D4E5F6G7H8J9K0MNPQ'.slice(0, 26)}`;

(async () => {
    assert.throws(() => createBroadcastClient({}), /core client/, 'a core client is required');

    const seen = [];
    const audiences = [];
    const server = http.createServer((req, res) => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null });
        const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (req.headers.authorization === 'Bearer refused') return json(401, { type: 'token.invalid', title: 'bad token', status: 401 });
        if (req.url.startsWith('/v1/broadcasts?') || req.url === '/v1/broadcasts') return json(200, { broadcasts: [], next_before: null });
        if (req.url.includes('/parts')) return json(200, { object_id: OBJECT, revision: 1, parts: [], gaps: [] });
        if (req.url.includes('/health')) return json(200, { object_id: OBJECT, interruptions: 0 });
        if (req.url.includes('/events')) return json(200, { events: [], next_cursor: null });
        return json(200, { object_id: OBJECT, revision: 1, state: 'ended' });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        const client = createClient({
            baseUrls: { media: base },
            getToken: ({ audience }) => { audiences.push(audience); return 'tok'; },
            retries: 0,
        });
        const broadcasts = createBroadcastClient(client);

        assert.deepStrictEqual(await broadcasts.list({ limit: 5 }), { broadcasts: [], next_before: null });
        await broadcasts.list();
        await broadcasts.get(OBJECT);
        assert.deepStrictEqual((await broadcasts.parts(OBJECT)).object_id, OBJECT);
        await broadcasts.health(OBJECT);
        const CURSOR = `${'a'.repeat(20)}.${'b'.repeat(43)}`;
        await broadcasts.events(OBJECT, { limit: 10, cursor: CURSOR });

        assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url}`), [
            'GET /v1/broadcasts?limit=5',
            'GET /v1/broadcasts',
            `GET /v1/broadcasts/${OBJECT}`,
            `GET /v1/broadcasts/${OBJECT}/parts`,
            `GET /v1/broadcasts/${OBJECT}/health`,
            `GET /v1/broadcasts/${OBJECT}/events?limit=10&cursor=${CURSOR}`,
        ]);
        assert.ok(audiences.length > 0 && audiences.every((a) => a === 'openvibe.media'), 'every call uses the media audience');

        // Local validation: bad ids and limits never reach the network.
        const before = seen.length;
        assert.throws(() => broadcasts.get('vod_1'), /med_/);
        assert.throws(() => broadcasts.get([OBJECT]), /med_/, 'an array-valued id is rejected, not coerced');
        assert.throws(() => broadcasts.get({ toString: () => OBJECT }), /med_/, 'an object-valued id is rejected');
        assert.throws(() => broadcasts.list({ before: [OBJECT] }), /before is a med_ id/, 'an array-valued before is rejected');
        assert.throws(() => broadcasts.parts(''), /med_/);
        assert.throws(() => broadcasts.list({ limit: 0 }), /limit/);
        assert.throws(() => broadcasts.list({ limit: 51 }), /limit is 1\.\.50/, 'list limit matches Media bounded()');
        assert.throws(() => broadcasts.list({ limit: 'x' }), /limit/);
        assert.throws(() => broadcasts.list({ before: 'vod_1' }), /before is a med_ id/, 'before matches Media OBJECT validation');
        assert.throws(() => broadcasts.events(OBJECT, { limit: 101 }), /limit is 1\.\.100/, 'events limit matches the timeline-event-query contract');
        assert.throws(() => broadcasts.events(OBJECT, { cursor: 'abc' }), /cursor is an opaque/, 'cursor matches the verified-events reader shape');
        assert.strictEqual(seen.length, before, 'invalid calls made no request');

        // Boundary values Media accepts do reach the network (list 50, events 100, med_ before).
        const boundaryAt = seen.length;
        await broadcasts.list({ limit: 50, before: OBJECT });
        await broadcasts.events(OBJECT, { limit: 100 });
        assert.strictEqual(seen.length, boundaryAt + 2, 'boundary-valid calls made requests');

        // Entry points: the advertised subpath (CJS + ESM), the root registry, and the core binding.
        const viaPackage = require('openvibe-sdk/broadcast');
        assert.strictEqual(typeof viaPackage.createBroadcastClient, 'function', 'CJS self-referencing import resolves');
        const viaEsm = await import('openvibe-sdk/broadcast');
        assert.strictEqual(typeof viaEsm.createBroadcastClient, 'function', 'ESM self-referencing import resolves');
        assert.strictEqual(typeof require('../index').broadcast.createBroadcastClient, 'function', 'root registry exposes broadcast');
        assert.strictEqual(typeof client.broadcast().list, 'function', 'core client binds broadcast()');
        assert.strictEqual(typeof require('../browser').broadcast.createBroadcastClient, 'function', 'browser entry exposes broadcast (no service-token code: the factory only calls client.json)');
        await client.broadcast().list();

        // Refused caller: a 401 from the core surfaces as-is, exactly one attempt.
        const refused = createBroadcastClient(createClient({
            baseUrls: { media: base },
            getToken: () => 'refused',
            retries: 0,
        }));
        await assert.rejects(() => refused.list(), (e) => e && (e.status === 401 || /401|token/.test(String(e.message || e.code || ''))), '401 surfaces');
        console.log('broadcast: all checks passed');
    } finally {
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
