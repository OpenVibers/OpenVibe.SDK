'use strict';
/**
 * openvibe-sdk/notifications (server): tell a person something through OpenVibe.Network's notifications.
 * Needs a service token with network.notifications.push, plus identity.subject.resolve to address a person by subject
 * (audience openvibe.network). The routes are under /internal, served on the Network's host-internal address: pass that
 * as baseUrl (or baseUrls.network) when calling from the same host.
 *
 *   const notifications = createNotificationsClient(client);
 *   await notifications.push({ subjectId: 'usr_…', type: 'WATCH_TRIGGERED', title, message, url, category, priority, icon,
 *                              rich_content })
 *     -> { sent: true, skipped }              Network made its decision; skipped: the person switched that category off
 *     -> { sent: false, reason: 'unknown_subject' }   a subject Network does not know, or a deleted account
 *
 * The body is network.notification-push-request@1 (POST /internal/notifications/push): Network creates one notification
 * for its own user id, which push() resolves from the subject (pass { userId } when you already hold it). Anything else
 * Network refuses throws the client's OpenVibeError. The push is attempted once (Network keeps no idempotency record for
 * it): retry from your own queue, so a person is notified at least once and you decide how a lost answer is handled.
 *
 * Keyed notices (M28; network.notification-upsert-request@1): upsert() and resolve() ride the same grant.
 * The same (recipient, key) is one row updated in place — count and last_at move, first_at stays — so a
 * repeating condition ("no sound" on a channel) is one alert, not N rows; only its first creation pushes
 * to the browser. A retry of an upsert is another sighting (the count moves), so upsert is attempted once,
 * like push. Muted keys/types (the person's own "Don't remind me") skip upserts; resolves still land.
 *
 *   await notifications.upsert({ subjectId, key: 'stream-no-sound:alice', type, title, message, state?, severity?, actions?, expires_at? })
 *     -> { sent: true, created, notification } | { sent: false, reason: 'muted' | 'unavailable' | 'unknown_subject' }
 *   await notifications.resolve({ subjectId, key, expiresAt? })
 *     -> { resolved: true, notification } | { resolved: false, reason: 'not_found' | 'unknown_subject' }
 *   await notifications.mute({ key, service }) / .mute({ type })   (+ unmute) — the PERSON's own switch: call these on a
 *     client carrying their access token (createClient({ token })), like openvibe-sdk/projects; Network refuses
 *     a service token here.
 *
 * MCP: `notifications.mcpTools` (also exported as MCP_TOOLS) is the tool list for an MCP server fronting
 * these calls — notifications_upsert, notifications_resolve, notifications_mute (typed operation
 * mute|unmute; the person's identity comes from the authenticated request context passed as
 * mcpCall(name, args, { userToken }), NEVER from a tool argument) — and
 * `notifications.mcpCall(name, args, ctx)` dispatches them.
 */
const { createIdentityClient } = require('./identity');
const { OpenVibeError, isOpenVibeError } = require('./core/errors');

/** Unverified JWT claims, for the fail-fast guard below only (Network still verifies for real). */
function tokenClaims(tok) {
    try { return JSON.parse(Buffer.from(String(tok).split('.')[1] || '', 'base64url').toString('utf8')); }
    catch { return null; }
}

/**
 * Mute/unmute act FOR the person, so they need that person's user token — a service/app/module/node
 * principal token is refused here, before any call leaves (Network's dock routes refuse one too;
 * this just fails fast with the reason). Opaque tokens are left to Network to judge.
 */
function assertUserToken(tok) {
    const c = tok && tokenClaims(tok);
    if (!c) return;
    const sub = String(c.sub || c.subject_id || '');
    if (/^(svc|app|mod|link):/.test(sub) || ['service', 'app', 'mod', 'link'].includes(c.actor_type)) {
        throw new OpenVibeError({ code: 'notifications.user_token_required', message: 'mute/unmute act for the person: pass their user access token (userToken), not a service or app token' });
    }
}

