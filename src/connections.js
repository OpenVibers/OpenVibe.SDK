'use strict';
/**
 * openvibe-sdk/connections — a person's linked outside accounts on OpenVibe.Network (plan-restream-accounts-1220
 * B1): RobotStreamer robots, Twitch/Kick/YouTube channels and custom RTMP/SRT/WHIP endpoints behind one account
 * list, instead of every site keeping its own per-slot logins. Any number of accounts per platform (Network caps
 * at 50, adds rate-limited); the credential is write-only — a view answers has_secret, never the secret.
 *
 *   const connections = createConnectionsClient(createClient({ tokenProvider }));
 *   const { connections: mine } = await connections.list();                       // the caller's own
 *   const { connections: robots } = await connections.list({ platform: 'robotstreamer' });
 *   const { connection } = await connections.create({ platform: 'robotstreamer', account_id: 'rs-1', secret: '…' });
 *   await connections.update(connection.id, { label: 'Studio robot', state: 'linked' });
 *   await connections.remove(connection.id);
 *   const { grants } = await connections.grants.list();                            // who may use them, per platform
 *   await connections.grants.create({ site: 'live', platform: 'robotstreamer' });  // connections.use:robotstreamer
 *   await connections.grants.revoke('live', 'robotstreamer');
 *   const { connections: theirs } = await connections.forPerson('usr_…').list();   // a granted site acting for them
 *
 * A person's own token needs nothing else; a service names the person (X-OV-Subject) and Network answers 403
 * connections.grant_required unless that person granted the site connections.use:<platform>. Errors are
 * OpenVibeError: connections.exists (409), connections.limit (409), connections.not_found (404),
 * connections.grant_required (403), connections.rate_limited (429, Retry-After), …
 */
const enc = encodeURIComponent;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PLATFORM_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SITE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const STATES = ['linked', 'needs_sign_in', 'error', 'disabled'];

function createConnectionsClient(client, { baseUrl, subject } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createConnectionsClient: pass an openvibe-sdk/core client');
    if (subject != null && !SUBJECT_RE.test(String(subject))) throw new TypeError('createConnectionsClient: subject is a usr_ subject id');
    const at = { service: 'network', baseUrl, audience: 'openvibe.network' };
    // A service acting for a person names them (X-OV-Subject); a person's own token needs nothing.
    const headers = subject ? { 'X-OV-Subject': String(subject) } : undefined;
    const call = (opts) => client.json({ ...at, ...(headers ? { headers } : {}), ...opts });
    const platform = (v) => {
        if (typeof v !== 'string' || !PLATFORM_RE.test(v)) throw new TypeError(`connections: platform "${v}" is not a platform id`);
        return v;
    };
    const site = (v) => {
        if (typeof v !== 'string' || !SITE_RE.test(v)) throw new TypeError(`connections: site "${v}" is not a site id`);
        return v;
    };
    const id = (v) => {
        if (!Number.isSafeInteger(v) || v < 1) throw new TypeError(`connections: connection id must be a positive integer, got ${JSON.stringify(v)}`);
        return v;
    };
    const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));

    return {
        /** The caller's linked accounts (or, with forPerson, the granted ones), one platform or all: { connections }. */
        list: ({ platform: p, signal } = {}) => call({ path: '/api/v1/connections', query: p === undefined ? undefined : { platform: platform(p) }, signal }),
        /** Link an account: { platform, account_id, secret, label?, avatar?, scopes?, state? } → { connection } (201). */
        create: (fields = {}, { signal } = {}) => {
            const body = pick(fields, ['platform', 'account_id', 'label', 'avatar', 'scopes', 'state', 'secret']);
            platform(body.platform);
            if (typeof body.account_id !== 'string' || !body.account_id.trim()) throw new TypeError('connections.create: account_id is required');
            if (typeof body.secret !== 'string' || !body.secret) throw new TypeError('connections.create: secret is required (write-only: sent once, never read back)');
            if (body.state !== undefined && !STATES.includes(body.state)) throw new TypeError(`connections.create: state must be one of ${STATES.join(', ')}`);
            return call({ method: 'POST', path: '/api/v1/connections', json: body, idempotencyKey: false, signal });
        },
        /** Change a link in place: label, avatar, scopes, state, secret (replace) or clear_secret (drop it) → { connection }. */
        update: (connectionId, patch = {}, { signal } = {}) => {
            const body = pick(patch, ['label', 'avatar', 'scopes', 'state', 'secret', 'clear_secret']);
            if (!Object.keys(body).length) throw new TypeError('connections.update: patch at least one of label, avatar, scopes, state, secret, clear_secret');
            if (body.state !== undefined && body.state !== null && !STATES.includes(body.state)) throw new TypeError(`connections.update: state must be one of ${STATES.join(', ')}`);
            return call({ method: 'PATCH', path: `/api/v1/connections/${id(connectionId)}`, json: body, idempotencyKey: false, signal });
        },
        /** Unlink an account → { deleted: true, id }. */
        remove: (connectionId, { signal } = {}) => call({ method: 'DELETE', path: `/api/v1/connections/${id(connectionId)}`, signal }),
        grants: {
            /** The per-site grants on the caller's accounts: { grants } (each carries its connections.use:<platform> capability). */
            list: ({ signal } = {}) => call({ path: '/api/v1/connections/grants', signal }),
            /** Let a site use the caller's accounts on one platform → { grant } (201). */
            create: ({ site: s, platform: p } = {}, { signal } = {}) => call({ method: 'POST', path: '/api/v1/connections/grants', json: { site: site(s), platform: platform(p) }, idempotencyKey: false, signal }),
            /** Take a site's platform grant back → { revoked: true, site, platform, capability }. */
            revoke: (s, p, { signal } = {}) => call({ method: 'DELETE', path: `/api/v1/connections/grants/${enc(site(s))}/${enc(platform(p))}`, signal }),
        },
        /** The same client acting for one person (sends X-OV-Subject): for a site holding that person's grant. */
        forPerson: (s) => createConnectionsClient(client, { baseUrl, subject: s }),
    };
}

module.exports = { createConnectionsClient };
