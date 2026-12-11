'use strict';
/**
 * openvibe-sdk/standing — a person's standing across OpenVibe, and limits that grow with it (12-11).
 *
 * The owner: "a modular shared feature unified across sites … where you can detect someone and give them higher limits
 * basically, if they're a more active user … more OpenCoins, or they have Vibes, or they go live on openvibe.live … and
 * also other abuse prevention". OpenVibe.Network computes one level per person and signs it into their session token as
 * `stn` (Network server/identity/standing.js); this module reads it and scales a limit by it, so every site gives the
 * same people the same room.
 *
 *   0 Limited  ×0.5   a ban, or a sanction in the last 90 days
 *   1 New      ×1     under three days old, or an email not verified
 *   2 Member   ×2     verified, three days or more
 *   3 Regular  ×4     a month on OpenVibe, a streamer, has gone live, a passkey, Vibes or 1,000 OpenCoins held
 *   4 Trusted  ×8     OpenVibe staff, 20 go-lives, or 10 Vibes held
 *
 *   const { levelOf, factorOf, scale, LEVELS } = require('openvibe-sdk/standing');
 *   const max = scale(100 * MiB, levelOf(req), { max: 2 * GiB });   // a Regular: 400 MiB
 *
 * levelOf(req | claims) reads `stn` from req.user (SDK sign-in), req.auth, req.tokenClaims or plain claims; a token
 * without it is a New person (1). Nobody signed in, a service and an app have no standing: null, and scale() leaves
 * the base alone for them. openvibe-sdk/limits multiplies every signed-in person's rate limits by their factor.
 * Hard limits (disk guards, concurrency, anything that protects the host) stay outside it.
 */

const LEVELS = Object.freeze([
    Object.freeze({ level: 0, name: 'Limited', factor: 0.5 }),
    Object.freeze({ level: 1, name: 'New', factor: 1 }),
    Object.freeze({ level: 2, name: 'Member', factor: 2 }),
    Object.freeze({ level: 3, name: 'Regular', factor: 4 }),
    Object.freeze({ level: 4, name: 'Trusted', factor: 8 }),
]);

function clampLevel(v) {
    if (v == null || v === '' || typeof v === 'boolean') return null;   // Number(null) is 0: no level is not Limited
    const n = Number(v);
    if (!Number.isInteger(n)) return null;
    return Math.max(0, Math.min(4, n));
}

/** The person's level from a request or verified claims; null for nobody signed in, a service or an app. */
function levelOf(reqOrClaims) {
    if (!reqOrClaims || typeof reqOrClaims !== 'object') return null;
    const r = reqOrClaims;
    // A service or app token speaks for itself, not a person.
    if (r.principal && typeof r.principal.sub === 'string' && /^(svc|app):/.test(r.principal.sub) && !r.user) return null;
    for (const c of [r.user, r.auth, r.tokenClaims, r.claims, r]) {
        if (c && typeof c === 'object' && c.stn != null) {
            const l = clampLevel(c.stn);
            if (l != null) return l;
        }
    }
    const signedIn = (r.user && (r.user.subject_id || r.user.id != null || r.user.sub)) || (r.auth && r.auth.subject) || (typeof r.sub === 'string' && /^usr_/.test(r.sub));
    return signedIn ? 1 : null;
}

/** The multiplier for a level (1 when there is none). */
function factorOf(level) {
    const l = clampLevel(level);
    return l == null ? 1 : LEVELS[l].factor;
}

/** A limit scaled by a level, rounded down, at least `min` (1) and at most `max` (none). */
function scale(base, level, { min = 1, max = Infinity } = {}) {
    const b = Number(base);
    if (!Number.isFinite(b)) return base;
    const out = Math.floor(b * factorOf(level));
    return Math.max(Math.min(min, b), Math.min(max, out));
}

/** The level's name and factor, for a page that says it ("You're a Regular: four times the room"). */
function describe(level) {
    const l = clampLevel(level);
    return l == null ? null : { ...LEVELS[l] };
}

module.exports = { LEVELS, levelOf, factorOf, scale, describe };
