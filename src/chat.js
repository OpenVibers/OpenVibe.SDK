'use strict';
/**
 * openvibe-sdk/chat: OpenVibe.Chat over REST (roadmap WS-F task 4): global chat, rooms and direct
 * messages, for bots and apps. Browser-safe. Live delivery is Chat's WebSocket (/ws/chat); this is the
 * REST side of the same data.
 *
 *   const chat = createChatClient(client);            // a signed-in person's token, or an API token
 *   await chat.global.send('hello');
 *   const room = await chat.rooms.create({ name: 'Builders' });
 *   await chat.rooms.send(room.room.slug, 'first!');
 *   const dm = await chat.dms.create([42]);
 *   await chat.dms.send(dm.conversation.id, 'hi');
 *
 * Every call acts as the token's person (Chat has no service acting-for-someone mode). Writes are never
 * retried (Chat does not deduplicate them); reads are. A missing or unreadable room or conversation is
 * null from get().
 *
 * Public archive (plan-public-chat-1218, pieces 3 and 4): `archive.messages`, `.search`, `.message`,
 * `.person` and the SSE `.stream` tail read OpenVibe.Chat's public archive anonymously by default (the shared client's login is never
 * attached, so it never spends that account's quota); pass `{ token }` (or `{ chatToken }`) to delegate an
 * explicit Chat token for a higher rate tier. The `chat_archive_search` MCP tool exposes the same whole-word
 * search to agents; each result carries its permalink ref (`/logs/m/<ref>`). Live channel archive
 * reads are not available yet; global and public room reads are unchanged.
 *
 * The rest of Chat as a platform (Chat's docs/platform.md): `vibe` (a person's chats with Vibe, OpenVibe's
 * assistant), `inboxes` (support inboxes: the team's side) and `feeds` (live activity such as vibe coding: the
 * owner's side). Two clients need no account at all and answer from any site, without cookies:
 *
 *   const visitor = createInboxVisitor(client, { inbox: 'inb_…', token: saved });   // build your own chat panel
 *   const { token } = await visitor.visit();                                        // keep it: it is the visitor
 *   await visitor.send('Where is my order?', { page_url: location.href });
 *
 *   const feed = createFeedPublisher(client, { feed: 'fed_…', key: feedKey });              // the feed's ovf_ key
 *   await feed.publish({ eventType: 'prompt', text: 'Add a dark mode' });           // or a list, or Live's envelopes
 */
const { OpenVibeError, isOpenVibeError } = require('./core/errors');
const { parseSSE } = require('./realtime');

const enc = encodeURIComponent;
const history = require('./chat-history');
const platforms = require('./platforms');

/** The kinds chat.embed@1 names; anything else is not a preview this SDK returns. */
const EMBED_KINDS = new Set(['link', 'video', 'image', 'live', 'picture', 'design', 'post', 'profile', 'game']);

/** One chat.embed@1 object as the typed shape, or null when it is not one. Data only: never markup. */
function embedOf(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (!EMBED_KINDS.has(value.kind)) return null;
    if (typeof value.url !== 'string' || !value.url) return null;
    if (typeof value.site_name !== 'string' || typeof value.title !== 'string' || !value.title || typeof value.description !== 'string') return null;
    if (!(value.image === null || typeof value.image === 'string')) return null;
    if (!Number.isInteger(value.width) || !Number.isInteger(value.height) || value.width < 0 || value.height < 0) return null;
    const embed = {
        kind: value.kind, url: value.url, site_name: value.site_name, title: value.title,
        description: value.description, image: value.image, width: value.width, height: value.height,
    };
    if (typeof value.by === 'string' && value.by) embed.by = value.by;
    if (typeof value.live === 'boolean') embed.live = value.live;
    return embed;
}

/** The address previews a message carries (chat.embed@1), typed: [] when there are none. */
function readEmbeds(message) {
    if (!message || !Array.isArray(message.embeds)) return [];
    return message.embeds.map(embedOf).filter(Boolean);
}

/** One archive message as the typed shape, or false when the frame carries a malformed element. */
function isArchiveMessage(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (typeof value.ref !== 'string' || !/^[crl][0-9]+$/.test(value.ref)) return false;
    if (typeof value.source !== 'string' || typeof value.scope !== 'string') return false;
    if (!value.author || typeof value.author !== 'object' || Array.isArray(value.author)) return false;
    if (typeof value.author.kind !== 'string' || typeof value.author.name !== 'string') return false;
    return typeof value.text === 'string' && typeof value.timestamp === 'string';
}

