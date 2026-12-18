'use strict';
/** Notifications: a subject resolves to Network's user id, then one push; unknown subjects are not errors. */
const assert = require('node:assert/strict');
const { stubServer, send, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createNotificationsClient, MCP_TOOLS } = require('../src/notifications');

const ANA = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const GONE = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';

run([
    ['push resolves the subject, then posts network.notification-push-request@1 with the Network user id', async () => {
        const srv = await stubServer((req, res, body) => {
            if (req.url.startsWith('/internal/identity/resolve')) {
                const subject = new URL(req.url, 'http://x').searchParams.get('subject_id');
                if (subject === ANA) return send(res, 200, { subject: { type: 'user', id: ANA }, network_user_id: 5, username: 'ana' });
                return send(res, 404, { type: 'about:blank', title: 'Not found', status: 404, code: 'identity.subject_not_found' });
            }
            if (req.url === '/internal/notifications/push') {
                const b = JSON.parse(body.toString());
                return send(res, 200, { ok: true, skipped: b.category === 'social' });
            }
            return send(res, 404, {});
        });
        const notifications = createNotificationsClient(createClient({ baseUrls: { network: srv.url }, token: 'svc' }));
        const out = await notifications.push({ subjectId: ANA, type: 'WATCH_TRIGGERED', title: 'Price dropped', message: '19.99', url: 'https://openvibe.watch/watches/wch_1', category: 'service', priority: 'high' });
        assert.deepEqual(out, { sent: true, skipped: false });
        const pushed = srv.requests.find((r) => r.url === '/internal/notifications/push');
        assert.equal(pushed.method, 'POST');
        assert.equal(pushed.headers.authorization, 'Bearer svc');
        assert.deepEqual(JSON.parse(pushed.body.toString()), { type: 'WATCH_TRIGGERED', title: 'Price dropped', message: '19.99', url: 'https://openvibe.watch/watches/wch_1', category: 'service', priority: 'high', user_id: 5 });
        assert.deepEqual(await notifications.push({ subjectId: ANA, title: 'x', category: 'social' }), { sent: true, skipped: true }, 'a category the person switched off is delivered-and-skipped');
        assert.deepEqual(await notifications.push({ subjectId: GONE, title: 'x' }), { sent: false, reason: 'unknown_subject' });
        const before = srv.requests.length;
        assert.deepEqual(await notifications.push({ userId: 7, title: 'direct' }), { sent: true, skipped: false });
        assert.equal(srv.requests.length, before + 1, 'a user id skips the resolve');
        await assert.rejects(notifications.push({ title: 'nobody' }), TypeError);
        await srv.close();
    }],

    ['upsert posts the key with the resolved user id and maps created/muted; resolve maps 404; mute posts as the person', async () => {
        const srv = await stubServer((req, res, body) => {
            if (req.url.startsWith('/internal/identity/resolve')) {
                const subject = new URL(req.url, 'http://x').searchParams.get('subject_id');
                if (subject === ANA) return send(res, 200, { subject: { type: 'user', id: ANA }, network_user_id: 5, username: 'ana' });
                return send(res, 404, { type: 'about:blank', title: 'Not found', status: 404, code: 'identity.subject_not_found' });
            }
            if (req.url === '/internal/notifications/upsert') {
                const b = JSON.parse(body.toString());
                if (b.key === 'muted:key') return send(res, 200, { ok: true, skipped: 'muted', key: b.key });
                return send(res, b.key === 'fresh:key' ? 201 : 200, { ok: true, created: b.key === 'fresh:key', notification: { id: 'n1', notif_key: b.key, count: b.key === 'fresh:key' ? 1 : 8, state: b.state || 'active' } });
            }
            if (req.url === '/internal/notifications/resolve') {
                const b = JSON.parse(body.toString());
                if (b.key === 'gone:key') return send(res, 404, { ok: false, error: 'not_found' });
                return send(res, 200, { ok: true, notification: { id: 'n1', state: 'resolved' } });
            }
            if (req.url === '/api/notifications/mute' || req.url === '/api/notifications/unmute') return send(res, 200, { ok: true, mute: JSON.parse(body.toString()) });
            return send(res, 404, {});
        });
        const notifications = createNotificationsClient(createClient({ baseUrls: { network: srv.url }, token: 'svc' }));
        const created = await notifications.upsert({ subjectId: ANA, key: 'fresh:key', type: 'STREAM_NO_SOUND', title: 'No sound', actions: [{ label: 'Fix it', url: 'https://openvibe.live/settings' }] });
        assert.deepEqual(created, { sent: true, created: true, notification: { id: 'n1', notif_key: 'fresh:key', count: 1, state: 'active' } });
        const bumped = srv.requests.find((r) => r.url === '/internal/notifications/upsert');
        assert.deepEqual(JSON.parse(bumped.body.toString()), { type: 'STREAM_NO_SOUND', title: 'No sound', actions: [{ label: 'Fix it', url: 'https://openvibe.live/settings' }], key: 'fresh:key', user_id: 5 });
        assert.deepEqual(await notifications.upsert({ userId: 5, key: 'muted:key', title: 'x' }), { sent: false, reason: 'muted', key: 'muted:key' }, 'a key the person muted skips');
        assert.deepEqual(await notifications.upsert({ subjectId: GONE, key: 'fresh:key', title: 'x' }), { sent: false, reason: 'unknown_subject' });
        await assert.rejects(notifications.upsert({ subjectId: ANA, title: 'no key' }), TypeError);
        assert.deepEqual(await notifications.resolve({ subjectId: ANA, key: 'fresh:key' }), { resolved: true, notification: { id: 'n1', state: 'resolved' } });
        assert.deepEqual(await notifications.resolve({ userId: 5, key: 'gone:key' }), { resolved: false, reason: 'not_found' });
        assert.deepEqual(await notifications.resolve({ subjectId: GONE, key: 'fresh:key' }), { resolved: false, reason: 'unknown_subject' });
        // Exactly one recipient selector (05:46): both are refused before any request
        // leaves -- never "userId wins" behind the caller's back.
        const beforeBoth = srv.requests.length;
        await assert.rejects(notifications.upsert({ subjectId: ANA, userId: 5, key: 'fresh:key' }), TypeError);
        await assert.rejects(notifications.resolve({ subjectId: ANA, userId: 5, key: 'fresh:key' }), TypeError);
        await assert.rejects(notifications.push({ subjectId: ANA, userId: 5 }), TypeError);
        assert.equal(srv.requests.length, beforeBoth, 'an ambiguous recipient makes no resolve and no post');
        for (const toolName of ['notifications_upsert', 'notifications_resolve']) {
            const schema = MCP_TOOLS.find((tool) => tool.name === toolName).inputSchema;
            assert.deepEqual(schema.oneOf, [{ required: ['subject_id'] }, { required: ['user_id'] }], `${toolName} requires exactly one recipient selector`);
            assert.ok(!schema.anyOf, `${toolName} no longer accepts both selectors`);
        }
        const asPerson = createNotificationsClient(createClient({ baseUrls: { network: srv.url }, token: 'usr-token' }));
        await assert.rejects(asPerson.mute({ key: 'fresh:key' }), TypeError, 'a keyed mute without its service is refused');
        assert.deepEqual(await asPerson.mute({ key: 'fresh:key', service: 'live' }), { ok: true, mute: { key: 'fresh:key', service: 'live' } });
        const muteReq = srv.requests.find((r) => r.url === '/api/notifications/mute');
        assert.equal(muteReq.headers.authorization, 'Bearer usr-token', 'the mute rides the person token the client carries');
        await asPerson.unmute({ type: 'STREAM_NO_SOUND' });
        assert.ok(srv.requests.some((r) => r.url === '/api/notifications/unmute' && JSON.parse(r.body.toString()).type === 'STREAM_NO_SOUND'));
        await assert.rejects(asPerson.mute({}), TypeError);
        assert.deepEqual(MCP_TOOLS.map((t) => t.name), ['notifications_upsert', 'notifications_resolve', 'notifications_mute']);
        assert.equal(notifications.mcpTools, MCP_TOOLS);

        // Callable MCP dispatch (M28 review): listed through the SDK's own MCP shapes, then called
        // for real against the stubbed Network — typed mute/unmute, user token enforced client-side.
        const mcp = require('../src/mcp');
        const listed = mcp.listResult('tools', notifications.mcpTools);
        assert.deepEqual(listed.tools.map((tool) => tool.name), ['notifications_upsert', 'notifications_resolve', 'notifications_mute']);
        const muteTool = listed.tools.find((tool) => tool.name === 'notifications_mute');
        assert.deepEqual(muteTool.inputSchema.required, ['operation'], 'no bearer is ever a tool argument');
        assert.ok(!('user_token' in muteTool.inputSchema.properties), 'the mute schema carries no token property');
        assert.deepEqual(muteTool.inputSchema.properties.operation.enum, ['mute', 'unmute']);
        const viaMcp = await notifications.mcpCall('notifications_mute', { operation: 'mute', key: 'fresh:key', service: 'live' }, { userToken: 'usr-token' });
        assert.deepEqual(viaMcp, { ok: true, mute: { key: 'fresh:key', service: 'live' } });
        await notifications.mcpCall('notifications_mute', { operation: 'unmute', type: 'STREAM_NO_SOUND' }, { userToken: 'usr-token' });
        assert.ok(srv.requests.some((r) => r.url === '/api/notifications/unmute'));
        await notifications.mcpCall('notifications_resolve', { subject_id: ANA, key: 'fresh:key' });
        await assert.rejects(notifications.mcpCall('notifications_mute', { operation: 'mute', key: 'fresh:key', service: 'live' }), (err) => err.code === 'notifications.user_token_required', 'no context token, no mute');
        await assert.rejects(notifications.mcpCall('notifications_mute', { operation: 'mute', key: 'fresh:key', service: 'live', user_token: 'usr-token' }), (err) => err.code === 'notifications.user_token_required', 'a token inside the arguments never satisfies the context');
        await assert.rejects(notifications.mcpCall('notifications_mute', { operation: 'maybe', key: 'fresh:key', service: 'live' }, { userToken: 'usr-token' }), (err) => err.code === 'notifications.tool_args');
        await assert.rejects(notifications.mcpCall('notifications_upsert', { key: 'fresh:key' }), TypeError, 'an upsert with no recipient selector is refused at runtime too (02:28)');
        await assert.rejects(notifications.mcpCall('notifications_resolve', { key: 'fresh:key' }), TypeError, 'a resolve with no recipient selector is refused at runtime too');
        for (const tool of notifications.mcpTools) assert.strictEqual(tool.inputSchema.additionalProperties, false, `${tool.name} admits no undeclared field (no bearer smuggling)`);
        for (const name of ['notifications_upsert', 'notifications_resolve']) {
            const schema = notifications.mcpTools.find((tool) => tool.name === name).inputSchema;
            assert.deepEqual(schema.oneOf, [{ required: ['subject_id'] }, { required: ['user_id'] }], `${name} requires exactly one recipient selector (05:46)`);
        }
        const svcJwt = ['h', Buffer.from(JSON.stringify({ sub: 'svc:live', actor_type: 'service' })).toString('base64url'), 's'].join('.');
        const beforeSvc = srv.requests.length;
        await assert.rejects(notifications.mcpCall('notifications_mute', { operation: 'mute', key: 'fresh:key', service: 'live' }, { userToken: svcJwt }), (err) => err.code === 'notifications.user_token_required', 'a service-shaped context token is refused before any call');
        assert.equal(srv.requests.length, beforeSvc, 'the refused mute never reached Network');
        await assert.rejects(asPerson.mute({ key: 'fresh:key', service: 'live', userToken: svcJwt }), (err) => err.code === 'notifications.user_token_required');
        await assert.rejects(notifications.mcpCall('notifications_nope', {}), (err) => err.code === 'notifications.tool_unknown');
        await srv.close();
    }],

    ['a push Network refuses throws (the caller retries); a deleted account is unknown, not an error', async () => {
        const srv = await stubServer((req, res) => {
            if (req.url.startsWith('/internal/identity/resolve')) return send(res, 200, { subject: { type: 'user', id: ANA }, network_user_id: 5, deleted: req.url.includes('PR') });
            return send(res, 503, { type: 'about:blank', title: 'Unavailable', status: 503, code: 'notifications.unavailable' });
        });
        const notifications = createNotificationsClient(createClient({ baseUrls: { network: srv.url }, token: 'svc' }));
        await assert.rejects(notifications.push({ subjectId: ANA, title: 'x' }), (err) => err.status === 503);
        assert.equal(srv.requests.filter((r) => r.url === '/internal/notifications/push').length, 1, 'attempted once: no automatic retry that could notify twice');
        await srv.close();
    }],
]);