/** Tool descriptors for an MCP server fronting upsert/resolve/mute (M28). */
const MCP_TOOLS = [
    { name: 'notifications_upsert', description: 'Create or update one keyed notification for a person: the same recipient and key is one row, updated in place (sightings count, last update). Only the first creation pushes to their browser.', inputSchema: { type: 'object', properties: { subject_id: { type: 'string' }, user_id: { type: 'integer' }, key: { type: 'string' }, type: { type: 'string' }, title: { type: 'string' }, message: { type: 'string' }, url: { type: 'string' }, category: { type: 'string' }, priority: { type: 'string' }, icon: { type: 'string' }, service: { type: 'string' }, state: { type: 'string', enum: ['active', 'resolved'] }, severity: { type: 'string', enum: ['info', 'warning', 'error'] }, actions: { type: 'array' }, expires_at: { type: 'string' } }, required: ['key'], oneOf: [{ required: ['subject_id'] }, { required: ['user_id'] }], additionalProperties: false } },
    { name: 'notifications_resolve', description: 'Mark one keyed notification resolved for a person (shown resolved and read, optionally expiring later).', inputSchema: { type: 'object', properties: { subject_id: { type: 'string' }, user_id: { type: 'integer' }, key: { type: 'string' }, expires_at: { type: 'string' } }, required: ['key'], oneOf: [{ required: ['subject_id'] }, { required: ['user_id'] }], additionalProperties: false } },
    { name: 'notifications_mute', description: "Mute or unmute a notification key (within its service; a keyed mute requires service) or a whole type for the authenticated person: repeated sightings then never surface (or surface again). The person's identity comes from the authenticated request context, never from these arguments — a service token cannot mute for someone.", inputSchema: { type: 'object', properties: { operation: { type: 'string', enum: ['mute', 'unmute'] }, key: { type: 'string' }, type: { type: 'string' }, service: { type: 'string' } }, required: ['operation'], additionalProperties: false } },
];