// The places whose chat may be kept and shown (their `log` ability in openvibe-sdk/platforms), with short spellings: twitch, youtube (yt), kick.
const LOGGED = platforms.all().filter((p) => p.can.log);
const LOGGED_IDS = LOGGED.map((p) => [p.id, ...p.aka.map(platforms.fold).filter((a) => a.length <= 3)]).map(([id, ...short]) => (short.length ? `${id} (${short.join(', ')})` : id)).join(', ');
/** The relay logs hold only places whose chat may be kept: a known place without `log` is refused, whatever it is called. */
function refuseUnlogged(platform, verb) {
    const place = typeof platform === 'string' && platform.trim() ? platforms.get(platform) : null;
    if (place && !place.can.log) throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: ${place.name} chat is not kept on OpenVibe; the relay logs hold ${platforms.names('log')}` });
}

/** MCP tool descriptors for the public chat archive (mounted by an MCP server fronting this client). */
const MCP_TOOLS = [
    {
        name: 'chat_archive_search',
        description: `Search the public OpenVibe.Chat archive (global chat, public rooms and the relay logs: what people said in public on ${platforms.names('log')}; removed, private and opted-out messages are never returned). Returns messages with their permalink refs (/logs/m/<ref>) and a cursor for older results.`,
        inputSchema: {
            type: 'object',
            properties: {
                q: { type: 'string', minLength: 1, description: 'Whole-word search words.' },
                scope: { type: 'string', enum: ['global', 'room', 'relay'], description: 'Global chat, public rooms, or relay logs (public chat on other platforms). Live channel archives are not available yet.' },
                roomSlug: { type: 'string', description: 'Standalone room slug (with scope=room or no scope).' },
                serverSlug: { type: 'string', description: 'Public server slug; required with channelSlug.' },
                channelSlug: { type: 'string', description: 'A public server channel slug (needs serverSlug; a server room, never a Live username).' },
                relayChannel: { type: 'string', minLength: 1, maxLength: 120, description: 'With scope=relay and a platform: one channel on that platform (a Twitch channel).' },
                person: { type: 'string' },
                platform: { type: 'string', description: `Relay platform: ${LOGGED_IDS}.` },
                after: { type: 'string' },
                before: { type: 'string' },
                cursor: { type: 'string' },
                order: { type: 'string', enum: ['asc', 'desc'] },
                limit: { type: 'integer', minimum: 1, maximum: 200 },
            },
            required: ['q'],
            dependentRequired: { channelSlug: ['serverSlug'], relayChannel: ['platform'] },
            // A relay channel only means something in the relay logs: it needs scope relay as well as a platform.
            dependentSchemas: { relayChannel: { required: ['scope', 'platform'], properties: { scope: { const: 'relay' } } } },
            additionalProperties: false,
        },
    },
];

function createChatClient(client, defaults = {}) {
    const { baseUrl } = defaults;
    const call = (opts, o = {}) => client.json({ service: 'chat', baseUrl, audience: 'openvibe.chat', ...opts, signal: o.signal });
    const once = { idempotencyKey: false };
    const orNull = (p) => p.catch((err) => { if (isOpenVibeError(err) && (err.status === 404 || err.status === 403)) return null; throw err; });
    const room = (slug) => `/api/chat/rooms/${enc(slug)}`;
    const conv = (id) => `/api/dm/conversations/${enc(id)}`;
    const inbox = (id) => `/api/chat/inboxes/${enc(id)}`;
    const feed = (id) => `/api/chat/feeds/${enc(id)}`;
    const archiveQuery = (query) => (query && typeof query === 'object' && !Array.isArray(query) ? query : {});
    /** Public archive reads are anonymous unless the caller explicitly delegates a Chat token for this call. */
    const archiveCall = (opts, o = {}) => {
        const token = o && typeof o === 'object'
            ? [o.token, o.chatToken, o.userToken].find((t) => typeof t === 'string' && t) || null
            : null;
        return call({ ...opts, credentials: 'omit', stripHeaders: ['authorization', 'cookie'], ...(token ? { token } : { auth: false }) }, o);
    };
    const archiveListQuery = (query, verb) => {
        const q = archiveQuery(query);
        if (q.scope !== undefined && !['global', 'room', 'channel', 'relay'].includes(q.scope)) throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: scope must be global, room, channel or relay` });
        if (q.order !== undefined && !['asc', 'desc'].includes(q.order)) throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: order must be asc or desc` });
        if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1)) throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: limit must be a positive integer` });
        refuseUnlogged(q.platform, verb);
        const roomFilter = q.roomSlug || q.serverSlug || q.channelSlug;
        // Chat tests presence, not truthiness (an empty roomSlug is still a room filter): a filter is given when the request
        // builder sends it, so undefined, null and false (which it leaves out, src/core/client.js) are not filters.
        const sent = (v) => v !== undefined && v !== null && v !== false;
        const roomGiven = [q.roomSlug, q.serverSlug, q.channelSlug].some(sent);
        if (q.scope === 'channel' && (roomGiven || q.relayChannel !== undefined)) throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: Live channel scope cannot be combined with room or relay filters` });
        if (q.channel != null && q.scope !== 'channel') throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: channel names a Live username and requires scope=channel` });
        if (q.scope === 'channel') throw new OpenVibeError({ code: 'chat.archive_channel_unsupported', message: `${verb}: Live channel archives are not available yet` });
        if (q.scope === 'relay' && roomGiven) throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: relay scope cannot be combined with roomSlug, serverSlug or channelSlug` });
        if (q.relayChannel !== undefined && (q.scope !== 'relay' || typeof q.platform !== 'string' || !q.platform.trim() || typeof q.relayChannel !== 'string' || !q.relayChannel.trim() || q.relayChannel.length > 120)) {
            throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: relayChannel needs scope=relay, a platform and a channel of 1 to 120 characters` });
        }
        if (q.scope === 'global' && roomGiven) throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: room or server-channel filters need scope=room or no scope, not scope=global` });
        if (q.roomSlug && q.serverSlug) throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: roomSlug names a standalone room; pair serverSlug with channelSlug instead` });
        if (q.channelSlug && !q.serverSlug) throw new OpenVibeError({ code: 'chat.archive_query_invalid', message: `${verb}: channelSlug is a server room channel and needs serverSlug` });
        return q;
    };
    const archive = {
        /** Keyset-paged Global, public room and relay-log archive messages (scope relay, platform, relayChannel). Anonymous unless opts.token/chatToken is given. */
        messages: async (query = {}, o = {}) => archiveCall({ path: '/api/v1/archive/messages', query: archiveListQuery(query, 'archive.messages') }, o),
        /** Whole-word search over the public archive; q is required (a string is accepted as q). Anonymous unless opts.token/chatToken is given. */
        search: async (query = {}, o = {}) => {
            if (typeof query === 'string') query = { q: query };
            const q = archiveListQuery(query, 'archive.search');
            if (typeof q.q !== 'string' || !q.q.trim()) throw new OpenVibeError({ code: 'chat.archive_query_required', message: 'archive.search: q is required' });
            return archiveCall({ path: '/api/v1/archive/search', query: q }, o);
        },
        /** One public archived message with its neighbours ({ context }); null when it is not (or no longer) public. Anonymous by default. */
        message: async (id, query = {}, o = {}) => {
            const ref = String(id == null ? '' : id);
            if (!/^[crl][0-9]+$/.test(ref)) throw new OpenVibeError({ code: 'chat.archive_ref_invalid', message: 'archive.message: ref must look like c<id>, r<id> or l<id> (a relay log message)' });
            const q = typeof query === 'number' ? { context: query } : archiveQuery(query);
            if (q.context !== undefined && (!Number.isInteger(q.context) || q.context < 0)) throw new OpenVibeError({ code: 'chat.archive_context_invalid', message: 'archive.message: context must be a non-negative integer' });
            return orNull(archiveCall({ path: `/api/v1/archive/messages/${enc(ref)}`, query: q }, o));
        },
        /**
         * Live tail of the public archive (SSE): each `messages` frame yields its messages in order.
         * The stream stays open until the server closes it or `signal` aborts; breaking out of the
         * iteration cancels the read. Other event types and heartbeats are skipped, a malformed frame
         * is skipped rather than ending the tail, and a refused query (400) throws before any frame.
         * Same filters and validation as messages(); anonymous unless opts.token/chatToken is given.
         */
        stream: async function* (query = {}, o = {}) {
            const q = archiveListQuery(query, 'archive.stream');
            const token = o && typeof o === 'object'
                ? [o.token, o.chatToken, o.userToken].find((t) => typeof t === 'string' && t) || null
                : null;
            const res = await client.request({
                service: 'chat', baseUrl, audience: 'openvibe.chat',
                path: '/api/v1/archive/messages/stream', query: q,
                responseType: 'response', retries: 0,
                credentials: 'omit', stripHeaders: ['authorization', 'cookie'],
                ...(token ? { token } : { auth: false }),
                signal: o && typeof o === 'object' ? o.signal : undefined,
                headers: { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' },
            });
            for await (const msg of parseSSE(res.data.body)) {
                if (msg.event && msg.event !== 'messages' && msg.event !== 'message') continue;
                let frame = null;
                try { frame = JSON.parse(msg.data); } catch { continue; }
                if (!frame || !Array.isArray(frame.messages)) continue;
                for (const m of frame.messages) if (isArchiveMessage(m)) yield m;
            }
        },
        /** One person's public archive identity, counts and newest page (username, display name, relay name or subject id). Anonymous by default. */
        person: async (name, query = {}, o = {}) => {
            const ref = String(name == null ? '' : name).trim();
            if (!ref) throw new OpenVibeError({ code: 'chat.archive_name_required', message: 'archive.person: a name, username, relay name or subject id is required' });
            const q = archiveQuery(query);
            refuseUnlogged(q.platform, 'archive.person');
            return archiveCall({ path: `/api/v1/archive/people/${enc(ref)}`, query: q }, o);
        },
    };

    return {
        /** Shared async page iterator and scroll-preserving DOM history controller. */
        history,
        /** The typed address previews on a message (chat.embed@1): [] when it has none. */
        embeds: (message) => readEmbeds(message),
        /** Public OpenVibe.Chat archive (read-only; no token needed): messages, search, message, person. */
        archive,
        /** The MCP tool list fronting the public archive. */
        mcpTools: MCP_TOOLS,
        /** Call the public archive search by its MCP name (`chat_archive_search`). */
        async mcpCall(name, args = {}, o = {}) {
            if (name !== 'chat_archive_search') throw new OpenVibeError({ code: 'chat.tool_unknown', message: `unknown chat tool: ${name}` });
            const a = archiveQuery(args);
            const query = {};
            // Forward the reserved Live field to validation too; omitting it would broaden a direct MCP call.
            for (const k of ['q', 'scope', 'roomSlug', 'serverSlug', 'channelSlug', 'channel', 'relayChannel', 'person', 'platform', 'after', 'before', 'cursor', 'order', 'limit']) {
                if (a[k] !== undefined) query[k] = a[k];
            }
            return archive.search(query, o);
        },
        /** Compacted day, week or month memory for a person (chat.person-memory-result@1). */
        people: {
            memory: (username, { channel, level = 'day' } = {}, o = {}) => call({ path: `/api/v1/people/${enc(String(username))}/memory`, query: { channel, level } }, o),
            /** Erase the signed-in person's memory and opt out. */
            forget: (username, o = {}) => call({ method: 'DELETE', path: `/api/v1/people/${enc(String(username))}/memory`, ...once }, o),
            /** Set the signed-in person's opt-out preference. */
            preferences: (username, optedOut, o = {}) => call({ method: 'PUT', path: `/api/v1/people/${enc(String(username))}/memory/preferences`, json: { opted_out: !!optedOut }, ...once }, o),
        },
        /** Vibe's model comparison API, authenticated as the person. */
        ask: (input, o = {}) => call({ method: 'POST', path: '/api/vibe/ask', json: input, ...once }, o),
        pick: (messageId, model, o = {}) => call({ method: 'POST', path: '/api/vibe/pick', json: { message_id: messageId, model }, ...once }, o),
        prefer: (messageId, model, o = {}) => call({ method: 'POST', path: '/api/vibe/prefer', json: { message_id: messageId, model }, ...once }, o),
        global: {
            /** { messages, more } — newest-first page; query: limit, before (exclusive ID), after_id (live delta). */
            history: (query = {}, o = {}) => call({ path: '/api/chat/global/history', query }, o),
            /** Post to global chat as the token's person. { message: string, reply_to_id?, auto_delete_minutes? } */
            send: (message, extra = {}, o = {}) => call({ method: 'POST', path: '/api/chat/send', json: { message, ...extra }, ...once }, o),
            /** Your own lines (staff with staff.moderation.logs may pass user_id). query: q, user_id, stream_id, limit, offset */
            search: (query = {}, o = {}) => call({ path: '/api/chat/search', query }, o),
        },
        rooms: {
            list: (o = {}) => call({ path: '/api/chat/rooms' }, o),
            create: (input, o = {}) => call({ method: 'POST', path: '/api/chat/rooms', json: input, ...once }, o),
            get: (slug, o = {}) => orNull(call({ path: room(slug) }, o)),
            /** The room's public AI insight (chat.room-insight-result@1): { overview, timeline, state } | null.
             *  `id` is a room slug or `global`; a room the rollout does not cover answers null (404). */
            insight: (id, o = {}) => orNull(call({ path: `/api/v1/rooms/${enc(id)}/insight` }, o)),
            /** What the room remembers between summaries (plan 2026-11-10, part 3): { entries, kinds, can_edit, me }. */
            memory: (id, o = {}) => call({ path: `/api/v1/rooms/${enc(id)}/memory` }, o),
            /** A moderator adds an entry: { text, kind?: topic|fact|decision|request, confidence?, source_message_ids? } */
            addMemory: (id, input, o = {}) => call({ method: 'POST', path: `/api/v1/rooms/${enc(id)}/memory`, json: input, ...once }, o),
            /** A moderator corrects an entry: { text?, kind?, confidence? } */
            correctMemory: (id, entryId, patch, o = {}) => call({ method: 'PATCH', path: `/api/v1/rooms/${enc(id)}/memory/${enc(entryId)}`, json: patch, ...once }, o),
            /** A moderator removes any entry, or a person removes one learned from their own messages. */
            removeMemory: (id, entryId, o = {}) => call({ method: 'DELETE', path: `/api/v1/rooms/${enc(id)}/memory/${enc(entryId)}`, ...once }, o),
            /** A person forgets everything the room learned from their own messages. */
            forgetMyMemory: (id, o = {}) => call({ method: 'DELETE', path: `/api/v1/rooms/${enc(id)}/memory`, query: { mine: 1 }, ...once }, o),
            update: (slug, patch, o = {}) => call({ method: 'PATCH', path: room(slug), json: patch, ...once }, o),
            /** query: before | after (message id), limit */
            messages: (slug, query = {}, o = {}) => call({ path: `${room(slug)}/messages`, query }, o),
            /** extra: { reply_to_id } answers one of the room's messages. */
            send: (slug, message, extra = {}, o = {}) => call({ method: 'POST', path: `${room(slug)}/messages`, json: { message, ...extra }, ...once }, o),
            /** reaction: thumbsup | thumbsdown | heart | laugh | surprised | sad. The same one again takes it back. */
            react: (slug, messageId, reaction, o = {}) => call({ method: 'POST', path: `${room(slug)}/messages/${enc(messageId)}/react`, json: { reaction }, ...once }, o),
            deleteMessage: (slug, id, o = {}) => call({ method: 'DELETE', path: `${room(slug)}/messages/${enc(id)}`, ...once }, o),
            join: (slug, o = {}) => call({ method: 'POST', path: `${room(slug)}/join`, ...once }, o),
            leave: (slug, o = {}) => call({ method: 'POST', path: `${room(slug)}/leave`, ...once }, o),
            read: (slug, lastId, o = {}) => call({ method: 'POST', path: `${room(slug)}/read`, json: lastId != null ? { last_id: lastId } : {}, ...once }, o),
            members: (slug, o = {}) => call({ path: `${room(slug)}/members` }, o),
            /** Owners and moderators: role member | mod | blocked | none */
            setMember: (slug, username, role, o = {}) => call({ method: 'POST', path: `${room(slug)}/members`, json: { username, role }, ...once }, o),
        },
        dms: {
            list: (o = {}) => call({ path: '/api/dm/conversations' }, o),
            /** A 1:1 conversation is reused; more ids make a group ({ name }). */
            create: (userIds, extra = {}, o = {}) => call({ method: 'POST', path: '/api/dm/conversations', json: { user_ids: userIds, ...extra }, ...once }, o),
            /** Durable participant selectors; do not retry by username when Chat cannot resolve an ID. */
            createForSubjects(subjectIds, extra = {}, o = {}) {
                if (!Array.isArray(subjectIds) || !subjectIds.length || !subjectIds.every(id => typeof id === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(id))) {
                    throw new TypeError('Network user subjects required');
                }
                if (Object.keys(extra).some(k => k !== 'name')) throw new TypeError('no mixed participant selectors');
                const json = { subject_ids: [...new Set(subjectIds)], ...(extra.name !== undefined ? { name: extra.name } : {}) };
                return call({ method: 'POST', path: '/api/dm/conversations', json, ...once }, o);
            },
            get: (id, o = {}) => orNull(call({ path: conv(id) }, o)),
            /** query: limit, before */
            messages: (id, query = {}, o = {}) => call({ path: `${conv(id)}/messages`, query }, o),
            /** extra: { reply_to_id } answers one of the conversation's messages. */
            send: (id, message, extra = {}, o = {}) => call({ method: 'POST', path: `${conv(id)}/messages`, json: { message, ...extra }, ...once }, o),
            deleteMessage: (id, msgId, o = {}) => call({ method: 'DELETE', path: `${conv(id)}/messages/${enc(msgId)}`, ...once }, o),
            read: (id, o = {}) => call({ method: 'POST', path: `${conv(id)}/read`, ...once }, o),
            unread: (o = {}) => call({ path: '/api/dm/unread' }, o),
            blocks: (o = {}) => call({ path: '/api/dm/blocks' }, o),
            block: (userId, o = {}) => call({ method: 'POST', path: `/api/dm/blocks/${enc(userId)}`, ...once }, o),
            unblock: (userId, o = {}) => call({ method: 'DELETE', path: `/api/dm/blocks/${enc(userId)}`, ...once }, o),
            /** Saved view for one conversation: { view: 'bubbles' | 'room' }. */
            viewPreference: (id, o = {}) => call({ path: `${conv(id)}/view` }, o),
            setViewPreference: (id, view, o = {}) => call({ method: 'PUT', path: `${conv(id)}/view`, json: { view }, ...once }, o),
        },
        /**
         * What happened to you in Chat, newest first (server/chat/activity.js in OpenVibe.Chat): mentions, replies to
         * your messages, reactions to them, server invites, accepted friend requests and roles given to you.
         * query: { limit, before (the last row's id), kind: 'mention' | … | 'mention,reply' }
         */
        activity: {
            /** → { items, next_before, unread } */
            list: (query = {}, o = {}) => call({ path: '/api/v1/activity', query }, o),
            /** → { unread } */
            unread: (o = {}) => call({ path: '/api/v1/activity/unread' }, o),
            /** One row: POST /api/v1/activity/:id/read → { ok, read, unread } */
            readOne: (id, o = {}) => call({ method: 'POST', path: `/api/v1/activity/${enc(id)}/read`, ...once }, o),
            /** No ids: all of it. → { ok, read, unread } */
            read: (ids = null, o = {}) => call({ method: 'POST', path: '/api/v1/activity/read', json: ids == null ? { all: true } : { ids: [].concat(ids) }, ...once }, o),
        },
        /** Every message you sent that is still visible: { username, total, truncated, messages } (JSON). */
        exportMine: (o = {}) => call({ path: '/api/chat/me/export' }, o),
        /** Vibe, OpenVibe's assistant: the person's chats with it (people only; an API token gets 403). */
        vibe: {
            /** { chats, allowance } */
            list: (o = {}) => call({ path: '/api/chat/vibe' }, o),
            /** The same conversations in Chat and the Dock, with last line, answer time and originating site. */
            conversations: (o = {}) => call({ path: '/api/vibe/conversations' }, o),
            /** A new chat; Vibe answers in its room (rooms.messages, or the room socket). → { room, message } */
            start: (message, o = {}) => call({ method: 'POST', path: '/api/chat/vibe', json: { message }, ...once }, o),
            rename: (slug, name, o = {}) => call({ method: 'PATCH', path: `/api/chat/vibe/${enc(slug)}`, json: { name }, ...once }, o),
            remove: (slug, o = {}) => call({ method: 'DELETE', path: `/api/chat/vibe/${enc(slug)}`, ...once }, o),
        },
        /** Support inboxes, the team's side: Vibe answers visitors first, the inbox's people take over. */
        inboxes: {
            /** { inboxes }: those you work in, with waiting and open counts */
            list: (o = {}) => call({ path: '/api/chat/inboxes' }, o),
            /** → { inbox, embed: { script, panel } }; embed.script is the one tag a site adds */
            create: (input, o = {}) => call({ method: 'POST', path: '/api/chat/inboxes', json: input, ...once }, o),
            get: (id, o = {}) => orNull(call({ path: inbox(id) }, o)),
            update: (id, patch, o = {}) => call({ method: 'PATCH', path: inbox(id), json: patch, ...once }, o),
            remove: (id, o = {}) => call({ method: 'DELETE', path: inbox(id), ...once }, o),
            addMember: (id, username, o = {}) => call({ method: 'POST', path: `${inbox(id)}/members`, json: { username }, ...once }, o),
            removeMember: (id, userId, o = {}) => call({ method: 'DELETE', path: `${inbox(id)}/members/${enc(userId)}`, ...once }, o),
            /** query: status = active | bot | waiting | open | resolved → { conversations } (waiting first) */
            conversations: (id, query = {}, o = {}) => call({ path: `${inbox(id)}/conversations`, query }, o),
            /** query: after (a message id) → { conversation, messages } */
            messages: (id, convId, query = {}, o = {}) => call({ path: `${inbox(id)}/conversations/${enc(convId)}/messages`, query }, o),
            /** A person's answer: the conversation becomes open and Vibe stays quiet in it. */
            reply: (id, convId, message, o = {}) => call({ method: 'POST', path: `${inbox(id)}/conversations/${enc(convId)}/messages`, json: { message }, ...once }, o),
            /** status: open | resolved | bot (back to Vibe) */
            setStatus: (id, convId, status, o = {}) => call({ method: 'PATCH', path: `${inbox(id)}/conversations/${enc(convId)}`, json: { status }, ...once }, o),
            /** Hand a conversation to one of the inbox's people (their user id), or null to unassign. */
            assign: (id, convId, assigneeId, o = {}) => call({ method: 'PATCH', path: `${inbox(id)}/conversations/${enc(convId)}`, json: { assignee_id: assigneeId == null ? null : assigneeId }, ...once }, o),
            /** A visitor's message in the reader's language (kept, so the next reader pays nothing) → { text, lang, cached } */
            translateMessage: (id, convId, messageId, to, o = {}) => call({ method: 'POST', path: `${inbox(id)}/conversations/${enc(convId)}/messages/${enc(messageId)}/translate`, json: { to }, ...once }, o),
            /** A reply draft in the visitor's language → { text, lang } */
            translateDraft: (id, text, to, o = {}) => call({ method: 'POST', path: `${inbox(id)}/translate`, json: { text, to }, ...once }, o),
            read: (id, convId, o = {}) => call({ method: 'POST', path: `${inbox(id)}/conversations/${enc(convId)}/read`, ...once }, o),
            /** Verified visitors (owner): action on | rotate | off → { identity_secret } (keep it on your server) */
            identity: (id, action, o = {}) => call({ method: 'POST', path: `${inbox(id)}/identity`, json: { action }, ...once }, o),
            /** Saved replies: { replies } */
            replies: (id, o = {}) => call({ path: `${inbox(id)}/replies` }, o),
            saveReply: (id, shortcut, body, o = {}) => call({ method: 'POST', path: `${inbox(id)}/replies`, json: { shortcut, body }, ...once }, o),
            deleteReply: (id, replyId, o = {}) => call({ method: 'DELETE', path: `${inbox(id)}/replies/${enc(replyId)}`, ...once }, o),
            /** Webhooks (owner): { webhooks }; add → { webhook, secret } (the secret once, for signed JSON) */
            webhooks: (id, o = {}) => call({ path: `${inbox(id)}/webhooks` }, o),
            addWebhook: (id, url, o = {}) => call({ method: 'POST', path: `${inbox(id)}/webhooks`, json: { url }, ...once }, o),
            testWebhook: (id, hookId, o = {}) => call({ method: 'POST', path: `${inbox(id)}/webhooks/${enc(hookId)}/test`, ...once }, o),
            removeWebhook: (id, hookId, o = {}) => call({ method: 'DELETE', path: `${inbox(id)}/webhooks/${enc(hookId)}`, ...once }, o),
            /**
             * Actions (owner): the team's own https endpoints Vibe may ask while it answers (look up an order).
             * input { name, description, url, params: [{ name, description }] | 'name: what it is' lines } → { action, secret }
             * (the secret once: each call is signed like an Events delivery, so parseDelivery checks it).
             */
            actions: (id, o = {}) => call({ path: `${inbox(id)}/actions` }, o),
            addAction: (id, input, o = {}) => call({ method: 'POST', path: `${inbox(id)}/actions`, json: input, ...once }, o),
            /** Call it now with these arguments → { ok, status, error, result } */
            testAction: (id, actionId, args = {}, o = {}) => call({ method: 'POST', path: `${inbox(id)}/actions/${enc(actionId)}/test`, json: { arguments: args }, ...once }, o),
            removeAction: (id, actionId, o = {}) => call({ method: 'DELETE', path: `${inbox(id)}/actions/${enc(actionId)}`, ...once }, o),
        },
        /** The person's own conversations with sites' chats (they signed in to OpenVibe in the panel). */
        support: {
            /** { conversations }: newest first, each with its inbox's name */
            list: (query = {}, o = {}) => call({ path: '/api/chat/support', query }, o),
            /** query: after → { conversation, messages } */
            messages: (convId, query = {}, o = {}) => orNull(call({ path: `/api/chat/support/${enc(convId)}/messages`, query }, o)),
            /** → { conversation, message }; writing to a resolved one starts a new conversation with that inbox */
            send: (convId, message, o = {}) => call({ method: 'POST', path: `/api/chat/support/${enc(convId)}/messages`, json: { message }, ...once }, o),
        },
        /** Feeds, the owner's side (publishing is createFeedPublisher, with the feed's key). */
        feeds: {
            mine: (o = {}) => call({ path: '/api/chat/feeds/mine' }, o),
            /** { title?, room?, slot?, settings? } → { feed, key }: the key is shown only this once */
            create: (input = {}, o = {}) => call({ method: 'POST', path: '/api/chat/feeds', json: input, ...once }, o),
            update: (id, patch, o = {}) => call({ method: 'PATCH', path: feed(id), json: patch, ...once }, o),
            /** A new key; the old one stops working. → { key } */
            rotateKey: (id, o = {}) => call({ method: 'POST', path: `${feed(id)}/key`, ...once }, o),
            remove: (id, o = {}) => call({ method: 'DELETE', path: feed(id), ...once }, o),
            /** What a viewer sees now (after the feed's delay): { feed, publisher, events }. Anyone may read it. */
            view: (id, query = {}, o = {}) => orNull(call({ path: feed(id), query, auth: false, credentials: 'omit' }, o)),
            /** The feeds shown on Live channel slots: { slot: [ids] } or { channel: username } → { feeds } */
            onLive: (where, o = {}) => call({ path: '/api/chat/feeds', query: where.channel ? { channel: where.channel } : { slot: [].concat(where.slot || []).join(',') }, auth: false, credentials: 'omit' }, o),
        },
    };
}

