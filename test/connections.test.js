'use strict';
// openvibe-sdk/connections: OpenVibe.Network's linked accounts (plan-restream B1's SDK half) through a real core
// client against a local stub: list (own and one platform), create (the secret is write-only: sent once, the view
// answers has_secret and never the secret), update and remove, the per-site grants, a service acting for a person
// (X-OV-Subject under its grant), and the argument checks done before any call.
const assert = require('assert');
const http = require('http');
const { createClient } = require('../src/core');
const { createConnectionsClient } = require('../src/connections');

(async () => {
    const seen = [];
    const VIEW = { id: 7, platform: 'robotstreamer', account_id: 'rs-1', label: 'Main robot', avatar: null, scopes: ['chat'], state: 'linked', has_secret: true, created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z', used_at: null };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            seen.push({ method: req.method, url: req.url, subject: req.headers['x-ov-subject'] || null, body: body ? JSON.parse(body) : null });
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            const path = req.url.split('?')[0];
            if (path === '/api/v1/connections' && req.method === 'GET') return json(200, { connections: [VIEW] });
            if (path === '/api/v1/connections' && req.method === 'POST') return json(201, { connection: VIEW });
            if (path === '/api/v1/connections/7' && req.method === 'PATCH') return json(200, { connection: { ...VIEW, label: 'Renamed' } });
            if (path === '/api/v1/connections/7' && req.method === 'DELETE') return json(200, { deleted: true, id: 7 });
            if (path === '/api/v1/connections/grants' && req.method === 'GET') return json(200, { grants: [{ site: 'live', platform: 'robotstreamer', capability: 'connections.use:robotstreamer', created_at: '2026-12-20T00:00:00Z', revoked_at: null }] });
            if (path === '/api/v1/connections/grants' && req.method === 'POST') return json(201, { grant: { site: 'live', platform: 'robotstreamer', capability: 'connections.use:robotstreamer', created_at: '2026-12-20T00:00:00Z', revoked_at: null } });
            if (path === '/api/v1/connections/grants/live/robotstreamer' && req.method === 'DELETE') return json(200, { revoked: true, site: 'live', platform: 'robotstreamer', capability: 'connections.use:robotstreamer' });
            return json(404, { type: 'about:blank', title: 'nope', status: 404 });
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const client = createClient({ baseUrls: { network: base }, token: 'tok', retries: 0 });
    const conn = createConnectionsClient(client);
    const U1 = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';

    try {
        const listed = await conn.list();
        assert.deepStrictEqual(listed.connections.map((c) => [c.id, c.platform, c.account_id, c.has_secret]), [[7, 'robotstreamer', 'rs-1', true]]);
        assert.ok(!('secret' in listed.connections[0]), 'the view never carries the secret');
        await conn.list({ platform: 'robotstreamer' });
        const created = await conn.create({ platform: 'robotstreamer', account_id: 'rs-1', label: 'Main robot', scopes: ['chat'], secret: 'rs-token-1' });
        assert.strictEqual(created.connection.id, 7);
        await conn.update(7, { label: 'Renamed' });
        await conn.remove(7);
        await conn.grants.list();
        await conn.grants.create({ site: 'live', platform: 'robotstreamer' });
        await conn.grants.revoke('live', 'robotstreamer');
        await conn.forPerson(U1).list({ platform: 'robotstreamer' });

        assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url}`), [
            'GET /api/v1/connections',
            'GET /api/v1/connections?platform=robotstreamer',
            'POST /api/v1/connections',
            'PATCH /api/v1/connections/7',
            'DELETE /api/v1/connections/7',
            'GET /api/v1/connections/grants',
            'POST /api/v1/connections/grants',
            'DELETE /api/v1/connections/grants/live/robotstreamer',
            'GET /api/v1/connections?platform=robotstreamer',
        ]);
        assert.deepStrictEqual(seen[2].body, { platform: 'robotstreamer', account_id: 'rs-1', label: 'Main robot', scopes: ['chat'], secret: 'rs-token-1' }, 'create sends the secret once, write-only');
        assert.deepStrictEqual(seen[3].body, { label: 'Renamed' });
        assert.deepStrictEqual(seen[6].body, { site: 'live', platform: 'robotstreamer' });
        assert.ok(seen.slice(0, 8).every((s) => s.subject === null), 'a person\'s own client names nobody');
        assert.strictEqual(seen[8].subject, U1, 'forPerson names the person (the service acts under its grant)');

        // Argument checks happen before any call.
        const before = seen.length;
        assert.throws(() => conn.create({ platform: 'robotstreamer', account_id: 'rs-1' }), TypeError, 'create without a secret is refused client-side');
        assert.throws(() => conn.create({ platform: 'RobotStreamer', account_id: 'rs-1', secret: 'x' }), TypeError, 'platform ids are lowercase');
        assert.throws(() => conn.update(0, { label: 'x' }), TypeError, 'a connection id is a positive integer');
        assert.throws(() => conn.remove('7'), TypeError, 'string ids are refused');
        assert.throws(() => conn.grants.create({ platform: 'robotstreamer' }), TypeError, 'a grant names its site');
        assert.throws(() => conn.forPerson('not-a-subject'), TypeError, 'forPerson takes a usr_ subject id');
        assert.strictEqual(seen.length, before, 'no refused call reached the server');
        console.log('connections: ok');
    } finally {
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
