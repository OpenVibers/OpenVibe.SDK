'use strict';
/**
 * Relay platforms by ability, from the one list (openvibe-sdk/platforms), never by name. A place whose chat may not
 * be kept (`log` off) is refused by the chat archive and its MCP tool, by every spelling it has; a place whose chat
 * OpenVibe does not read (`chat_read` off) gets no relay route; a place that cannot be connected (`link` off, not a
 * server of your own) is refused by connections. None of it sends a request. Places with the ability work as before,
 * a place the list does not know yet is left to the service, and the words the tools show come from the list.
 */
const assert = require('node:assert/strict');
const { stubServer, send, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createConnectionsClient } = require('../src/connections');
const { createChatClient, MCP_TOOLS } = require('../src/chat');
const { createRoutes } = require('../src/routes');
const platforms = require('../src/platforms');

const without = (ability) => platforms.all().filter((p) => !p.can[ability]);
const spellings = (p) => [p.id, p.name, ...p.aka];

async function platformStub() {
    return stubServer((req, res, body) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const jsonBody = body && body.length ? JSON.parse(String(body)) : {};
        if (url.pathname === '/api/v1/connections' && req.method === 'GET') {
            const platform = url.searchParams.get('platform') || 'twitch';
            return send(res, 200, { connections: [{ id: 7, platform, account_id: 'acct-1', label: null, avatar: null, scopes: [], state: 'linked', has_secret: true, created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z', used_at: null }] });
        }
        if (url.pathname === '/api/v1/connections' && req.method === 'POST') {
            return send(res, 201, { connection: { id: 7, platform: jsonBody.platform, account_id: jsonBody.account_id, label: null, avatar: null, scopes: [], state: 'linked', has_secret: true, created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z', used_at: null } });
        }
        if (url.pathname === '/api/v1/connections/grants' && req.method === 'POST') {
            return send(res, 201, { grant: { site: jsonBody.site, platform: jsonBody.platform, capability: `connections.use:${jsonBody.platform}`, created_at: '2026-12-20T00:00:00Z', revoked_at: null } });
        }
        if (url.pathname.startsWith('/api/v1/connections/grants/') && req.method === 'DELETE') {
            const [, , , , , site, platform] = url.pathname.split('/');
            return send(res, 200, { revoked: true, site, platform, capability: `connections.use:${platform}` });
        }
        if (url.pathname.startsWith('/api/v1/archive/')) return send(res, 200, { ok: true, messages: [], nextCursor: null });
        return send(res, 404, { code: 'not_found' });
    });
}

run([
    ['the list has places with and without each ability, so every check below means something', async () => {
        for (const a of ['log', 'chat_read', 'link']) {
            assert.ok(without(a).length > 0, `a place without ${a}`);
            assert.ok(platforms.all().some((p) => p.can[a]), `a place with ${a}`);
        }
        assert.ok(without('log').some((p) => p.can.video), 'a place with video but no chat log');
    }],

    ['places that can be connected list, create and grant; a place without link is refused before any request', async () => {
        const srv = await platformStub();
        try {
            const conn = createConnectionsClient(createClient({ baseUrls: { network: srv.url }, token: 'tok', retries: 0 }));
            for (const p of platforms.all().filter((x) => x.can.link)) {
                assert.equal((await conn.list({ platform: p.id })).connections[0].platform, p.id);
                assert.equal((await conn.create({ platform: p.id, account_id: 'acct-1', secret: 'fixture' })).connection.platform, p.id);
                assert.equal((await conn.grants.create({ site: 'live', platform: p.id })).grant.capability, `connections.use:${p.id}`);
                assert.deepEqual(await conn.grants.revoke('live', p.id), { revoked: true, site: 'live', platform: p.id, capability: `connections.use:${p.id}` });
            }
            assert.equal((await conn.create({ platform: 'custom', account_id: 'studio', secret: 'fixture' })).connection.platform, 'custom', 'a server of your own stays');
            assert.equal((await conn.create({ platform: 'brandnew', account_id: 'acct-1', secret: 'fixture' })).connection.platform, 'brandnew', 'a place the list does not know is left to Network');
            const before = srv.requests.length;
            for (const p of without('link').filter((x) => x.kind !== 'own')) {
                assert.throws(() => conn.create({ platform: p.id, account_id: 'acct-1', secret: 'fixture' }), (e) => e.code === 'connections.not_linkable' && e.message.includes(p.name), p.id);
                assert.throws(() => conn.grants.create({ site: 'live', platform: p.id }), (e) => e.code === 'connections.not_linkable', p.id);
                assert.equal((await conn.list({ platform: p.id })).connections[0].platform, p.id, 'reading what is there stays');
            }
            assert.ok(srv.requests.slice(before).every((r) => r.method === 'GET'), 'a refused link sends nothing');
        } finally { await srv.close(); }
    }],

    ['the relay archive takes places whose chat is kept, and refuses the others by every spelling', async () => {
        const srv = await platformStub();
        try {
            const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 'tok', retries: 0 }));
            for (const p of platforms.all().filter((x) => x.can.log)) {
                for (const s of [p.id, ...p.aka]) {
                    await chat.archive.messages({ scope: 'relay', platform: s, relayChannel: 'somechannel' });
                    assert.ok(srv.requests.at(-1).url.includes(`platform=${encodeURIComponent(s).replace(/%20/g, '+')}`), `${s} goes as it was given`);
                    await chat.mcpCall('chat_archive_search', { q: 'hello', scope: 'relay', platform: s, relayChannel: 'somechannel' });
                }
            }
            await chat.archive.messages({ scope: 'relay', platform: 'brandnew', relayChannel: '1234' });
            assert.ok(srv.requests.at(-1).url.includes('platform=brandnew'), 'a place the list does not know is left to Chat');
            const before = srv.requests.length;
            for (const p of without('log')) {
                for (const s of spellings(p)) {
                    const refused = (e) => e.code === 'chat.archive_query_invalid' && e.message.includes(platforms.get(s).name);   // a shared spelling is its first place
                    await assert.rejects(() => chat.archive.messages({ scope: 'relay', platform: s, relayChannel: '1234' }), refused, s);
                    await assert.rejects(() => chat.archive.search({ q: 'hello', platform: s }), refused, s);
                    await assert.rejects(() => chat.archive.person('alice', { platform: s }), refused, s);
                    await assert.rejects(() => chat.mcpCall('chat_archive_search', { q: 'hello', scope: 'relay', platform: s, relayChannel: '1234' }), refused, s);
                }
            }
            assert.equal(srv.requests.length, before, 'a refused place sends nothing');
        } finally { await srv.close(); }
    }],

    ['the MCP tool names the places from the list', async () => {
        const tool = MCP_TOOLS.find((t) => t.name === 'chat_archive_search');
        const kept = platforms.all().filter((p) => p.can.log);
        assert.ok(tool.description.includes(`what people said in public on ${platforms.names('log')};`));
        const says = tool.inputSchema.properties.platform.description;
        assert.ok(says.startsWith('Relay platform: twitch, youtube (yt), kick') && says.endsWith('.'), says);   // the list grows at its end
        for (const p of kept) assert.ok(says.includes(p.id), p.id);
        for (const p of without('log')) assert.ok(!new RegExp(`\\b${p.id}\\b`).test(says) && !tool.description.includes(p.name), `${p.id} is not offered`);
    }],

    ['a relay route is only opened for a place whose chat OpenVibe reads', async () => {
        const asked = [];
        const client = { json: async (o) => { asked.push(o.path); throw Object.assign(new Error('stop here'), { code: 'test.stop', status: 404 }); } };
        const routes = createRoutes({ client });
        for (const p of without('chat_read')) {
            await assert.rejects(() => routes.open(`relay.${p.id}`, { host: 'chat.example.com', port: 443 }), (e) => e.code === 'routes.not_allowed' && e.message.includes(p.name), p.id);
        }
        assert.deepEqual(asked, [], 'Network is not asked for a place without chat');
        for (const p of platforms.all().filter((x) => x.can.chat_read)) {
            await assert.rejects(() => routes.open(`relay.${p.id}`, { host: 'chat.example.com', port: 443 }), (e) => e.code === 'test.stop');
        }
        await assert.rejects(() => routes.open('relay.brandnew', { host: 'chat.example.com', port: 443 }), (e) => e.code === 'test.stop');
        assert.equal(asked.length, platforms.all().filter((x) => x.can.chat_read).length + 1, 'places with chat, and unknown ones, go to Network');
    }],
]);
