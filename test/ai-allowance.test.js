'use strict';
/**
 * ai.allowance.mine(): the person's own OpenVibe AI allowance today, from GET /api/v1/me/allowance. Each call sends
 * the token it is given, answers only the allowance's own fields (no balance), answers null only when AI says it does
 * not know, and throws on a refusal, an outage, a late answer or an answer that is not an allowance.
 */
const assert = require('node:assert/strict');
const { stubServer, send, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createAiClient } = require('../src/ai');
const { fits } = require('../src/agents/roads');

const RESETS = '2026-12-25T00:00:00.000Z';
// What the stub answers for each person's token; a service token is refused, as OpenVibe.AI does.
const PEOPLE = {
    'tok-dana': { tier: 'regular', unlimited: false, tokens: 50000, used: 12000, left: 38000, resets_at: RESETS, vibes_balance: 900, credits_usd: 4.5, subject: 'usr_dana' },
    'tok-eli': { tier: 'new', unlimited: false, tokens: 20000, used: 20000, left: 0, resets_at: RESETS },
    'tok-staff': { tier: 'staff', unlimited: true, tokens: 0, used: 300, left: null, resets_at: RESETS },
};

async function aiStub(answer) {
    return stubServer(async (req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname !== '/api/v1/me/allowance' || req.method !== 'GET') return send(res, 404, { code: 'not_found' });
        const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
        if (answer) return answer(tok, res);
        if (!tok) return send(res, 401, { code: 'auth.required' });
        if (!PEOPLE[tok]) return send(res, 403, { code: 'auth.person_required' });
        if (tok === 'tok-dana') await new Promise((r) => setTimeout(r, 40));     // the first asked answers last
        return send(res, 200, { allowance: PEOPLE[tok] });
    });
}

const aiFor = (srv, extra = {}) => createAiClient(createClient({ baseUrls: { ai: srv.url }, getToken: () => 'svc-space', retries: 0, ...extra }));

run([
    ['a person reads only their own allowance, with no balance or credit field', async () => {
        const srv = await aiStub();
        const a = await aiFor(srv).allowance.mine({ userToken: 'tok-dana' });
        assert.deepEqual(a, { tier: 'regular', unlimited: false, tokens: 50000, used: 12000, left: 38000, resets_at: RESETS });
        assert.equal(srv.requests[0].headers.authorization, 'Bearer tok-dana', 'the person\'s own token, not the service token');
        assert.equal(srv.requests[0].url, '/api/v1/me/allowance', 'no subject is sent');
        assert.equal(fits(a, 10000).ok, true, 'roads.fits reads it as it is');
        await srv.close();
    }],
    ['two people asking at once each get their own number (nothing is shared or cached)', async () => {
        const srv = await aiStub();
        const ai = aiFor(srv);
        const [dana, eli] = await Promise.all([ai.allowance.mine({ userToken: 'tok-dana' }), ai.allowance.mine({ userToken: 'tok-eli' })]);
        assert.equal(dana.left, 38000);
        assert.equal(eli.left, 0);
        assert.equal(fits(eli, 1).ok, false, 'used up is used up');
        const again = await ai.allowance.mine({ userToken: 'tok-eli' });
        assert.equal(again.left, 0, 'a switched account reads its own, not the last one');
        assert.equal(srv.requests.length, 3);
        await srv.close();
    }],
    ['unlimited answers left null; unknown answers null', async () => {
        const srv = await aiStub();
        const staff = await aiFor(srv).allowance.mine({ userToken: 'tok-staff' });
        assert.equal(staff.unlimited, true);
        assert.equal(staff.left, null);
        await srv.close();
        const off = await aiStub((tok, res) => send(res, 200, { allowance: null }));
        assert.equal(await aiFor(off).allowance.mine({ userToken: 'tok-dana' }), null);
        await off.close();
    }],
    ['a refusal, an outage, a late answer or a broken answer throws instead of reading as none left', async () => {
        const srv = await aiStub();
        await assert.rejects(aiFor(srv).allowance.mine(), (e) => e.status === 403, 'a service token is refused, not answered 0');
        await assert.rejects(aiFor(srv).allowance.mine({ userToken: '' }), (e) => e.status === 401);
        await srv.close();
        const cases = [
            [(tok, res) => send(res, 500, { code: 'ai.down' }), (e) => e.status === 500],
            [(tok, res) => send(res, 200, {}), (e) => e.code === 'ai.allowance_invalid'],
            [(tok, res) => send(res, 200, { allowance: 'lots' }), (e) => e.code === 'ai.allowance_invalid'],
            [(tok, res) => send(res, 200, { allowance: { tier: 'regular', unlimited: false, tokens: 50000, used: 3 } }), (e) => e.code === 'ai.allowance_invalid'],
            [(tok, res) => send(res, 200, { allowance: { tier: 'regular', tokens: 50000, left: 'many' } }), (e) => e.code === 'ai.allowance_invalid'],
            [(tok, res) => send(res, 200, { allowance: { tier: 'regular', unlimited: false, tokens: 50000, used: 0, left: -5 } }), (e) => e.code === 'ai.allowance_invalid'],
        ];
        for (const [answer, is] of cases) {
            const s = await aiStub(answer);
            await assert.rejects(aiFor(s).allowance.mine({ userToken: 'tok-dana' }), is);
            await s.close();
        }
        const late = await aiStub(async (tok, res) => { await new Promise((r) => setTimeout(r, 300)); send(res, 200, { allowance: PEOPLE['tok-dana'] }); });
        await assert.rejects(aiFor(late).allowance.mine({ userToken: 'tok-dana', timeoutMs: 50 }), (e) => /timeout|deadline/.test(e.code));
        const stop = new AbortController();
        const asked = aiFor(late).allowance.mine({ userToken: 'tok-dana', signal: stop.signal });
        stop.abort();
        await assert.rejects(asked, (e) => e.code === 'sdk.aborted');
        await late.close();
    }],
    ['left never shows more than the day\'s tokens', async () => {
        const srv = await aiStub((tok, res) => send(res, 200, { allowance: { tier: 'regular', unlimited: false, tokens: 100, used: 0, left: 5000, resets_at: 'soon' } }));
        const a = await aiFor(srv).allowance.mine({ userToken: 'tok-dana' });
        assert.equal(a.left, 100);
        assert.equal(a.resets_at, null, 'a reset time that is not a date is not shown');
        await srv.close();
    }],
]);
