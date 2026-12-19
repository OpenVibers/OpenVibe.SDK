'use strict';
/**
 * Chat: paths, bodies and methods for global, rooms and DMs; writes never retried; a missing room is null. Inboxes,
 * feeds and Vibe go to their paths; the inbox visitor and the feed publisher send no account token and no cookies, the
 * visitor keeps its token, the publisher sends the feed's key and retries only batches whose events all have an id.
 */
const assert = require('node:assert/strict');
const { stubServer, send, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createChatClient, createInboxVisitor, createFeedPublisher, history, readEmbeds, MCP_TOOLS } = require('../src/chat');

async function chatStub() {
    let busy = 0;
    return stubServer((req, res) => {
        if (req.url.startsWith('/api/chat/rooms/private-one')) return send(res, 404, { error: 'Room not found' });
        if (req.url === '/api/v1/rooms/missing/insight') return send(res, 404, { error: 'Room insight not found' });
        if (req.url === '/api/v1/archive/messages/c404') return send(res, 404, { ok: false, error: 'Message not found in the public archive' });
        if (req.url === '/api/chat/send' && busy++ === 0) return send(res, 503, { error: 'busy' });
        return send(res, 200, { ok: true, url: req.url });
    });
}

run([
    ['person memory reader and privacy controls use the person API', async () => {
        const srv = await chatStub();
        const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 'person-token' }));
        await chat.people.memory('alice', { channel: 'streamer', level: 'week' });
        await chat.people.forget('alice');
        await chat.people.preferences('alice', false);
        assert.deepEqual(srv.requests.map(r => [r.method, r.url]), [
            ['GET', '/api/v1/people/alice/memory?channel=streamer&level=week'],
            ['DELETE', '/api/v1/people/alice/memory'],
            ['PUT', '/api/v1/people/alice/memory/preferences'],
        ]);
        assert.deepEqual(JSON.parse(String(srv.requests[2].body)), { opted_out: false });
        await srv.close();
    }],
    ['embeds reads chat.embed@1 and returns the typed shape, dropping what is not one', async () => {
        const chat = createChatClient(createClient({ baseUrls: { chat: 'http://127.0.0.1:9' }, token: 'person-token' }));
        const link = { kind: 'link', url: 'https://example.com/a', site_name: 'Example', title: 'A story', description: 'What happened', image: null, width: 640, height: 360 };
        const live = { kind: 'live', url: 'https://openvibe.live/@streamer', site_name: 'OpenVibe.Live', title: 'The Streamer', description: '', image: 'https://openvibe.media/avatars/s.jpg', width: 0, height: 0, by: 'streamer', live: true };
        assert.deepEqual(chat.embeds({ embeds: [link, live] }), [link, live]);
        assert.deepEqual(chat.embeds({ embeds: [link, { ...link, kind: 'article' }, { ...link, title: '' }, null, 'x'] }), [link], 'only real embeds come back');
        assert.deepEqual(Object.keys(chat.embeds({ embeds: [{ ...link, extra: 'dropped' }] })[0]).sort(), Object.keys(link).sort());
        assert.deepEqual(chat.embeds({}), []);
        assert.deepEqual(chat.embeds(null), []);
        assert.deepEqual(readEmbeds({ embeds: [live] }), [live], 'the reader is exported too');
    }],
    ['the ESM chat entry exports the shared history helper and MCP tool list', async () => {
        const esm = await import('../esm/chat.mjs');
        assert.equal(typeof esm.history.pages, 'function');
        assert.equal(typeof esm.history.attach, 'function');
        assert.deepEqual(esm.MCP_TOOLS.map((t) => t.name), ['chat_archive_search']);
    }],
    ['history pages iterate backward from newest-first reads and the controller preserves its anchor', async () => {
        const requests = [];
        const iterator = history.pages(async (query) => {
            requests.push(query);
            return query.before == null
                ? { messages: [{ id: 4 }, { id: 3 }], more: true }
                : { messages: [{ id: 2 }, { id: 1 }], more: false };
        }, { limit: 2 });
        const pages = [];
        for await (const page of iterator) pages.push(page.messages.map((m) => m.id));
        assert.deepEqual(pages, [[4, 3], [2, 1]]);
        assert.deepEqual(requests, [{ limit: 2 }, { limit: 2, before: 3 }]);

        const feed = { children: [], scrollTop: 0, scrollHeight: 0, handlers: {}, get firstChild() { return this.children[0]; }, addEventListener(name, fn) { this.handlers[name] = fn; }, removeEventListener(name) { delete this.handlers[name]; }, querySelector(selector) { const match = /^\[data-id="(\d+)"\]$/.exec(selector); return match ? this.children.find((x) => x.dataset && x.dataset.id === match[1]) : selector === '[data-id]' ? this.children.find((x) => x.dataset && x.dataset.id) : null; }, insertBefore(item, anchor) { this.children.splice(this.children.indexOf(anchor), 0, item); this.scrollHeight = this.children.length * 20; } };
        const message = (id) => { const item = { dataset: { id: String(id) }, getBoundingClientRect: () => ({ top: feed.children.indexOf(item) * 20 }) }; return item; };
        const status = { hidden: true, textContent: '', nextSibling: null };
        const anchor = message(3), newest = message(4); feed.children = [status, anchor, newest]; feed.scrollHeight = 60;
        const ctl = history.attach({ feed, status, fetchPage: async () => ({ messages: [{ id: 2 }, { id: 1 }], more: false }), render: (m) => message(m.id), hasMore: true });
        feed.scrollTop = 100; const viewportTop = anchor.getBoundingClientRect().top - feed.scrollTop; await ctl.load();
        assert.deepEqual(feed.children.filter((x) => x.dataset).map((x) => Number(x.dataset.id)), [1, 2, 3, 4]);
        assert.equal(anchor.getBoundingClientRect().top - feed.scrollTop, viewportTop, 'the prior top item stays at the same viewport position');
        assert.equal(ctl.more, false);
        assert.equal(status.textContent, 'The start of the chat');
        ctl.dispose();
    }],
    ['Vibe comparison sends models and records a pick and preference', async () => {
        const srv = await chatStub();
        const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 'person-token' }));
        await chat.ask({ message: 'Explain this', models: ['maker/one', 'maker/two'] });
        await chat.pick(42, 'maker/two');
        await chat.prefer(42, 'maker/two');
        assert.deepEqual(srv.requests.map((r) => [r.method, r.url, JSON.parse(String(r.body))]), [
            ['POST', '/api/vibe/ask', { message: 'Explain this', models: ['maker/one', 'maker/two'] }],
            ['POST', '/api/vibe/pick', { message_id: 42, model: 'maker/two' }],
            ['POST', '/api/vibe/prefer', { message_id: 42, model: 'maker/two' }],
        ]);
        await srv.close();
    }],
    ['global, rooms and DMs go to the right paths with the right bodies', async () => {
        const srv = await chatStub();
        const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 'user-jwt', retries: 2 }));
        await chat.rooms.create({ name: 'Builders' });
        await chat.rooms.send('builders', 'first!');
        await chat.rooms.read('builders', 12);
        await chat.rooms.setMember('builders', 'bob', 'mod');
        await chat.dms.create([42], { name: 'pair' });
        await chat.dms.send(7, 'hi');
        await chat.dms.messages(7, { limit: 20 });
        await chat.dms.viewPreference(7);
        await chat.dms.setViewPreference(7, 'bubbles');
        await chat.global.history({ after_id: 5 });
        await chat.rooms.insight('global');
        await chat.rooms.memory('builders');
        await chat.rooms.addMemory('builders', { text: 'The stream is on Fridays', kind: 'fact' });
        await chat.rooms.correctMemory('builders', 5, { text: 'The stream is on Friday nights' });
        await chat.rooms.removeMemory('builders', 5);
        await chat.rooms.forgetMyMemory('builders');
        const got = srv.requests.map((r) => [r.method, r.url, r.body && String(r.body).length ? JSON.parse(String(r.body)) : null]);
        assert.deepEqual(got, [
            ['POST', '/api/chat/rooms', { name: 'Builders' }],
            ['POST', '/api/chat/rooms/builders/messages', { message: 'first!' }],
            ['POST', '/api/chat/rooms/builders/read', { last_id: 12 }],
            ['POST', '/api/chat/rooms/builders/members', { username: 'bob', role: 'mod' }],
            ['POST', '/api/dm/conversations', { user_ids: [42], name: 'pair' }],
            ['POST', '/api/dm/conversations/7/messages', { message: 'hi' }],
            ['GET', '/api/dm/conversations/7/messages?limit=20', null],
            ['GET', '/api/dm/conversations/7/view', null],
            ['PUT', '/api/dm/conversations/7/view', { view: 'bubbles' }],
            ['GET', '/api/chat/global/history?after_id=5', null],
            ['GET', '/api/v1/rooms/global/insight', null],
            ['GET', '/api/v1/rooms/builders/memory', null],
            ['POST', '/api/v1/rooms/builders/memory', { text: 'The stream is on Fridays', kind: 'fact' }],
            ['PATCH', '/api/v1/rooms/builders/memory/5', { text: 'The stream is on Friday nights' }],
            ['DELETE', '/api/v1/rooms/builders/memory/5', null],
            ['DELETE', '/api/v1/rooms/builders/memory?mine=1', null],
        ]);
        assert.equal(srv.requests[0].headers.authorization, 'Bearer user-jwt');
        await srv.close();
    }],
    ['public archive reads: messages, search, one message (null when absent), a person, and the MCP search tool', async () => {
        const srv = await chatStub();
        const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 'person-token', headers: { Authorization: 'Bearer inherited-login', Cookie: 'sid=inherited' } }));
        await chat.archive.messages({ scope: 'global', order: 'desc', limit: 5 });
        await chat.archive.messages({ roomSlug: 'builders', after: '2026-12-01' });
        await chat.archive.search({ q: '2GPSupreme', person: 'alice', platform: 'twitch' });
        await chat.archive.search('hello');
        await chat.archive.message('c12', { context: 5 });
        await chat.archive.message('r7', 2);
        assert.equal(await chat.archive.message('c404'), null, 'an absent or removed message is null');
        await chat.archive.person('alice', { platform: 'twitch', limit: 20 });
        await chat.archive.person('Alice Smith');
        await chat.archive.messages({ scope: 'channel', channel: 'alice' });
        await chat.archive.messages({ scope: 'room', serverSlug: 'open-lab', channelSlug: 'general' });
        assert.deepEqual(srv.requests.map((r) => [r.method, r.url]), [
            ['GET', '/api/v1/archive/messages?scope=global&order=desc&limit=5'],
            ['GET', '/api/v1/archive/messages?roomSlug=builders&after=2026-12-01'],
            ['GET', '/api/v1/archive/search?q=2GPSupreme&person=alice&platform=twitch'],
            ['GET', '/api/v1/archive/search?q=hello'],
            ['GET', '/api/v1/archive/messages/c12?context=5'],
            ['GET', '/api/v1/archive/messages/r7?context=2'],
            ['GET', '/api/v1/archive/messages/c404'],
            ['GET', '/api/v1/archive/people/alice?platform=twitch&limit=20'],
            ['GET', '/api/v1/archive/people/Alice%20Smith'],
            ['GET', '/api/v1/archive/messages?scope=channel&channel=alice'],
            ['GET', '/api/v1/archive/messages?scope=room&serverSlug=open-lab&channelSlug=general'],
        ]);
        assert.ok(srv.requests.every((r) => r.headers.authorization === undefined && r.headers.cookie === undefined), 'public archive reads strip inherited Authorization and Cookie headers');
        await assert.rejects(() => chat.archive.search({}), (err) => err.code === 'chat.archive_query_required');
        await assert.rejects(() => chat.archive.message('bad'), (err) => err.code === 'chat.archive_ref_invalid');
        await assert.rejects(() => chat.archive.message('c12', { context: -1 }), (err) => err.code === 'chat.archive_context_invalid');
        await assert.rejects(() => chat.archive.person('  '), (err) => err.code === 'chat.archive_name_required');
        await assert.rejects(() => chat.archive.search({ q: 'hello', channelSlug: 'general' }), (err) => err.code === 'chat.archive_query_invalid' && /serverSlug/.test(err.message), 'a server channel slug without serverSlug is refused');
        await assert.rejects(() => chat.archive.messages({ scope: 'global', roomSlug: 'builders' }), (err) => err.code === 'chat.archive_query_invalid');
        await assert.rejects(() => chat.archive.messages({ roomSlug: 'builders', serverSlug: 'open-lab' }), (err) => err.code === 'chat.archive_query_invalid');
        await assert.rejects(() => chat.archive.messages({ scope: 'everywhere' }), (err) => err.code === 'chat.archive_query_invalid');
        assert.deepEqual(MCP_TOOLS.map((t) => t.name), ['chat_archive_search']);
        assert.equal(chat.mcpTools, MCP_TOOLS);
        assert.deepEqual(MCP_TOOLS[0].inputSchema.required, ['q']);
        assert.strictEqual(MCP_TOOLS[0].inputSchema.additionalProperties, false);
        assert.deepEqual(MCP_TOOLS[0].inputSchema.dependentRequired, { channelSlug: ['serverSlug'] });
        await chat.mcpCall('chat_archive_search', { q: 'hello', scope: 'global', ignored: 'x' });
        assert.equal(srv.requests[srv.requests.length - 1].url, '/api/v1/archive/search?q=hello&scope=global');
        assert.equal(srv.requests[srv.requests.length - 1].headers.authorization, undefined, 'the MCP search is anonymous by default');
        assert.equal(srv.requests[srv.requests.length - 1].headers.cookie, undefined, 'the MCP search strips inherited cookies');
        await chat.mcpCall('chat_archive_search', { q: 'hello', scope: 'channel', channel: 'alice' });
        assert.equal(srv.requests[srv.requests.length - 1].url, '/api/v1/archive/search?q=hello&scope=channel&channel=alice');
        await assert.rejects(() => chat.mcpCall('chat_archive_search', { q: 'hello', channelSlug: 'general' }), (err) => err.code === 'chat.archive_query_invalid');
        await assert.rejects(() => chat.mcpCall('nope', {}), (err) => err.code === 'chat.tool_unknown');
        await assert.rejects(() => chat.mcpCall('chat_archive_search', {}), (err) => err.code === 'chat.archive_query_required');
        await chat.archive.messages({ scope: 'global' }, { token: 'delegated-chat-token' });
        assert.equal(srv.requests[srv.requests.length - 1].headers.authorization, 'Bearer delegated-chat-token', 'an explicit token is delegated even over an inherited Authorization header');
        assert.equal(srv.requests[srv.requests.length - 1].headers.cookie, undefined);
        await chat.archive.search({ q: 'hello' }, { chatToken: 'delegated-chat-token-2' });
        assert.equal(srv.requests[srv.requests.length - 1].headers.authorization, 'Bearer delegated-chat-token-2');
        await chat.mcpCall('chat_archive_search', { q: 'hello' }, { token: 'delegated-chat-token-3' });
        assert.equal(srv.requests[srv.requests.length - 1].headers.authorization, 'Bearer delegated-chat-token-3', 'explicit MCP delegation sends that token');
        assert.equal(srv.requests[srv.requests.length - 1].headers.cookie, undefined);
        await srv.close();
    }],
    ['archive reads keep Live channel separate from server channelSlug against the actual route validation', async () => {
        // Mirrors OpenVibe.Chat #932's server/archive/api.js query parser (channel aliased into
        // channelSlug and refused without serverSlug) plus its 200 envelope.
        const route = await stubServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            const q = u.searchParams;
            const text = (k) => (q.get(k) == null || q.get(k) === '' ? undefined : q.get(k));
            const scope = q.get('scope') == null ? undefined : String(q.get('scope'));
            const order = q.get('order') == null ? undefined : String(q.get('order'));
            if (scope !== undefined && !['global', 'room', 'channel'].includes(scope)) return send(res, 400, { ok: false, error: 'scope must be global, room or channel' });
            if (order !== undefined && !['asc', 'desc'].includes(order)) return send(res, 400, { ok: false, error: 'order must be asc or desc' });
            const channelSlug = text('channelSlug') || text('channel');
            if (scope === 'global' && (text('roomSlug') || text('serverSlug') || channelSlug)) return send(res, 400, { ok: false, error: 'room filters need scope=room or no scope, not scope=global' });
            if (text('roomSlug') && text('serverSlug')) return send(res, 400, { ok: false, error: 'roomSlug names a standalone room; pair serverSlug with channelSlug instead' });
            if (channelSlug && !text('serverSlug')) return send(res, 400, { ok: false, error: 'channelSlug needs serverSlug' });
            return send(res, 200, { ok: true, messages: [], nextCursor: null });
        });
        const chat = createChatClient(createClient({ baseUrls: { chat: route.url } }));
        const byChannel = await chat.archive.messages({ scope: 'channel', channel: 'alice' });
        assert.deepStrictEqual(byChannel, { ok: true, messages: [], nextCursor: null }, 'messages GET for a Live channel succeeds against the actual route');
        const searchByChannel = await chat.archive.search({ q: 'hello', scope: 'channel', channel: 'alice' });
        assert.deepStrictEqual(searchByChannel, { ok: true, messages: [], nextCursor: null }, 'search GET for a Live channel succeeds against the actual route');
        const serverChannel = await chat.archive.messages({ scope: 'room', serverSlug: 'open-lab', channelSlug: 'general' });
        assert.equal(serverChannel.ok, true, 'server channel keeps serverSlug + channelSlug together');
        const urls = route.requests.map((r) => r.url);
        assert.ok(urls.includes('/api/v1/archive/messages?scope=channel&channel=alice'), 'Live channel is requested first without channelSlug');
        assert.ok(urls.includes('/api/v1/archive/messages?scope=channel'), 'the legacy alias refusal repeats the empty channel scope');
        assert.ok(urls.includes('/api/v1/archive/search?q=hello&scope=channel&channel=alice'));
        assert.ok(urls.includes('/api/v1/archive/search?q=hello&scope=channel'));
        assert.ok(urls.includes('/api/v1/archive/messages?scope=room&serverSlug=open-lab&channelSlug=general'));
        assert.ok(!urls.some((u) => u.includes('channel=alice') && u.includes('serverSlug=')), 'a Live channel never invents serverSlug');
        await route.close();
    }],
    ['a failed send is not retried; a room you may not read is null', async () => {
        const srv = await chatStub();
        const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 't', retries: 2 }));
        await assert.rejects(chat.global.send('hello'), (e) => e.status === 503);
        assert.equal(srv.requests.filter((r) => r.url === '/api/chat/send').length, 1, 'one attempt only');
        assert.equal(await chat.rooms.get('private-one'), null);
        assert.equal(await chat.rooms.insight('missing'), null, 'a room without an insight is null');
        await srv.close();
    }],
    ['inboxes, feeds and Vibe go to their paths', async () => {
        const srv = await chatStub();
        const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 'user-jwt' }));
        await chat.inboxes.create({ name: 'Acme' });
        await chat.inboxes.conversations('inb_X', { status: 'waiting' });
        await chat.inboxes.reply('inb_X', 'cnv_Y', 'On its way');
        await chat.inboxes.setStatus('inb_X', 'cnv_Y', 'resolved');
        await chat.feeds.create({ title: 'Building', slot: 77 });
        await chat.feeds.rotateKey('fed_Z');
        await chat.feeds.view('fed_Z', { limit: 5 });
        await chat.feeds.onLive({ slot: [77, 78] });
        await chat.vibe.start('hello');
        await chat.vibe.conversations();
        await chat.inboxes.saveReply('inb_X', 'refund', 'Five days.');
        await chat.inboxes.addWebhook('inb_X', 'https://hooks.slack.com/services/x');
        await chat.inboxes.assign('inb_X', 'cnv_Y', 7);
        await chat.inboxes.addAction('inb_X', { name: 'look_up_order', description: 'Finds an order.', url: 'https://shop.example/vibe', params: 'order_id: the number' });
        await chat.inboxes.testAction('inb_X', 3, { order_id: '42' });
        const got = srv.requests.map((r) => [r.method, r.url, r.body && String(r.body).length ? JSON.parse(String(r.body)) : null]);
        assert.deepEqual(got, [
            ['POST', '/api/chat/inboxes', { name: 'Acme' }],
            ['GET', '/api/chat/inboxes/inb_X/conversations?status=waiting', null],
            ['POST', '/api/chat/inboxes/inb_X/conversations/cnv_Y/messages', { message: 'On its way' }],
            ['PATCH', '/api/chat/inboxes/inb_X/conversations/cnv_Y', { status: 'resolved' }],
            ['POST', '/api/chat/feeds', { title: 'Building', slot: 77 }],
            ['POST', '/api/chat/feeds/fed_Z/key', null],
            ['GET', '/api/chat/feeds/fed_Z?limit=5', null],
            ['GET', '/api/chat/feeds?slot=77%2C78', null],
            ['POST', '/api/chat/vibe', { message: 'hello' }],
            ['GET', '/api/vibe/conversations', null],
            ['POST', '/api/chat/inboxes/inb_X/replies', { shortcut: 'refund', body: 'Five days.' }],
            ['POST', '/api/chat/inboxes/inb_X/webhooks', { url: 'https://hooks.slack.com/services/x' }],
            ['PATCH', '/api/chat/inboxes/inb_X/conversations/cnv_Y', { assignee_id: 7 }],
            ['POST', '/api/chat/inboxes/inb_X/actions', { name: 'look_up_order', description: 'Finds an order.', url: 'https://shop.example/vibe', params: 'order_id: the number' }],
            ['POST', '/api/chat/inboxes/inb_X/actions/3/test', { arguments: { order_id: '42' } }],
        ]);
        assert.equal(srv.requests[6].headers.authorization, undefined, 'a feed is read without the person\'s token');
        await srv.close();
    }],
    ['activity: the person\'s feed, its unread count and marking read; replies and reactions', async () => {
        const srv = await chatStub();
        const chat = createChatClient(createClient({ baseUrls: { chat: srv.url }, token: 'person-token' }));
        await chat.activity.list({ limit: 2, before: 9, kind: 'mention' });
        await chat.activity.unread();
        await chat.activity.readOne(7);
        await chat.activity.read([1, 2]);
        await chat.activity.read();
        await chat.rooms.send('builders', 'first!', { reply_to_id: 5 });
        await chat.rooms.react('builders', 9, 'heart');
        await chat.dms.send(7, 'hi', { reply_to_id: 3 });
        const got = srv.requests.map((r) => [r.method, r.url, r.body && String(r.body).length ? JSON.parse(String(r.body)) : null]);
        assert.deepEqual(got, [
            ['GET', '/api/v1/activity?limit=2&before=9&kind=mention', null],
            ['GET', '/api/v1/activity/unread', null],
            ['POST', '/api/v1/activity/7/read', null],
            ['POST', '/api/v1/activity/read', { ids: [1, 2] }],
            ['POST', '/api/v1/activity/read', { all: true }],
            ['POST', '/api/chat/rooms/builders/messages', { message: 'first!', reply_to_id: 5 }],
            ['POST', '/api/chat/rooms/builders/messages/9/react', { reaction: 'heart' }],
            ['POST', '/api/dm/conversations/7/messages', { message: 'hi', reply_to_id: 3 }],
        ]);
        await srv.close();
    }],
    ['an inbox visitor needs no account and keeps its token; a feed publisher sends the key', async () => {
        const INBOX = `inb_${'A'.repeat(26)}`; const FEED = `fed_${'B'.repeat(26)}`; const KEY = `ovf_${'k'.repeat(32)}`;
        let fails = 1;
        const srv = await stubServer((req, res) => {
            if (req.url.endsWith('/visit')) return send(res, 200, { token: 'T'.repeat(32), conversation: null, messages: [] });
            if (req.url.endsWith('/events') && fails-- > 0) return send(res, 503, { error: 'busy' });
            return send(res, 200, { ok: true });
        });
        const client = createClient({ baseUrls: { chat: srv.url }, token: 'someone-else', retries: 2 });
        const v = createInboxVisitor(client, { inbox: INBOX });
        await v.visit();
        assert.equal(v.token, 'T'.repeat(32));
        await v.send('hi', { page_url: 'https://shop.example/' });
        await v.messages({ after: 3 });
        await v.rate(1, { comment: 'Quick!' });
        assert.deepEqual(JSON.parse(String(srv.requests[3].body)), { token: 'T'.repeat(32), rating: 1, comment: 'Quick!' });
        const sent = srv.requests.slice(0, 3);
        assert.ok(sent.every((r) => r.headers.authorization === undefined), 'no account token');
        assert.deepEqual(JSON.parse(String(sent[1].body)), { token: 'T'.repeat(32), message: 'hi', page_url: 'https://shop.example/' });
        assert.equal(sent[2].headers['x-visitor-token'], 'T'.repeat(32));
        const signed = createInboxVisitor(client, { inbox: INBOX, user: { id: 'cust-42', hash: 'a'.repeat(64) } });
        await signed.visit();
        assert.deepEqual(JSON.parse(String(srv.requests[srv.requests.length - 1].body)).user, { id: 'cust-42', hash: 'a'.repeat(64) }, 'a verified visitor sends who they are');
        const mine = createInboxVisitor(client, { inbox: INBOX, account: 'net-jwt' });
        await mine.visit();
        assert.equal(srv.requests[srv.requests.length - 1].headers.authorization, 'Bearer net-jwt', 'a signed-in visitor sends their own sign-in');
        await mine.sendPicture(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), { caption: 'The crack, here' });
        const pic = srv.requests[srv.requests.length - 1];
        assert.deepEqual([pic.url, pic.headers['content-type'], pic.headers['x-visitor-token'], decodeURIComponent(pic.headers['x-caption']), pic.headers.authorization, pic.body.length],
            [`/api/chat/widget/inbox/${INBOX}/picture`, 'image/png', 'T'.repeat(32), 'The crack, here', 'Bearer net-jwt', 4], 'a picture goes as itself, with the token in a header');
        const f = createFeedPublisher(client, { feed: FEED, key: KEY });
        await f.publish([{ eventId: 'e1', eventType: 'prompt', text: 'x' }]);
        const pubs = srv.requests.filter((r) => r.url.endsWith('/events'));
        assert.equal(pubs.length, 2, 'a batch whose events all have ids is retried');
        assert.equal(pubs[0].headers.authorization, `Bearer ${KEY}`);
        fails = 1;
        await assert.rejects(f.publish({ eventType: 'prompt', text: 'no id' }), (e) => e.status === 503);
        assert.equal(srv.requests.filter((r) => r.url.endsWith('/events')).length, 3, 'one without ids is not');
        assert.throws(() => createFeedPublisher(client, { feed: FEED, key: 'hbt_x' }), TypeError);
        assert.throws(() => createInboxVisitor(client, { inbox: 'nope' }), TypeError);
        await srv.close();
    }],
]);
