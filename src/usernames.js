'use strict';
/** Network owns names. Syntax checks and availability are hints, never grants of ownership. */
const { OpenVibeError, isOpenVibeError } = require('./core/errors');

// Same bounded ASCII envelope as openvibe-contracts/usernames, without a runtime Ajv dependency.
// Test parity against the shared module as soon as that release is pinned.
const NAME = /^[a-zA-Z0-9_]+$/;
const DEFAULTS = Object.freeze({ min_length: 3, max_length: 24 });
function normalizeUsername(input, policy = DEFAULTS) {
    const { min_length: min, max_length: max } = policy || {};
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 3 || max < min || max > 24) return null;
    return typeof input === 'string' && input.length >= min && input.length <= max && NAME.test(input)
        ? input.toLowerCase() : null;
}

function displayUsername(username, preferred) {
    return typeof username === 'string' && NAME.test(username) && typeof preferred === 'string' &&
        NAME.test(preferred) && preferred.toLowerCase() === username.toLowerCase() ? preferred : username;
}

const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
function subjectId(value) {
    if (typeof value !== 'string' || !SUBJECT.test(value)) throw new TypeError('invalid Network user subject_id');
    return value;
}
function canonical(input) {
    const name = normalizeUsername(input);
    if (!name) throw new TypeError('invalid username');
    return name;
}

/** Use a subject for persistent references. Never silently substitute a handle for an invalid subject. */
function profilePath({ subject_id, username } = {}) {
    if (subject_id !== undefined) return '/u/' + subjectId(subject_id);
    return '/@' + canonical(username);
}

function validVersion(v) { return Number.isSafeInteger(v) && v > 0; }
function badResponse() {
    throw new OpenVibeError({ code: 'sdk.bad_response', message: 'Network returned an invalid username response' });
}
function checkPair(obj, name) {
    if (!obj || typeof obj.subject_id !== 'string' || !SUBJECT.test(obj.subject_id) || !validVersion(obj.identity_version) ||
        !name || normalizeUsername(name) !== name || normalizeUsername(obj.display_name) !== name) badResponse();
}
function policyOf(p) {
    if (!p || ![p.cooldown_days, p.recovery_days, p.reservation_days, p.min_length, p.max_length]
        .every(n => Number.isSafeInteger(n) && n >= 0) || p.min_length < 3 || p.max_length > 24 || p.max_length < p.min_length) badResponse();
    const { cooldown_days, recovery_days, reservation_days, min_length, max_length } = p;
    return { cooldown_days, recovery_days, reservation_days, min_length, max_length };
}
function utc(iso) { return typeof iso === 'string' && iso.endsWith('Z') && Number.isFinite(Date.parse(iso)); }
function reservation(r, indefinite) {
    if (!r || !normalizeUsername(r.username) || !(utc(r.expires_at) || (indefinite && r.expires_at === null))) badResponse();
    return { username: r.username, expires_at: r.expires_at };
}
function statusOf(s, guard) {
    checkPair(s, s?.username);
    if ((guard && (guard.subject_id !== s.subject_id || s.identity_version < guard.identity_version)) ||
        typeof s.enabled !== 'boolean' || typeof s.can_change !== 'boolean' || !utc(s.server_now) ||
        !(s.next_change_at === null || utc(s.next_change_at)) || !Array.isArray(s.reservations)) badResponse();
    const { subject_id, identity_version, username, display_name, enabled, can_change, server_now, next_change_at } = s;
    return { subject_id, identity_version, username, display_name, enabled, can_change, server_now, next_change_at,
        policy: policyOf(s.policy), recovery: s.recovery === null ? null : reservation(s.recovery, false),
        reservations: s.reservations.map(r => reservation(r, true)), ...(s.replayed === true ? { replayed: true } : {}) };
}

/** The core client needs a person's Network session or token, NOT service/delegated credentials.
 * Write guards come from status(); keep the key and spelling stable on an explicit retry. No generic
 * mutation retry, extra idempotency header or implicit confirmation. Network rechecks every guard.
 */
function createUsernameClient(client, { baseUrl } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createUsernameClient: pass an SDK core client');
    const path = '/api/auth/username';
    const call = (options, signal) => client.json({ service: 'network', audience: 'openvibe.network',
        baseUrl, signal, retries: 0, credentials: 'same-origin', ...options });
    const publicRead = { auth: false, credentials: 'omit' };

    function write(input, recovery, { signal } = {}) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('missing username write guards');
        const { subject_id, identity_version, idempotency_key, username, confirm } = input;
        const allowed = ['subject_id', 'identity_version', 'idempotency_key', 'confirm'];
        if (!recovery) allowed.push('username');
        if (Object.keys(input).some(k => !allowed.includes(k))) throw new TypeError('unexpected username field');
        subjectId(subject_id);
        if (!validVersion(identity_version)) throw new TypeError('invalid identity_version');
        if (typeof idempotency_key !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(idempotency_key)) throw new TypeError('invalid idempotency_key');
        if ((recovery || confirm !== undefined) && confirm !== true) throw new TypeError('confirmation required');
        if (!recovery) canonical(username);
        const json = { subject_id, identity_version, idempotency_key, ...(recovery ? {} : { username }), ...(confirm ? { confirm } : {}) };
        return call({ path: path + (recovery ? '/recover' : ''), method: 'POST', json, idempotencyKey: false }, signal)
            .then(status => statusOf(status, json));
    }
    return {
        policy: ({ signal } = {}) => call({ ...publicRead, path: path + '/policy' }, signal).then(policyOf),
        status: ({ signal } = {}) => call({ path }, signal).then(s => statusOf(s)),
        availability(username, { signal } = {}) {
            canonical(username);
            return call({ path: path + '/availability', query: { username } }, signal).then(result => {
                if (!result || typeof result.available !== 'boolean' || !['noop', 'capitalization', 'rename', 'recovery'].includes(result.kind)) badResponse();
                const { available, kind, error } = result;
                return { available, kind, ...(typeof error === 'string' ? { error } : {}) };
            });
        },
        change: (input, options) => write(input, false, options),
        recover: (input, options) => write(input, true, options),
        async resolve(name, { signal } = {}) {
            const requested = canonical(name);
            let result;
            try {
                result = await call({ ...publicRead, path: '/api/v1/users/names/' + requested }, signal);
            } catch (err) {
                if (isOpenVibeError(err) && err.status === 404) return null;
                throw err;
            }
            // Never carry a legacy server's previous_names/history across this boundary.
            checkPair(result, result?.current);
            const { subject_id, identity_version, current, display_name, network_id, renamed } = result;
            if (!validVersion(network_id) || renamed !== (requested !== current)) badResponse();
            return { subject_id, identity_version, current, display_name, network_id, renamed };
        },
    };
}

module.exports = { createUsernameClient, normalizeUsername, displayUsername, profilePath };
