'use strict';
// openvibe-sdk/standing (12-11; the owner: give more active people higher limits, unified across sites, with abuse
// prevention): the level from a session token's `stn`, a limit scaled by it, and the actor limiter using it.
const assert = require('assert');
const { LEVELS, levelOf, factorOf, scale, describe } = require('../src/standing');
const { createActorLimiter } = require('../src/limits');

assert.deepStrictEqual(LEVELS.map((l) => [l.level, l.name, l.factor]), [[0, 'Limited', 0.5], [1, 'New', 1], [2, 'Member', 2], [3, 'Regular', 4], [4, 'Trusted', 8]]);

// Where a verified token lands: SDK sign-in (req.user), req.auth, req.tokenClaims, plain claims.
assert.strictEqual(levelOf({ user: { subject_id: 'usr_x', stn: 3 } }), 3);
assert.strictEqual(levelOf({ auth: { subject: 'usr_x', stn: 4 } }), 4);
assert.strictEqual(levelOf({ tokenClaims: { stn: 0 } }), 0);
assert.strictEqual(levelOf({ sub: 'usr_01KKT9AC60KM7CRTB3WN1Z8P56', stn: 2 }), 2);
assert.strictEqual(levelOf({ user: { subject_id: 'usr_x', stn: 9 } }), 4, 'clamped');
assert.strictEqual(levelOf({ user: { subject_id: 'usr_x' } }), 1, 'a token from before standing: New');
assert.strictEqual(levelOf({}), null, 'nobody signed in');
assert.strictEqual(levelOf({ principal: { sub: 'svc:live' } }), null, 'a service has no standing');
assert.strictEqual(levelOf(null), null);

assert.strictEqual(factorOf(null), 1);
assert.strictEqual(factorOf(3), 4);
assert.strictEqual(scale(100, 3), 400);
assert.strictEqual(scale(100, 0), 50, 'a sanctioned account gets half');
assert.strictEqual(scale(1, 0), 1, 'never below 1 from a positive base');
assert.strictEqual(scale(0, 4), 0, 'a zero stays zero');
assert.strictEqual(scale(100, 4, { max: 500 }), 500, 'capped');
assert.strictEqual(scale(100, null), 100, 'no standing: the base');
assert.deepStrictEqual(describe(2), { level: 2, name: 'Member', factor: 2 });

// The limiter: a Regular gets four times the base; Limited half; a service and an address the base; off when asked.
let t = 1_700_000_000_000;
const limit = createActorLimiter({ limits: { minute: 2 }, now: () => t });
const run = (mw, req, n) => {
    let ok = 0;
    for (let i = 0; i < n; i++) {
        const res = { statusCode: 200, setHeader() {}, end() {} };
        mw(req, res, () => { ok++; });
    }
    return ok;
};
const route = limit('space.deploy');
assert.strictEqual(run(route, { user: { subject_id: 'usr_regular', stn: 3 } }, 20), 8, 'Regular: 2 × 4');
assert.strictEqual(run(route, { user: { subject_id: 'usr_trusted', stn: 4 } }, 20), 16, 'Trusted: 2 × 8');
assert.strictEqual(run(route, { user: { subject_id: 'usr_limited', stn: 0 } }, 20), 1, 'Limited: 2 × 0.5');
assert.strictEqual(run(route, { user: { subject_id: 'usr_old' } }, 20), 2, 'no claim: the base');
assert.strictEqual(run(route, { principal: { sub: 'svc:powerchat' }, user: { subject_id: 'usr_x', stn: 4 } }, 20), 2, 'a service token: the base');
assert.strictEqual(run(route, { ip: '203.0.113.9' }, 20), 2, 'an address: the base');
const plain = createActorLimiter({ limits: { minute: 2 }, now: () => t, standing: false })('space.deploy');
assert.strictEqual(run(plain, { user: { subject_id: 'usr_regular2', stn: 3 } }, 20), 2, 'standing: false');
t += 61_000;
assert.strictEqual(run(route, { user: { subject_id: 'usr_regular', stn: 3 } }, 20), 8, 'a new minute');

console.log('standing: levels from the token, limits that grow with them');
