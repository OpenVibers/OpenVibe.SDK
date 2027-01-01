'use strict';
/**
 * openvibe-sdk/connections — a person's linked outside accounts on OpenVibe.Network (plan-restream-accounts-1220
 * B1): channels on the places a person can connect (platforms.names('link')) and custom RTMP/SRT/WHIP endpoints behind one account
 * list, instead of every site keeping its own per-slot logins. Any number of accounts per platform (Network caps
 * at 50, adds rate-limited); the credential is write-only — a view answers has_secret, never the secret.
 *
 *   const connections = createConnectionsClient(createClient({ tokenProvider }));
 *   const { connections: mine } = await connections.list();                       // the caller's own
 *   const { connections: channels } = await connections.list({ platform: 'twitch' });
 *   const { connection } = await connections.create({ platform: 'twitch', account_id: 'my-channel', secret: '…' });
 *   await connections.update(connection.id, { label: 'Studio channel', state: 'linked' });
 *   await connections.remove(connection.id);
 *   const { grants } = await connections.grants.list();                            // who may use them, per platform
 *   await connections.grants.create({ site: 'live', platform: 'twitch' });  // connections.use:twitch
 *   await connections.grants.revoke('live', 'twitch');
 *   const { connections: theirs } = await connections.forPerson('usr_…').list();   // a granted site acting for them
 *
 * A person's own token needs nothing else; a service names the person (X-OV-Subject) and Network answers 403
 * connections.grant_required unless that person granted the site connections.use:<platform>. Errors are
 * OpenVibeError: connections.exists (409), connections.limit (409), connections.not_found (404),
 * connections.grant_required (403), connections.rate_limited (429, Retry-After), … A known place that cannot be
 * connected (its `link` is off, and it is not a server of your own) is refused here: connections.not_linkable.
 */
const { unverifiedClaims } = require('./auth/browser');
const { beforeSend, isCoreClient } = require('./core/client');
const { OpenVibeError } = require('./core/errors');
const platforms = require('./platforms');

const enc = encodeURIComponent;
const AUDIENCE = 'openvibe.network';
const SERVICE_CAP = 'network.connections.use';
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PLATFORM_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SITE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const STATES = ['linked', 'needs_sign_in', 'error', 'disabled'];
// What a connection can do right now (Network connections.linkStatusOf): every status carries the one plain
// next step a person or site should offer. Unrecognised stored states are unknown, never authorized.
const STATUSES = Object.freeze(['authorized', 'needs_sign_in', 'error', 'disabled', 'unconfigured', 'unknown']);
const NEXT_STEPS = Object.freeze({
    authorized: 'none', needs_sign_in: 'sign_in_again', error: 'sign_in_again', disabled: 'turn_on',
    unconfigured: 'wait_for_operator', unknown: 'sign_in_again',
});

function requiredSubject(value) {
    if (typeof value !== 'string' || !SUBJECT_RE.test(value)) throw new TypeError('connections: subject is a usr_ subject id');
    return value;
}

function requireServiceBearer(headers) {
    // This is an outbound credential selection guard. Network independently verifies the
    // signed service token and the person's active grant before acting on the request.
    const authorization = headers.get('authorization') || '';
    const claims = authorization.startsWith('Bearer ') ? unverifiedClaims(authorization.slice(7)) : null;
    const service = claims?.actor_type === 'service' && typeof claims.sub === 'string' &&
        claims.sub.startsWith('svc:') && SITE_RE.test(claims.sub.slice(4).toLowerCase());
    const audience = Array.isArray(claims?.aud) ? claims.aud.includes(AUDIENCE) : claims?.aud === AUDIENCE;
    const capabilities = Array.isArray(claims?.cap) ? claims.cap : [];
    const granted = capabilities.some((cap) =>
        typeof cap === 'string' && (cap === SERVICE_CAP || (cap.endsWith('.*') && SERVICE_CAP.startsWith(cap.slice(0, -1)))));
    if (!(service && audience && granted)) {
        throw new OpenVibeError({ status: 403, code: 'connections.service_capability', message: `forPerson requires a Network service token with ${SERVICE_CAP}` });
    }
}

function stampConnection(c) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return c;
    const status = STATUSES.includes(c.status) ? c.status : 'unknown';
    const next_step = Object.values(NEXT_STEPS).includes(c.next_step) ? c.next_step : NEXT_STEPS[status];
    return { ...c, status, next_step };
}
function stampConnections(body) {
    if (body && Array.isArray(body.connections)) return { ...body, connections: body.connections.map(stampConnection) };
    if (body && body.connection && typeof body.connection === 'object') return { ...body, connection: stampConnection(body.connection) };
    return body;
}

