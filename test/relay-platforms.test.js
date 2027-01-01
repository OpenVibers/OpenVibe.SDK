'use strict';
/**
 * Relay platforms after the removal: Twitch, Kick and YouTube still work through connections, the
 * chat archive and its MCP tool; a platform value carried over from an older service is accepted
 * and left unnamed (never an error); and no source, type, doc, example, bundle or test file here
 * names the removed platform any more (CHANGELOG lines of the past stay out of the scan).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stubServer, send, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createConnectionsClient } = require('../src/connections');
const { createChatClient, MCP_TOOLS } = require('../src/chat');

const ROOT = path.join(__dirname, '..');
// Built in pieces so this file itself never carries the name it scans for.
const goneName = 'robot' + 'streamer';
const goneSpaced = 'robot' + ' streamer';
const goneId = 'r' + 's';
const SCAN_DIRS = ['src', 'types', 'test', 'browser', 'esm', 'docs', 'examples'];
const SCAN_FILES = ['README.md', 'index.js', 'browser.js', 'package.json', 'STATUS.json'];
const TEXT_RE = /\.(js|mjs|ts|md|json)$/;

function* walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* walk(full);
        else if (entry.isFile() && TEXT_RE.test(entry.name) && entry.name !== 'CHANGELOG.md') yield full;
    }
}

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
    ['twitch, kick and youtube connections still list, create and grant', async () => {
        const srv = await platformStub();
        try {
            const conn = createConnectionsClient(createClient({ baseUrls: { network: srv.url }, token: 'tok', retries: 0 }));
            for (const platform of ['twitch', 'kick', 'youtube']) {
                const listed = await conn.list({ platform });
                assert.equal(listed.connections[0].platform, platform);
                const created = await conn.create({ platform, account_id: 'acct-1', secret: 'fixture' });
                assert.equal(created.connection.platform, platform);
                const grant = await conn.grants.create({ site: 'live', platform });
                assert.equal(grant.grant.platform, platform);
                assert.equal(grant.grant.capability, `connections.use:${platform}`);
                assert.deepEqual(await conn.grants.revoke('live', platform), { revoked: true, site: 'live', platform, capability: `connections.use:${platform}` });
            }
        } finally { await srv.close(); }
    }],

    ['a platform value from an older service is accepted, never an error', async () => {
        const srv = await platformStub();
        try {
            const conn = createConnectionsClient(createClient({ baseUrls: { network: srv.url }, token: 'tok', retries: 0 }));
            const listed = await conn.list({ platform: goneName });
            assert.equal(listed.connections[0].platform, goneName, 'the older value passes through');
            const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 'tok', retries: 0 }));
            await chat.archive.messages({ scope: 'relay', platform: goneId, relayChannel: '1234' });
            assert.ok(srv.requests.at(-1).url.includes(`platform=${goneId}`), 'the older short id passes through');
            await chat.archive.messages({ scope: 'relay', platform: goneName, relayChannel: '1234' });
            assert.ok(srv.requests.at(-1).url.includes(`platform=${goneName}`));
        } finally { await srv.close(); }
    }],

    ['the archive and its MCP tool still carry twitch, kick and youtube (yt)', async () => {
        const srv = await platformStub();
        try {
            const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 'tok', retries: 0 }));
            for (const [platform, channel] of [['twitch', 'somechannel'], ['kick', 'somechannel'], ['youtube', 'somechannel'], ['yt', 'somechannel']]) {
                await chat.archive.messages({ scope: 'relay', platform, relayChannel: channel });
                assert.ok(srv.requests.at(-1).url.includes(`platform=${platform}`), platform);
                await chat.mcpCall('chat_archive_search', { q: 'hello', scope: 'relay', platform, relayChannel: channel });
                assert.ok(srv.requests.at(-1).url.includes(`platform=${platform}`), `mcp ${platform}`);
            }
            const tool = MCP_TOOLS.find((t) => t.name === 'chat_archive_search');
            assert.ok(tool.description.includes('Twitch, Kick and YouTube'), 'archive text names the platforms that stay');
            assert.equal(tool.inputSchema.properties.platform.description, 'Relay platform: twitch, kick, youtube (yt).');
            assert.ok(tool.inputSchema.properties.relayChannel.description.includes('a Twitch channel'));
        } finally { await srv.close(); }
    }],

    ['nothing in src, types, docs, examples, tests or the bundle names the removed platform', async () => {
        const files = [
            ...SCAN_FILES.map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f)),
            ...SCAN_DIRS.flatMap((d) => [...walk(path.join(ROOT, d))]),
        ];
        assert.ok(files.length > 20, 'the scan covers the repository');
        assert.ok(files.some((f) => f.endsWith(path.join('browser', 'openvibe-sdk.mjs'))), 'the bundle is scanned');
        const idPattern = new RegExp(`platform(?:\\\\s*[:=]\\\\s*|\\\\s+|[^a-z0-9_-])['"]?${goneId}(?:['"\\\\s&).]|$)`, 'i');
        const routePattern = new RegExp(`relay\\\\.${goneId}\\\\b`, 'i');
        const offenders = [];
        for (const file of files) {
            const text = fs.readFileSync(file, 'utf8');
            const lower = text.toLowerCase();
            if (lower.includes(goneName) || lower.includes(goneSpaced)) offenders.push(`${path.relative(ROOT, file)}: name`);
            else if (new RegExp(`relay\\\\.${goneName}`, 'i').test(text)) offenders.push(`${path.relative(ROOT, file)}: route`);
            else if (idPattern.test(text) || routePattern.test(text)) offenders.push(`${path.relative(ROOT, file)}: platform id`);
        }
        assert.deepEqual(offenders, [], 'no file names the removed platform');
    }],
]);
