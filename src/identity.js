'use strict';
/**
 * openvibe-sdk/identity (server): canonical subject resolution on OpenVibe.Network.
 * Needs a service token with identity.subject.resolve (audience openvibe.network). The routes are
 * under /internal, which the Network serves on its host-internal address: pass that as baseUrl
 * (or baseUrls.network) when calling from the same host.
 *
 *   GET  /internal/identity/resolve?subject_id=usr_…  |  ?system=live&type=user&id=123
 *   POST /internal/identity/resolve-batch { subject_ids } | { system, type, ids }   (<= 500 per call)
 */
const { OpenVibeError, isOpenVibeError } = require('./core/errors');
const { displayUsername } = require('./usernames');
const { createUsernameConsumer } = require('./username-consumer');

function projection(value, subjectId) {
    if (value === null) return null;
    if (!value?.subject?.id || (subjectId && value.subject.id !== subjectId)) {
        throw new OpenVibeError({ code: 'sdk.bad_response', message: 'Network returned a mismatched subject' });
    }
    if (value.subject.type !== 'user' || !('display_name' in value)) return value;
    return { ...value, display_name: displayUsername(value.username, value.display_name) };
}

/** Manage the authenticated person's private, verified email addresses on Network. */
function createAccountEmailsClient({ networkUrl = 'https://openvibe.network', getToken, fetchImpl = globalThis.fetch } = {}) {
    if (typeof getToken !== 'function') throw new TypeError('createAccountEmailsClient: getToken must be a function');
    if (typeof fetchImpl !== 'function') throw new TypeError('createAccountEmailsClient: fetch is not available');
    const base = String(networkUrl || '').replace(/\/+$/, '');
    if (!base) throw new TypeError('createAccountEmailsClient: networkUrl is required');
    async function request(path, { method = 'GET', body } = {}) {
        const token = await getToken();
        if (!token) throw new TypeError('createAccountEmailsClient: getToken returned no token');
        const response = await fetchImpl(`${base}/api/v1/me/emails${path}`, {
            method,
            headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
            const error = new Error(data && (data.detail || data.error) || `Network email request failed (${response.status})`);
            error.status = response.status;
            error.code = data && (data.code || data.error);
            throw error;
        }
        return data;
    }
    return {
        list: () => request(''),
        add: (email) => request('', { method: 'POST', body: { email } }),
        verify: (id) => request(`/${encodeURIComponent(String(id))}/verify`, { method: 'POST' }),
        remove: (id) => request(`/${encodeURIComponent(String(id))}`, { method: 'DELETE' }),
        makePrimary: (id) => request(`/${encodeURIComponent(String(id))}/primary`, { method: 'POST' }),
    };
}

const BATCH = 500;

/**
 * Who is looking (plan §Z.2, 11-13): Network's GET /api/v1/viewer, the same model the shared navbar gives a page as
 * OV.viewer() (without the page's visit and device).
 *
 *   const v = createViewerClient({ getToken: async () => token });   // a person's Network token, or nothing
 *   await v.viewer()   // → { signedIn, rank: 'guest'|'member'|'streamer'|'mod'|'admin', staff, owner, id, username }
 *
 * No token is a guest, answered without a call. A token Network refuses throws (status 401), so the caller can sign the
 * person in again rather than treat them as a guest.
 */
const GUEST = Object.freeze({ signedIn: false, rank: 'guest', staff: false, owner: false, id: null, username: null });
function createViewerClient({ networkUrl = 'https://openvibe.network', getToken = null, fetchImpl = globalThis.fetch } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('createViewerClient: fetch is not available');
    const base = String(networkUrl || '').replace(/\/+$/, '');
    if (!base) throw new TypeError('createViewerClient: networkUrl is required');
    async function viewer() {
        const token = typeof getToken === 'function' ? await getToken() : null;
        if (!token) return { ...GUEST };
        const res = await fetchImpl(`${base}/api/v1/viewer`, { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } });
        if (!res.ok) {
            const err = new Error(res.status === 401 ? 'viewer: the token was refused (sign in again)' : `viewer: HTTP ${res.status}`);
            err.status = res.status;
            throw err;
        }
        const body = await res.json();
        const v = body && body.viewer;
        if (!v || typeof v !== 'object') throw new Error('viewer: the answer carried no viewer');
        return { signedIn: !!v.signedIn, rank: String(v.rank || 'guest'), staff: !!v.staff, owner: !!v.owner, id: v.id || null, username: v.username || null };
    }
    return { viewer };
}

function createIdentityClient(client, { baseUrl } = {}) {
    const call = (opts) => client.json({ service: 'network', baseUrl, audience: 'openvibe.network', ...opts });

    /**
     * resolve({ subjectId }) | resolve({ system, type = 'user', id })
     *   -> { subject, network_user_id?, username, display_name, avatar_url, banned, legacy?… } | null
     */
    async function resolve(input = {}) {
        const query = input.subjectId ? { subject_id: input.subjectId }
            : { system: input.system, type: input.type || 'user', id: input.id != null ? String(input.id) : undefined };
        if (!query.subject_id && !(query.system && query.id)) throw new TypeError('resolve: pass { subjectId } or { system, id }');
        try {
            return projection(await call({ path: '/internal/identity/resolve', query }), input.subjectId);
        } catch (err) {
            if (isOpenVibeError(err) && err.status === 404 && err.code === 'identity.subject_not_found') return null;
            throw err;
        }
    }

    /**
     * resolveBatch({ subjectIds }) | resolveBatch({ system, type = 'user', ids })
     *   -> { <id>: projection | null }  (any length; split into calls of 500)
     */
    async function resolveBatch(input = {}) {
        const list = input.subjectIds || input.ids;
        if (!Array.isArray(list)) throw new TypeError('resolveBatch: pass { subjectIds } or { system, ids }');
        if (!input.subjectIds && !input.system) throw new TypeError('resolveBatch: system is required with ids');
        const results = {};
        const unique = [...new Set(list.map(String))];
        for (let i = 0; i < unique.length; i += BATCH) {
            const chunk = unique.slice(i, i + BATCH);
            const json = input.subjectIds ? { subject_ids: chunk } : { system: input.system, type: input.type || 'user', ids: chunk };
            const out = await call({ method: 'POST', path: '/internal/identity/resolve-batch', json, idempotent: true });
            for (const id of chunk) {
                if (!out?.results || !Object.hasOwn(out.results, id)) {
                    throw new OpenVibeError({ code: 'sdk.bad_response', message: 'Incomplete Network identity batch' });
                }
                const value = projection(out.results[id], input.subjectIds ? id : null);
                Object.defineProperty(results, id, { value, enumerable: true, configurable: true, writable: true });
            }
        }
        return results;
    }

    /** True only when the supplied email is verified for the supplied Network user subject. */
    async function isEmailVerified({ subject, email } = {}) {
        if (typeof subject !== 'string' || !subject || typeof email !== 'string' || !email) throw new TypeError('isEmailVerified: subject and email are required');
        const result = await call({ method: 'POST', path: '/api/v1/identity/emails/verified-check', json: { subject, email }, idempotent: true });
        return result?.verified === true;
    }

    return { resolve, resolveBatch, isEmailVerified };
}

module.exports = { createUsernameConsumer, createIdentityClient, createAccountEmailsClient, createViewerClient };