/**
 * A support inbox's visitor, for a site that builds its own panel instead of openvibe.chat/widget.js. No account and
 * no cookies: the visitor is the token visit() returns, which the site keeps (and passes back next time to resume the
 * conversation). An inbox that names its allowed sites answers only them. Writes are not retried.
 *
 * user (an inbox with verified visitors): { id, name?, email?, hash } where hash is HMAC-SHA256 of id with the inbox's
 * identity secret, in hex, made on your server; Chat then trusts the name and email and gives the person the same
 * token on every device. A wrong hash is just an anonymous visitor.
 *
 * account: the visitor's own OpenVibe sign-in (a Network token), when they have one: their conversation becomes
 * theirs, in their openvibe.chat Messages and on every device.
 */
function createInboxVisitor(client, { inbox, token = null, user = null, account = null, baseUrl } = {}) {
    if (!/^inb_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(inbox || ''))) throw new TypeError('createInboxVisitor: inbox is an inb_ id');
    let current = token || null;
    const call = (opts, o = {}) => client.json({ service: 'chat', baseUrl, auth: false, credentials: 'omit', ...opts, headers: { ...(account ? { Authorization: `Bearer ${account}` } : {}), ...(opts.headers || {}) }, signal: o.signal });
    const path = (p = '') => `/api/chat/widget/inbox/${enc(inbox)}${p}`;
    const once = { idempotencyKey: false };
    return {
        /** The visitor's token (null before the first visit). */
        get token() { return current; },
        /** { inbox }: name, greeting, color, whether Vibe answers */
        config: (o = {}) => call({ path: path() }, o),
        /** → { token, inbox, conversation, messages }; a missing or unknown token gets a new one */
        visit: async (o = {}) => { const d = await call({ method: 'POST', path: path('/visit'), json: { token: current, ...(user ? { user } : {}) }, ...once }, o); current = d.token; return d; },
        /** extra: page_url, name → { conversation, message }; after a resolved conversation this starts a new one */
        send: (message, extra = {}, o = {}) => call({ method: 'POST', path: path('/messages'), json: { token: current, message, ...(user ? { user } : {}), ...extra }, ...once }, o),
        /** query: after (a message id) → { conversation, messages } */
        messages: (query = {}, o = {}) => call({ path: path('/messages'), query, headers: { 'X-Visitor-Token': current } }, o),
        /** "Talk to a person" → { conversation } (409 when only Vibe answers in this inbox: config().inbox.people false) */
        handoff: (o = {}) => call({ method: 'POST', path: path('/handoff'), json: { token: current }, ...once }, o),
        /** Rate a resolved conversation: 1 (good) or -1 (bad), with a line → { conversation } */
        rate: (rating, extra = {}, o = {}) => call({ method: 'POST', path: path('/rating'), json: { token: current, rating, ...extra }, ...once }, o),
        /**
         * A picture (a Blob, File or Buffer: JPEG, PNG, GIF, WebP or AVIF), with an optional line → { conversation, message,
         * picture }. Signed-in visitors only (`account`): it goes to OpenVibe.Pics as them; anyone else gets 403
         * inbox.sign_in_to_attach.
         */
        sendPicture: (picture, { caption = '', contentType } = {}, o = {}) => call({
            method: 'POST', path: path('/picture'), body: picture, ...once,
            headers: { 'Content-Type': contentType || (picture && picture.type) || 'application/octet-stream', 'X-Visitor-Token': current, ...(caption ? { 'X-Caption': encodeURIComponent(String(caption)) } : {}) },
        }, o),
    };
}

