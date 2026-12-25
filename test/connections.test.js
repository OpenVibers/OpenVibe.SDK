'use strict';
// openvibe-sdk/connections: OpenVibe.Network's linked accounts (plan-restream B1's SDK half) through a real core
// client against a local stub: list (own and one platform), create (the secret is write-only: sent once, the view
// answers has_secret and never the secret), update and remove, the per-site grants, a service acting for a person
// (X-OV-Subject under its grant), and the argument checks done before any call.
const assert = require('assert');
const http = require('http');
const crypto = require('node:crypto');
const { serviceAuth } = require('openvibe-contracts');
const { createClient } = require('../src/core');
const { createConnectionsClient, STATUSES, NEXT_STEPS } = require('../src/connections');

(async () => {
    const seen = [];
    const issuer = 'https://openvibe.network';
    const audience = 'openvibe.network';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const now = Math.floor(Date.now() / 1000);
    const serviceToken = (cap) => serviceAuth.signServiceToken({
        iss: issuer, aud: [audience], sub: 'svc:live', actor_type: 'service', cap,
        iat: now, exp: now + 300, jti: 'tok_connections_test',
    }, keys.privateKey);
    let activeGrant = true;
    let presentConnection = true;
    let presentGrant = true;
    let dropWriteReply = false;
    let omitWriteBody = false;
    const VIEW = { id: 7, platform: 'robotstreamer', account_id: 'rs-1', label: 'Main robot', avatar: null, scopes: ['chat'], state: 'linked', has_secret: true, created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z', used_at: null };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            seen.push({
                method: req.method, url: req.url, subject: req.headers['x-ov-subject'] || null,
                cookie: req.headers.cookie, body: body ? JSON.parse(body) : null,
            });
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            const path = req.url.split('?')[0];
            if (path === '/api/v1/connections' && req.method === 'GET') {
                if (req.headers['x-ov-subject']) {
                    const token = req.headers.authorization?.slice('Bearer '.length);
                    const verified = serviceAuth.verifyServiceToken(token, { publicKey: keys.publicKey, issuer, audience });
                    if (!verified.ok) return json(403, { code: 'connections.service_capability' });
                    if (!activeGrant) return json(403, { code: 'connections.grant_required' });
                }
                return json(200, { connections: presentConnection ? [VIEW] : [] });
            }
            if (path === '/api/v1/connections' && req.method === 'POST') return json(201, { connection: VIEW });
            if (path === '/api/v1/connections/7' && req.method === 'PATCH') return json(200, { connection: { ...VIEW, label: 'Renamed' } });
            if (path === '/api/v1/connections/7' && req.method === 'DELETE') {
                if (!presentConnection) return json(404, { code: 'connections.not_found' });
                presentConnection = false;
                if (dropWriteReply) return res.destroy();
                if (omitWriteBody) { res.writeHead(204); return res.end(); }
                return json(200, { deleted: true, id: 7 });
            }
            if (path === '/api/v1/connections/grants' && req.method === 'GET') return json(200, { grants: [{ site: 'live', platform: 'robotstreamer', capability: 'connections.use:robotstreamer', created_at: '2026-12-20T00:00:00Z', revoked_at: null }] });
            if (path === '/api/v1/connections/grants' && req.method === 'POST') return json(201, { grant: { site: 'live', platform: 'robotstreamer', capability: 'connections.use:robotstreamer', created_at: '2026-12-20T00:00:00Z', revoked_at: null } });
            if (path === '/api/v1/connections/grants/live/robotstreamer' && req.method === 'DELETE') {
                if (!presentGrant) return json(404, { code: 'connections.grant_not_found' });
                presentGrant = false;
                if (dropWriteReply) return res.destroy();
                if (omitWriteBody) { res.writeHead(204); return res.end(); }
                return json(200, { revoked: true, site: 'live', platform: 'robotstreamer', capability: 'connections.use:robotstreamer' });
            }
            return json(404, { type: 'about:blank', title: 'nope', status: 404 });
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const client = createClient({ baseUrls: { network: base }, token: 'tok', retries: 0 });
    const conn = createConnectionsClient(client);
    const coreWithToken = (token) => createClient({
        baseUrls: { network: base }, getToken: async () => token, retries: 2, retryDelayMs: 1,
        headers: { Cookie: 'local_browser_session=fixture' }, credentials: 'include',
    });
    const U1 = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';

    try {
        const listed = await conn.list();
        assert.deepStrictEqual(listed.connections.map((c) => [c.id, c.platform, c.account_id, c.has_secret]), [[7, 'robotstreamer', 'rs-1', true]]);
        assert.ok(!('secret' in listed.connections[0]), 'the view never carries the secret');
        await conn.list({ platform: 'robotstreamer' });
        const created = await conn.create({ platform: 'robotstreamer', account_id: 'rs-1', label: 'Main robot', scopes: ['chat'], secret: 'rs-token-1' });
        assert.strictEqual(created.connection.id, 7);
        await conn.update(7, { label: 'Renamed' });
        assert.deepStrictEqual(await conn.remove(7), { deleted: true, id: 7 });
        await conn.grants.list();
        await conn.grants.create({ site: 'live', platform: 'robotstreamer' });
        await conn.grants.revoke('live', 'robotstreamer');
        const site = createConnectionsClient(coreWithToken(serviceToken(['network.connections.use']))).forPerson(U1);
        await site.list({ platform: 'robotstreamer' });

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
        assert.strictEqual(seen[8].cookie, undefined, 'delegated requests omit browser credentials');

        const adapterCalls = [];
        const jsonOnly = {
            async json(opts) {
                adapterCalls.push(opts);
                const response = await fetch(base + opts.path, { method: opts.method, signal: opts.signal });
                const body = response.status === 204 ? undefined : await response.json();
                if (!response.ok) throw Object.assign(new Error(body.code), { status: response.status, code: body.code });
                return body;
            },
        };
        for (const [remove, restore, confirmation, absent] of [
            [(c) => c.remove(7), () => { presentConnection = true; }, { deleted: true, id: 7 }, 'connections.not_found'],
            [(c) => c.grants.revoke('live', 'robotstreamer'), () => { presentGrant = true; },
                { revoked: true, site: 'live', platform: 'robotstreamer', capability: 'connections.use:robotstreamer' },
                'connections.grant_not_found'],
        ]) {
            restore();
            const adapter = createConnectionsClient(jsonOnly);
            assert.deepStrictEqual(await remove(adapter), confirmation);
            restore();
            dropWriteReply = true;
            const prior = seen.length;
            await assert.rejects(remove(adapter), (error) =>
                error.code === 'connections.outcome_unknown' && error.cause instanceof TypeError,
            'a JSON-only client can lose the reply after the write commits');
            assert.strictEqual(seen.length, prior + 1, 'the write is sent once');
            assert.strictEqual(adapterCalls.at(-1).retries, 0);
            dropWriteReply = false;
            const restarted = createConnectionsClient(jsonOnly);
            await assert.rejects(remove(restarted), { status: 404, code: absent });
            restore();
            omitWriteBody = true;
            await assert.rejects(remove(restarted), { code: 'connections.outcome_unknown' });
            omitWriteBody = false;
        }
        assert.deepStrictEqual(await createConnectionsClient(jsonOnly).list(), { connections: [] });
        assert.ok(!('retries' in adapterCalls.at(-1)), 'reads keep the adapter default retry budget');
        assert.ok(!('idempotencyKey' in adapterCalls.at(-1)), 'reads retain the default idempotency behavior');

        // Argument checks happen before any call.
        const before = seen.length;
        assert.throws(() => conn.create({ platform: 'robotstreamer', account_id: 'rs-1' }), TypeError, 'create without a secret is refused client-side');
        assert.throws(() => conn.create({ platform: 'RobotStreamer', account_id: 'rs-1', secret: 'x' }), TypeError, 'platform ids are lowercase');
        assert.throws(() => conn.update(0, { label: 'x' }), TypeError, 'a connection id is a positive integer');
        assert.throws(() => conn.remove('7'), TypeError, 'string ids are refused');
        assert.throws(() => conn.grants.create({ platform: 'robotstreamer' }), TypeError, 'a grant names its site');
        assert.throws(() => conn.forPerson('not-a-subject'), TypeError, 'forPerson takes a usr_ subject id');
        assert.throws(() => conn.forPerson(), TypeError);
        assert.throws(() => conn.forPerson(null), TypeError);
        await assert.rejects(conn.forPerson(U1).list(), { code: 'connections.service_capability' });
        const narrow = createConnectionsClient(coreWithToken(serviceToken([]))).forPerson(U1);
        await assert.rejects(narrow.list(), { code: 'connections.service_capability' });
        for (const cap of ['connections.use', 'connections.*', 'connections.use:robotstreamer', 'network.connections.robotstreamer.use']) {
            const unsupported = createConnectionsClient(coreWithToken(serviceToken([cap]))).forPerson(U1);
            await assert.rejects(unsupported.list(), { code: 'connections.service_capability' });
        }
        assert.throws(() => site.grants.list(), { code: 'connections.grants_person_only' });
        assert.throws(() => site.grants.create({ site: 'live', platform: 'robotstreamer' }), { code: 'connections.grants_person_only' });
        assert.throws(() => site.grants.revoke('live', 'robotstreamer'), { code: 'connections.grants_person_only' });
        assert.strictEqual(seen.length, before, 'no refused call reached the server');

        for (const cap of ['network.connections.*', 'network.*']) {
            await createConnectionsClient(coreWithToken(serviceToken([cap]))).forPerson(U1).list();
            assert.strictEqual(seen.at(-1).subject, U1);
        }

        activeGrant = false;
        await assert.rejects(site.list(), { status: 403, code: 'connections.grant_required' });
        const numeric = await conn.create({ platform: 'robotstreamer', account_id: 123, secret: 'local-fixture', state: null });
        assert.strictEqual(numeric.connection.id, 7);
        assert.strictEqual(seen.at(-1).body.account_id, 123);
        assert.throws(() => conn.create({ platform: 'robotstreamer', account_id: Number.MAX_SAFE_INTEGER + 1, secret: 'local-fixture' }), TypeError);

        const reloaded = createConnectionsClient(createClient({ baseUrls: { network: base }, retries: 2, retryDelayMs: 1 }));
        for (const [method, absent, path] of [
            [() => reloaded.remove(7), 'connections.not_found', '/api/v1/connections/7'],
            [() => reloaded.grants.revoke('live', 'robotstreamer'), 'connections.grant_not_found', '/api/v1/connections/grants/live/robotstreamer'],
        ]) {
            presentConnection = true;
            presentGrant = true;
            dropWriteReply = true;
            const prior = seen.filter((request) => request.method === 'DELETE' && request.url === path).length;
            await assert.rejects(method(), { code: 'connections.outcome_unknown' });
            assert.strictEqual(seen.filter((request) => request.method === 'DELETE' && request.url === path).length, prior + 1);
            dropWriteReply = false;
            await assert.rejects(method(), { status: 404, code: absent });
        }
        const aborted = AbortSignal.abort();
        await assert.rejects(reloaded.remove(7, { signal: aborted }), { code: 'sdk.aborted' });
        assert.deepStrictEqual([...STATUSES], ['authorized', 'needs_sign_in', 'error', 'disabled', 'unconfigured', 'unknown']);
        assert.ok(Object.isFrozen(STATUSES) && Object.isFrozen(NEXT_STEPS));
        assert.deepStrictEqual({ ...NEXT_STEPS }, {
            authorized: 'none', needs_sign_in: 'sign_in_again', error: 'sign_in_again', disabled: 'turn_on',
            unconfigured: 'wait_for_operator', unknown: 'sign_in_again',
        });
        const fake = { json: async (o) => { if (!o.method || o.method === 'GET') return { connections: [{ id: 7, platform: 'twitch' }] }; return { connection: { id: 7, platform: 'twitch' } }; } };
        const legacy = createConnectionsClient({ json: fake.json, kind: 'core' });
        const lres = await legacy.list();
        assert.deepStrictEqual([lres.connections[0].status, lres.connections[0].next_step], ['unknown', 'sign_in_again']);
        const cres = await legacy.create({ platform: 'twitch', account_id: 'a', secret: 'x' });
        assert.deepStrictEqual([cres.connection.status, cres.connection.next_step], ['unknown', 'sign_in_again']);
        const ures = await legacy.update(7, { label: 'L' });
        assert.deepStrictEqual([ures.connection.status, ures.connection.next_step], ['unknown', 'sign_in_again']);
        console.log('connections: ok');
    } finally {
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
