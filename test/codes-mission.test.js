'use strict';
// openvibe-sdk/codes: codes.mission() reads Codes' GET /api/v1/me/mission through a real core client against a local
// stub, and never lets an unknown or failed part read as ready (plan new 189).
const assert = require('assert');
const http = require('http');
const { createClient } = require('../src/core');
const { createCodesClient } = require('../src/codes');

// The shape Codes' missionJson answers (OpenVibe.Codes server/http/mission-page.js), seeded like its own test.
const seeded = (over = {}) => ({
    verdict: { state: 'needs_you', word: 'Needs you', why: '1 decision waits for you.' },
    agents: { read: true, total: 2, room: 1, sign_in: 1, unverified: 0 },
    machines: { read: true, total: 1, fresh: 1, newest_report_at: '2026-12-24T10:00:00.000Z', oldest_report_at: '2026-12-24T10:00:00.000Z', fresh_within_minutes: 10 },
    decisions: { read: true, waiting: 1 },
    orchestrator: { id: 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3', state: 'running', outcome: null, created_at: '2026-12-24T09:00:00.000Z', url: 'https://openvibe.codes/tasks/tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3' },
    work: { running: 1, queued: 1, done: 3, failed: 0 },
    last_24h: { runs: 4, attempts: 5, minutes: 15, tokens: 4321 },
    read_at: '2026-12-24T10:05:00.000Z',
    url: 'https://openvibe.codes/mission',
    ...over,
});
const ready = () => seeded({ verdict: { state: 'ready', word: 'Ready', why: 'Your agents have room and nothing waits for you.' }, decisions: { read: true, waiting: 0 } });

(async () => {
    const seen = [];
    let answer = { status: 200, body: seeded() };
    let delayMs = 0;
    const server = http.createServer((req, res) => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null });
        const { status, body } = answer;
        setTimeout(() => {
            if (res.destroyed) return;
            res.writeHead(status, { 'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json' });
            res.end(JSON.stringify(body));
        }, delayMs);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const codes = createCodesClient(createClient({ baseUrls: { codes: base }, token: 'person-token' }));
    const refused = async (code, re) => {
        await assert.rejects(codes.mission(), (err) => {
            assert.strictEqual(err.code, code);
            if (re) assert.match(err.message, re);
            return true;
        });
    };
    try {
        // The person's own status, as Codes sends it, with their own token.
        assert.deepStrictEqual(await codes.mission(), seeded());
        assert.deepStrictEqual(seen.at(-1), { method: 'GET', url: '/api/v1/me/mission', auth: 'Bearer person-token' });
        answer = { status: 200, body: ready() };
        assert.strictEqual((await codes.mission()).verdict.state, 'ready', 'a whole ready answer stays ready');

        // The switch off (404) and someone else's or no token (401) are errors, never an empty status.
        answer = { status: 404, body: { type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' } };
        await assert.rejects(codes.mission(), (err) => err.status === 404);
        answer = { status: 401, body: { type: 'about:blank', title: 'Unauthorized', status: 401, code: 'auth.required' } };
        await assert.rejects(codes.mission(), (err) => err.status === 401 && err.code === 'auth.required');

        // A part Codes could not read stays unknown, and a part without its counts is unknown too: never zero.
        answer = { status: 200, body: seeded({ verdict: { state: 'not_ready', word: 'Not ready', why: 'Codes could not read your agents.' }, agents: { read: false }, machines: { read: false } }) };
        const unread = await codes.mission();
        assert.deepStrictEqual([unread.agents, unread.machines], [{ read: false }, { read: false }]);
        answer = { status: 200, body: seeded({ agents: { read: true, total: 2, room: null, sign_in: 1, unverified: 0 }, decisions: { read: true } }) };
        const partial = await codes.mission();
        assert.deepStrictEqual(partial.agents, { read: false }, 'room: null is not zero agents with room');
        assert.deepStrictEqual(partial.decisions, { read: false }, 'no waiting count is not zero decisions');
        assert.strictEqual(partial.verdict.state, 'needs_you');

        // Ready while a part is unread or unknown contradicts itself: refused, never shown as ready.
        answer = { status: 200, body: { ...ready(), decisions: { read: false } } };
        await refused('sdk.bad_response', /ready while a part is unread/);
        answer = { status: 200, body: { ...ready(), machines: { read: true, total: 1 } } };
        await refused('sdk.bad_response', /ready while a part is unread/);
        const { agents, ...noAgents } = ready();
        assert.ok(agents);
        answer = { status: 200, body: noAgents };
        await refused('sdk.bad_response', /ready while a part is unread/);

        // No verdict, an unknown one, or no object at all: refused.
        const { verdict, ...noVerdict } = seeded();
        assert.ok(verdict);
        for (const body of [noVerdict, seeded({ verdict: { state: 'green', word: 'Fine' } }), seeded({ verdict: 'ready' }), [], null]) {
            answer = { status: 200, body };
            await refused('sdk.bad_response');
        }

        // Two reads at once each get their own answer; one stopped by its caller never comes back late as a status.
        answer = { status: 200, body: seeded() };
        delayMs = 150;
        const [a, b] = await Promise.all([codes.mission(), codes.mission()]);
        assert.deepStrictEqual([a.verdict.state, b.verdict.state], ['needs_you', 'needs_you']);
        const stop = new AbortController();
        const late = codes.mission({ signal: stop.signal });
        setTimeout(() => stop.abort(), 20);
        await assert.rejects(late, (err) => err.code === 'sdk.aborted');
        assert.ok(seen.every((s) => s.auth === 'Bearer person-token' && s.method === 'GET'), 'only reads, only with the person token');
        console.log('  ok  codes mission: the person\'s status, errors stay errors, unknown never reads as ready');
    } finally {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
    }
})().catch((err) => { console.error(err); process.exit(1); });