function createNotificationsClient(client, { baseUrl } = {}) {
    const identity = createIdentityClient(client, { baseUrl });

    /** The recipient's Network user id from { userId } or a resolved { subjectId }; null = unknown subject. */
    async function recipientId({ subjectId, userId } = {}, verb) {
        // Exactly one selector (05:46): both would silently prefer userId and post to a
        // different person than the subject said. Refused before any resolve/request.
        if (subjectId != null && userId != null) throw new TypeError(`${verb}: pass exactly one of { subjectId } or { userId }, not both`);
        if (userId != null) return userId;
        if (!subjectId) throw new TypeError(`${verb}: pass exactly one of { subjectId } or { userId }`);
        const who = await identity.resolve({ subjectId });
        return (!who || who.deleted || who.network_user_id == null) ? null : who.network_user_id;
    }

    const internal = (path, json) => client.json({
        service: 'network', baseUrl, audience: 'openvibe.network',
        method: 'POST', path, json,
        // One attempt, as push(): an upsert retry would count as another sighting, and the caller owns
        // retries from its own queue.
        retries: 0, idempotencyKey: false,
    });

    async function push({ subjectId, userId, ...notification } = {}) {
        const id = await recipientId({ subjectId, userId }, 'push');
        if (id == null) return { sent: false, reason: 'unknown_subject' };
        // Network's push route keeps no idempotency record, so an automatic retry could notify twice: the caller owns
        // the retry (and its dedupe, e.g. one queued row per trigger), so this call is attempted once.
        const out = await internal('/internal/notifications/push', { ...notification, user_id: id });
        return { sent: true, skipped: Boolean(out && out.skipped) };
    }

    /** One keyed row per (recipient, key), updated in place (network.notification-upsert-request@1). */
    async function upsert({ subjectId, userId, key, ...notification } = {}) {
        if (!key) throw new TypeError('upsert: pass { key } (e.g. "stream-no-sound:alice")');
        const id = await recipientId({ subjectId, userId }, 'upsert');
        if (id == null) return { sent: false, reason: 'unknown_subject' };
        const out = await internal('/internal/notifications/upsert', { ...notification, key, user_id: id });
        if (out && out.skipped) return { sent: false, reason: out.skipped === 'muted' ? 'muted' : 'unavailable', ...(out.skipped === 'muted' ? { key } : {}) };
        return { sent: true, created: Boolean(out && out.created), notification: out && out.notification };
    }

    /** Settle one keyed row (state resolved, read; expires_at optionally fades it out later). */
    async function resolve({ subjectId, userId, key, expiresAt } = {}) {
        if (!key) throw new TypeError('resolve: pass { key }');
        const id = await recipientId({ subjectId, userId }, 'resolve');
        if (id == null) return { resolved: false, reason: 'unknown_subject' };
        try {
            const out = await internal('/internal/notifications/resolve', { key, user_id: id, ...(expiresAt ? { expires_at: expiresAt } : {}) });
            return { resolved: true, notification: out && out.notification };
        } catch (err) {
            if (isOpenVibeError(err) && err.status === 404) return { resolved: false, reason: 'not_found' };
            throw err;
        }
    }

    // The person's own "Don't remind me" (POST /api/notifications/mute|unmute): pass their user token
    // as { userToken } (or use a client carrying it). A principal-shaped token is refused up front;
    // Network's dock routes refuse one too. Server-side the mute row dedupes (ON CONFLICT DO NOTHING).
    const muteCall = (verb) => async ({ key, type, service, userToken } = {}) => {
        if (!key && !type) throw new TypeError(`${verb}: pass { key } or { type }`);
        if (key && !service) throw new TypeError(`${verb}: a keyed mute also needs { service } (the service the key belongs to)`);
        if (userToken != null) assertUserToken(userToken);
        return client.json({
            service: 'network', baseUrl, audience: 'openvibe.network',
            method: 'POST', path: `/api/notifications/${verb}`,
            json: { ...(key ? { key } : {}), ...(type ? { type: String(type) } : {}), ...(service ? { service: String(service) } : {}) },
            ...(userToken != null ? { token: userToken } : {}),
            retries: 0, idempotencyKey: false,
        });
    };

    const mute = muteCall('mute');
    const unmute = muteCall('unmute');

    /**
     * Callable MCP dispatch (M28 review): the same operations by their MCP tool names, so an MCP
     * server fronting a Network can answer tools/call from this client (no server-side /mcp on
     * Network yet). notifications_mute is typed: operation 'mute' | 'unmute', and the person's
     * identity comes from ctx.userToken, the authenticated request context OUTSIDE the tool
     * arguments (a bearer is never a tool argument; one smuggled in args is ignored). A
     * service-shaped token never reaches Network.
     */
    async function mcpCall(name, args = {}, ctx = {}) {
        switch (name) {
            case 'notifications_upsert': return upsert({ subjectId: args.subject_id, userId: args.user_id, key: args.key, type: args.type, title: args.title, message: args.message, url: args.url, category: args.category, priority: args.priority, icon: args.icon, service: args.service, state: args.state, severity: args.severity, actions: args.actions, expires_at: args.expires_at });
            case 'notifications_resolve': return resolve({ subjectId: args.subject_id, userId: args.user_id, key: args.key, expiresAt: args.expires_at });
            case 'notifications_mute': {
                if (args.operation !== 'mute' && args.operation !== 'unmute') throw new OpenVibeError({ code: 'notifications.tool_args', message: "notifications_mute: operation must be 'mute' or 'unmute'" });
                if (!ctx.userToken) throw new OpenVibeError({ code: 'notifications.user_token_required', message: "notifications_mute: the person's access token must come from the authenticated request context (ctx.userToken), not a tool argument" });
                return (args.operation === 'mute' ? mute : unmute)({ key: args.key, type: args.type, service: args.service, userToken: ctx.userToken });
            }
            default: throw new OpenVibeError({ code: 'notifications.tool_unknown', message: `unknown notifications tool: ${name}` });
        }
    }

    return { push, upsert, resolve, mute, unmute, mcpTools: MCP_TOOLS, mcpCall };
}

module.exports = { createNotificationsClient, MCP_TOOLS };