function createConnectionsClient(client, { baseUrl, subject } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createConnectionsClient: pass an openvibe-sdk/core client');
    const core = isCoreClient(client);
    const delegated = subject !== undefined;
    if (delegated) {
        requiredSubject(subject);
        if (!core) throw new TypeError('connections.forPerson: pass a client created by openvibe-sdk/core');
    }
    const at = { service: 'network', baseUrl, audience: AUDIENCE };
    const call = (opts, onSend) => client.json({
        ...at, ...opts,
        ...(delegated ? {
            headers: { 'X-OV-Subject': subject },
            credentials: 'omit', stripHeaders: ['cookie'], redirect: 'error',
        } : {}),
        ...(delegated || onSend ? {
            [beforeSend](headers) {
                if (delegated) requireServiceBearer(headers);
                if (onSend) onSend();
            },
        } : {}),
    });
    const personOnly = () => {
        if (delegated) {
            throw new OpenVibeError({ status: 403, code: 'connections.grants_person_only', message: 'only the person can manage site grants' });
        }
    };
    const uncertain = (cause) => new OpenVibeError({
        code: 'connections.outcome_unknown', status: cause?.status,
        message: 'Network did not confirm the operation. Read the current state before deciding whether to retry.',
        requestId: cause?.requestId, traceId: cause?.traceId, cause,
    });
    async function deleteOnce(path, signal, confirmed) {
        let sent = !core;
        let response;
        try {
            response = await call({ method: 'DELETE', path, signal, retries: 0, idempotencyKey: false }, () => { sent = true; });
        } catch (err) {
            const status = err?.status;
            // A JSON-only adapter cannot say whether an error without an HTTP status happened before or after the write.
            if (sent && (status >= 500 || status === 408 ||
                (!core && !(Number.isInteger(status) && status >= 400 && status < 500)) ||
                ['sdk.aborted', 'sdk.deadline_exceeded', 'sdk.network_error', 'sdk.timeout'].includes(err?.code))) {
                throw uncertain(err);
            }
            throw err;
        }
        if (!confirmed(response)) throw uncertain();
        return response;
    }
    const platform = (v) => {
        if (typeof v !== 'string' || !PLATFORM_RE.test(v)) throw new TypeError(`connections: platform "${v}" is not a platform id`);
        return v;
    };
    // Linking is for a place a person can connect (its `link` in openvibe-sdk/platforms) or a server of their own;
    // a place the list does not know yet is left to Network.
    const linkable = (v) => {
        const place = platforms.get(platform(v));
        if (place && !place.can.link && place.kind !== 'own') {
            throw new OpenVibeError({ code: 'connections.not_linkable', message: `connections: ${place.name} accounts cannot be connected to OpenVibe; ${platforms.names('link')} can` });
        }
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
        list: ({ platform: p, signal } = {}) => call({ path: '/api/v1/connections', query: p === undefined ? undefined : { platform: platform(p) }, signal }).then(stampConnections),
        /** Link an account: { platform, account_id, secret, label?, avatar?, scopes?, state? } → { connection } (201). */
        create: (fields = {}, { signal } = {}) => {
            const body = pick(fields, ['platform', 'account_id', 'label', 'avatar', 'scopes', 'state', 'secret']);
            linkable(body.platform);
            const accountId = body.account_id;
            if (!(typeof accountId === 'string' && accountId.trim()) &&
                !(Number.isSafeInteger(accountId) && !Object.is(accountId, -0))) {
                throw new TypeError('connections.create: account_id must be a string or safe integer');
            }
            if (typeof body.secret !== 'string' || !body.secret) throw new TypeError('connections.create: secret is required (write-only: sent once, never read back)');
            if (body.state != null && !STATES.includes(body.state)) throw new TypeError(`connections.create: state must be one of ${STATES.join(', ')}`);
            return call({ method: 'POST', path: '/api/v1/connections', json: body, idempotencyKey: false, signal }).then(stampConnections);
        },
        /** Change a link in place: label, avatar, scopes, state, secret (replace) or clear_secret (drop it) → { connection }. */
        update: (connectionId, patch = {}, { signal } = {}) => {
            const body = pick(patch, ['label', 'avatar', 'scopes', 'state', 'secret', 'clear_secret']);
            if (!Object.keys(body).length) throw new TypeError('connections.update: patch at least one of label, avatar, scopes, state, secret, clear_secret');
            if (body.state !== undefined && body.state !== null && !STATES.includes(body.state)) throw new TypeError(`connections.update: state must be one of ${STATES.join(', ')}`);
            return call({ method: 'PATCH', path: `/api/v1/connections/${id(connectionId)}`, json: body, idempotencyKey: false, signal }).then(stampConnections);
        },
        /** Unlink an account → { deleted: true, id }. */
        remove: (connectionId, { signal } = {}) => {
            const target = id(connectionId);
            return deleteOnce(`/api/v1/connections/${target}`, signal, (body) => body?.deleted === true && body.id === target);
        },
        grants: {
            /** The per-site grants on the caller's accounts: { grants } (each carries its connections.use:<platform> capability). */
            list: ({ signal } = {}) => {
                personOnly();
                return call({ path: '/api/v1/connections/grants', signal });
            },
            /** Let a site use the caller's accounts on one platform → { grant } (201). */
            create: ({ site: s, platform: p } = {}, { signal } = {}) => {
                personOnly();
                return call({ method: 'POST', path: '/api/v1/connections/grants', json: { site: site(s), platform: linkable(p) }, idempotencyKey: false, signal });
            },
            /** Take a site's platform grant back → { revoked: true, site, platform, capability }. */
            revoke: (s, p, { signal } = {}) => {
                personOnly();
                const siteId = site(s);
                const platformId = platform(p);
                return deleteOnce(`/api/v1/connections/grants/${enc(siteId)}/${enc(platformId)}`, signal,
                    (body) => body?.revoked === true && body.site === siteId && body.platform === platformId);
            },
        },
        /** The same client acting for one person (sends X-OV-Subject): for a site holding that person's grant. */
        forPerson: (s) => createConnectionsClient(client, { baseUrl, subject: requiredSubject(s) }),
    };
}

module.exports = { createConnectionsClient, STATUSES, NEXT_STEPS };