/**
 * Publish to a feed with its key (ovf_…, from feeds.create or the feed's page on openvibe.chat). Events are Live's
 * canonical vibe coding events: eventType session.status | prompt | response | thinking | tool.call | file.change |
 * file.save, with eventId, sessionKey, summary and the type's part ({ prompt: { text } }, { tool: { name } }, …); a short
 * { eventType, text } works too. Chat scrubs secrets and home folders before anything is stored. A batch whose events
 * all carry an eventId is retried (Chat stores an eventId once); otherwise it is not.
 */
function createFeedPublisher(client, { feed, key, baseUrl } = {}) {
    if (!/^fed_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(feed || ''))) throw new TypeError('createFeedPublisher: feed is a fed_ id');
    if (!/^ovf_[A-Za-z0-9_-]{32}$/.test(String(key || ''))) throw new TypeError('createFeedPublisher: key is the feed\'s ovf_ key');
    const call = (opts, o = {}) => client.json({ service: 'chat', baseUrl, auth: false, credentials: 'omit', headers: { Authorization: `Bearer ${key}` }, ...opts, signal: o.signal });
    const path = (p) => `/api/chat/feeds/${enc(feed)}${p}`;
    const hasId = (e) => !!(e && (e.eventId || (e.event && e.event.eventId)));
    return {
        /** { sessionKey?, publisher?: { integrationId, integrationLabel, clientName, … } } → { sessionKey, publisher } */
        hello: (input = {}, o = {}) => call({ method: 'POST', path: path('/hello'), json: input, idempotencyKey: false }, o),
        /** One event or a list (at most 50) → { events: [{ eventId, delivered }] } */
        publish: (events, o = {}) => {
            const list = Array.isArray(events) ? events : [events];
            return call({ method: 'POST', path: path('/events'), json: { events: list }, ...(list.every(hasId) ? { idempotent: true } : { idempotencyKey: false }) }, o);
        },
        /** Claude Code's hook JSON as it is (what an "http" hook posts) → {} */
        claudeCode: (hook, o = {}) => call({ method: 'POST', path: path('/hooks/claude-code'), json: hook, idempotencyKey: false }, o),
    };
}

module.exports = { createChatClient, createInboxVisitor, createFeedPublisher, history, readEmbeds, MCP_TOOLS };
