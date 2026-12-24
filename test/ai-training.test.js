'use strict';
/**
 * openvibe-sdk/ai-training: the reader every site asks before it lets a person's public posts be used for AI
 * training (network.ai_training.changed@1 and POST /internal/ai-training/check). What this proves, against a stub
 * Network:
 *   - on (an account that never touched the switch, revision 0) and off (an event or a check answer);
 *   - per person the answer with the highest revision wins, from the event or the check: a late or repeated event
 *     and a check answer that was on its way while a change came in change nothing;
 *   - a site that has not heard of a change keeps the last answer it knew, also when its read fails;
 *   - a person it knows nothing about and cannot read is off (error, timeout, non-200, malformed, no token, left out),
 *     and a failed read stores nothing;
 *   - after a failure it is quiet for quietMs; it asks again after recheckMs; filter() batches by 500.
 */
const assert = require('node:assert/strict');
const { stubServer, send, run } = require('./helpers');
const { createAiTraining, MAX_SUBJECTS, DEFAULT_TIMEOUT_MS, DEFAULT_RECHECK_MS, DEFAULT_QUIET_MS } = require('../src/ai-training');

const id = (n) => `usr_${String(n).padStart(26, '0')}`;
const A = id(1);
const B = id(2);
const event = (subject, revision, use) => ({
    event_id: 'evt_01JZZZZZZZZZZZZZZZZZZZZZZZ', event_type: 'network.ai_training.changed', version: 1, source: 'network',
    visibility: 'internal', subject: { type: 'user', id: subject, revision },
    payload: { subject_id: subject, revision, use_for_training: use },
});

/** A stub Network. state.switches: subject -> [use, revision]; anybody else answers on at revision 0. */
async function network() {
    const state = { switches: new Map(), requests: [], token: 'svc-token', answer: null };
    const stub = await stubServer(async (req, res, body) => {
        const data = JSON.parse(body.toString() || '{}');
        state.requests.push({ method: req.method, url: req.url, headers: req.headers, body: data });
        if (state.answer) {
            const a = await state.answer(data);
            if (a === 'hang') return await new Promise(() => {});
            if (a === 'not json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('not json'); return; }
            if (a) { send(res, a.status, a.body); return; }
        }
        const subjects = {};
        for (const s of data.subjects) {
            const [use, revision] = state.switches.get(s) || [true, 0];
            subjects[s] = { use_for_training: use, revision };
        }
        send(res, 200, { subjects, checked_at: new Date().toISOString() });
    });
    return { stub, state };
}

async function withReader(opts, fn) {
    const { stub, state } = await network();
    const clock = { t: 1_000_000 };
    const warnings = [];
    const reader = createAiTraining({
        networkUrl: `${stub.url}/`, token: () => state.token, now: () => clock.t, log: { warn: (m) => warnings.push(m) }, ...opts,
    });
    try { await fn({ reader, state, clock, warnings }); } finally { await stub.close(); }
}

run([
    ['the defaults: 2 s timeout, 5 min recheck, 10 s quiet, 500 a call', async () => {
        assert.equal(DEFAULT_TIMEOUT_MS, 2_000);
        assert.equal(DEFAULT_RECHECK_MS, 300_000);
        assert.equal(DEFAULT_QUIET_MS, 10_000);
        assert.equal(MAX_SUBJECTS, 500);
    }],

    ['on: an account that never touched the switch is on at revision 0, asked once with the service token', async () => {
        await withReader({}, async ({ reader, state }) => {
            assert.equal(await reader.allowed(A), true);
            assert.equal(await reader.allowed(A), true);
            assert.equal(state.requests.length, 1, 'the second answer is the one it knows');
            const r = state.requests[0];
            assert.equal(r.method, 'POST');
            assert.equal(r.url, '/internal/ai-training/check');
            assert.equal(r.headers.authorization, 'Bearer svc-token');
            assert.deepEqual(r.body, { subjects: [A] });
            assert.deepEqual(reader.known(A), { useForTraining: true, revision: 0 });
        });
    }],

    ['off: the check answers off, and an event turns a known on off without asking', async () => {
        await withReader({}, async ({ reader, state }) => {
            state.switches.set(B, [false, 4]);
            assert.equal(await reader.allowed(B), false);
            assert.deepEqual(reader.known(B), { useForTraining: false, revision: 4 });
            assert.equal(await reader.allowed(A), true);
            assert.equal(reader.onEvent(event(A, 1, false)), 'applied');
            assert.equal(await reader.allowed(A), false);
            assert.equal(state.requests.length, 2, 'the event needed no read');
            assert.deepEqual(await reader.filter([A, B, A]), []);
            assert.equal(reader.onEvent(event(A, 2, true)), 'applied', 'turned on again');
            assert.equal(await reader.allowed(A), true);
        });
    }],

    ['an event with no read before it is the answer: the site never asks', async () => {
        await withReader({}, async ({ reader, state }) => {
            assert.equal(reader.onEvent(event(A, 3, false).payload), 'applied', 'the bare payload is accepted too');
            assert.equal(await reader.allowed(A), false);
            assert.equal(state.requests.length, 0);
        });
    }],

    ['late or twice: an event whose revision is not newer changes nothing', async () => {
        await withReader({}, async ({ reader }) => {
            assert.equal(reader.onEvent(event(A, 5, false)), 'applied');
            assert.equal(reader.onEvent(event(A, 5, false)), 'stale', 'the same event again');
            assert.equal(reader.onEvent(event(A, 4, true)), 'stale', 'an older event that came late');
            assert.equal(reader.onEvent(event(A, 5, true)), 'stale', 'a different answer at the same revision');
            assert.equal(await reader.allowed(A), false);
            assert.deepEqual(reader.known(A), { useForTraining: false, revision: 5 });
        });
    }],

    ['changed while it waited: an event that comes in while the check is on its way wins over its older answer', async () => {
        await withReader({}, async ({ reader, state }) => {
            let release;
            const held = new Promise((r) => { release = r; });
            state.answer = async (data) => {
                await held;
                return { status: 200, body: { subjects: Object.fromEntries(data.subjects.map((s) => [s, { use_for_training: true, revision: 1 }])), checked_at: new Date().toISOString() } };
            };
            const first = reader.allowed(A);
            const second = reader.filter([A]);   // two calls at once
            while (state.requests.length < 2) await new Promise((r) => setTimeout(r, 5));
            assert.equal(reader.onEvent(event(A, 2, false)), 'applied');
            release();
            assert.equal(await first, false);
            assert.deepEqual(await second, []);
            assert.deepEqual(reader.known(A), { useForTraining: false, revision: 2 });
        });
    }],

    ['a site that has not heard yet keeps the last known answer, also when its read fails', async () => {
        await withReader({}, async ({ reader, state, clock }) => {
            reader.onEvent(event(A, 2, false));
            state.switches.set(B, [true, 3]);
            assert.equal(await reader.allowed(B), true, 'B is on, read from Network');
            state.switches.set(A, [true, 9]);   // changed at Network; this site never got the event
            state.answer = async () => ({ status: 503, body: { title: 'down' } });
            clock.t += DEFAULT_RECHECK_MS;      // old enough to ask again, but the read fails
            assert.equal(await reader.allowed(A), false, 'still the last known off');
            assert.equal(await reader.allowed(B, { refresh: true }), true, 'still the last known on');
            assert.deepEqual(reader.known(A), { useForTraining: false, revision: 2 });
            state.answer = null;                // Network is back
            clock.t += DEFAULT_QUIET_MS;
            assert.equal(await reader.allowed(A), true, 'the newer revision from the check replaces it');
            assert.deepEqual(reader.known(A), { useForTraining: true, revision: 9 });
        });
    }],

    ['a recheck answer older than an event changes nothing', async () => {
        await withReader({}, async ({ reader, state, clock }) => {
            reader.onEvent(event(A, 6, false));
            state.switches.set(A, [true, 5]);   // a lagging replica
            clock.t += DEFAULT_RECHECK_MS;
            assert.equal(await reader.allowed(A), false);
            assert.equal(state.requests.length, 1, 'it did ask');
        });
    }],

    ['a person it knows nothing about and cannot read is off, and nothing is stored', async () => {
        const failures = {
            'a non-200': async () => ({ status: 500, body: 'no' }),
            'a 403': async () => ({ status: 403, body: { title: 'forbidden' } }),
            'not JSON': async () => 'not json',
            'not the result shape': async () => ({ status: 200, body: { allowed: {} } }),
            'a string for the switch': async (d) => ({ status: 200, body: { subjects: { [d.subjects[0]]: { use_for_training: 'yes', revision: 1 } }, checked_at: '2026-12-23T10:00:00Z' } }),
            'no revision': async (d) => ({ status: 200, body: { subjects: { [d.subjects[0]]: { use_for_training: true } }, checked_at: '2026-12-23T10:00:00Z' } }),
            'the person left out': async () => ({ status: 200, body: { subjects: { [B]: { use_for_training: true, revision: 0 } }, checked_at: '2026-12-23T10:00:00Z' } }),
            'a timeout': async () => 'hang',
        };
        for (const [why, answer] of Object.entries(failures)) {
            await withReader({ timeoutMs: 50, quietMs: 0 }, async ({ reader, state, warnings }) => {
                state.answer = answer;
                assert.equal(await reader.allowed(A), false, why);
                assert.equal(reader.known(A), null, `${why}: nothing stored`);
                if (why !== 'the person left out') assert.equal(warnings.length, 1, `${why}: logged`);
                if (why === 'the person left out') assert.equal(reader.known(B), null, 'a person not asked is not stored');
                assert.ok(warnings.every((w) => !w.includes(A)), 'no subject id in the log');
            });
        }
        for (const token of [() => '', () => { throw new Error('token endpoint down'); }]) {
            await withReader({ token }, async ({ reader }) => {
                assert.equal(await reader.allowed(A), false);
                assert.equal(reader.known(A), null);
            });
        }
        await withReader({ networkUrl: 'http://127.0.0.1:1' }, async ({ reader }) => {
            assert.equal(await reader.allowed(A), false, 'nothing listening');
        });
    }],

    ['after a failure it is quiet for quietMs, except on refresh', async () => {
        await withReader({}, async ({ reader, state, clock }) => {
            state.answer = async () => ({ status: 502, body: 'x' });
            assert.equal(await reader.allowed(A), false);
            state.answer = null;
            assert.equal(await reader.allowed(A), false, 'quiet: not asked');
            assert.equal(state.requests.length, 1);
            assert.equal(await reader.allowed(A, { refresh: true }), true, 'refresh asks anyway');
            assert.equal(state.requests.length, 2);
            reader.clear();
            state.answer = async () => ({ status: 502, body: 'x' });
            assert.equal(await reader.allowed(A), false);
            state.answer = null;
            clock.t += DEFAULT_QUIET_MS;
            assert.equal(await reader.allowed(A), true, 'asked again once the quiet is over');
        });
    }],

    ['an event that is not network.ai_training.changed@1 is ignored', async () => {
        await withReader({}, async ({ reader, state }) => {
            state.switches.set(A, [true, 1]);
            const bad = [
                null, 'off', {},
                { ...event(A, 1, false), event_type: 'network.user.updated' },
                { ...event(A, 1, false), version: 2 },
                { ...event(A, 1, false), source: 'chat' },
                { ...event(A, 1, false), subject: { type: 'user', id: B, revision: 1 } },
                { ...event(A, 1, false), subject: { type: 'user', id: A, revision: 7 } },
                event(A, 0, false),
                event('gst_01', 1, false),
                { subject_id: A, revision: 1, use_for_training: 'false' },
                { subject_id: A, revision: 1.5, use_for_training: false },
                { subject_id: A, revision: 1, use_for_training: false, username: 'x' },
            ];
            for (const e of bad) assert.equal(reader.onEvent(e), 'invalid', JSON.stringify(e));
            assert.equal(reader.known(A), null);
        });
    }],

    ['a guest or a malformed subject is off and never asked', async () => {
        await withReader({}, async ({ reader, state }) => {
            assert.equal(await reader.allowed('gst_01JZZZZZZZZZZZZZZZZZZZZZZZ'), false);
            assert.equal(await reader.allowed(''), false);
            assert.equal(await reader.allowed(undefined), false);
            assert.deepEqual(await reader.filter(['usr_lower', A]), [A]);
            assert.deepEqual(state.requests.map((r) => r.body.subjects), [[A]]);
        });
    }],

    ['filter asks in batches of 500, keeps input order and drops duplicates', async () => {
        await withReader({}, async ({ reader, state }) => {
            const people = Array.from({ length: 1001 }, (_, i) => id(1000 + i));
            state.switches.set(people[3], [false, 2]);
            state.switches.set(people[900], [false, 1]);
            const out = await reader.filter([...people].reverse().concat(people[0]));
            assert.deepEqual(state.requests.map((r) => r.body.subjects.length), [500, 500, 1]);
            assert.equal(out.length, 999);
            assert.equal(out[0], people[1000]);
            assert.ok(!out.includes(people[3]) && !out.includes(people[900]));
        });
    }],

    ['at most maxPeople answers are kept, the oldest go first', async () => {
        await withReader({ maxPeople: 2 }, async ({ reader }) => {
            reader.onEvent(event(id(1), 1, false));
            reader.onEvent(event(id(2), 1, false));
            reader.onEvent(event(id(3), 1, false));
            assert.equal(reader.known(id(1)), null);
            assert.ok(reader.known(id(2)) && reader.known(id(3)));
            assert.equal(reader.forget(id(2)), true);
            assert.equal(reader.known(id(2)), null);
        });
    }],

    ['forgotten or cleared while the check was on its way: its older answer is not stored; a person being read is not pushed out', async () => {
        for (const drop of ['forget', 'clear', 'evict']) {
            await withReader({ maxPeople: 2 }, async ({ reader, state }) => {
                let release;
                let arrived;
                const held = new Promise((r) => { release = r; });
                const there = new Promise((r) => { arrived = r; });
                state.answer = async (data) => {
                    arrived();
                    await held;
                    return { status: 200, body: { subjects: Object.fromEntries(data.subjects.map((s) => [s, { use_for_training: true, revision: 2 }])), checked_at: new Date().toISOString() } };
                };
                const read = reader.allowed(A);
                await there;
                assert.equal(reader.onEvent(event(A, 3, false)), 'applied');   // turned off (or the account was deleted)
                if (drop === 'forget') assert.equal(reader.forget(A), true);
                if (drop === 'clear') reader.clear();
                if (drop === 'evict') { reader.onEvent(event(id(8), 1, false)); reader.onEvent(event(id(9), 1, false)); }
                if (drop === 'evict') assert.deepEqual(reader.known(A), { useForTraining: false, revision: 3 }, 'A is being read: kept');
                else assert.equal(reader.known(A), null, drop);
                release();
                assert.equal(await read, false, `${drop}: the revision 2 answer that left before revision 3 is not on`);
                if (drop === 'evict') {
                    assert.deepEqual(reader.known(A), { useForTraining: false, revision: 3 }, 'evict: the opt-out outranks the late answer');
                    assert.equal(reader.known(id(8)), null, 'evict: the oldest not being read went instead');
                    assert.ok(reader.known(id(9)), 'evict: maxPeople (2) holds');
                    return;
                }
                assert.equal(reader.known(A), null, `${drop}: nothing is stored from it`);
                state.answer = null;
                state.switches.set(A, [false, 3]);
                assert.equal(await reader.allowed(A), false, `${drop}: the next read asks again`);
                assert.deepEqual(reader.known(A), { useForTraining: false, revision: 3 });
            });
        }
    }],

    ['a slow or failing Network: after a failed batch filter() asks no more batches, except on refresh', async () => {
        await withReader({ timeoutMs: 20 }, async ({ reader, state }) => {
            const people = Array.from({ length: 1001 }, (_, i) => id(3000 + i));
            state.answer = async () => 'hang';
            assert.deepEqual(await reader.filter(people), []);
            assert.equal(state.requests.length, 1, 'one call, not one timeout per batch');
            assert.equal(reader.known(people[0]), null);
            state.answer = null;
            const all = await reader.filter(people, { refresh: true });
            assert.equal(all.length, 1001, 'refresh asks every batch');
            assert.deepEqual(state.requests.slice(1).map((r) => r.body.subjects.length), [500, 500, 1]);
        });
    }],

    ['pushed out by maxPeople, forgotten or cleared: an older "on" event that comes late is not taken as the answer', async () => {
        for (const drop of ['evict', 'forget', 'clear']) {
            await withReader({ maxPeople: 1 }, async ({ reader, state }) => {
                state.switches.set(A, [false, 2]);
                assert.equal(reader.onEvent(event(A, 2, false)), 'applied');   // the opt-out
                if (drop === 'evict') reader.onEvent(event(B, 1, false));
                if (drop === 'forget') reader.forget(A);
                if (drop === 'clear') reader.clear();
                assert.equal(reader.known(A), null, drop);
                reader.onEvent(event(A, 1, true));                              // the older "on", delivered late
                assert.equal(await reader.allowed(A), false, `${drop}: not on from an event it cannot compare`);
                assert.equal(state.requests.length, 1, `${drop}: it asked Network`);
                assert.deepEqual(reader.known(A), { useForTraining: false, revision: 2 });
            });
        }
        await withReader({ maxPeople: 1 }, async ({ reader, state }) => {
            state.switches.set(A, [false, 3]);
            reader.onEvent(event(A, 3, false));
            reader.onEvent(event(B, 1, false));                                 // A is pushed out
            reader.onEvent(event(A, 1, false));                                 // late: off at 1 ...
            reader.onEvent(event(A, 2, true));                                  // ... then on at 2
            state.answer = async () => ({ status: 503, body: { title: 'down' } });
            assert.equal(await reader.allowed(A), false, 'Network down: an event-only "on" is not trusted');
            assert.deepEqual(await reader.filter([A]), [], 'filter() neither');
            state.answer = null;
            assert.equal(await reader.allowed(A, { refresh: true }), false, 'Network has revision 3 off');
            assert.deepEqual(reader.known(A), { useForTraining: false, revision: 3 });
        });
    }],

    ['an "on" event about a person it has a Network answer for is still taken without asking', async () => {
        await withReader({}, async ({ reader, state }) => {
            state.switches.set(A, [false, 1]);
            assert.equal(await reader.allowed(A), false);
            assert.equal(reader.onEvent(event(A, 2, true)), 'applied');
            assert.equal(await reader.allowed(A), true);
            assert.equal(state.requests.length, 1);
        });
    }],

    ['a repeated or late event does not put the recheck off', async () => {
        for (const late of [event(A, 1, true), event(A, 2, true)]) {
            await withReader({}, async ({ reader, state, clock }) => {
                state.switches.set(A, [true, 1]);
                assert.equal(await reader.allowed(A), true);
                state.switches.set(A, [false, 3]);   // turned off; this site never got the event
                clock.t += DEFAULT_RECHECK_MS - 1;
                reader.onEvent(late);                // the same "on" again, or an older one that is still newer
                reader.onEvent(late);
                clock.t += 1;
                assert.equal(await reader.allowed(A), false, `revision ${late.payload.revision}: asked at the deadline`);
                assert.equal(state.requests.length, 2);
            });
        }
    }],

    ['filter() answers everybody it read, even past maxPeople, and keeps no more than maxPeople after', async () => {
        await withReader({ maxPeople: 1 }, async ({ reader, state }) => {
            assert.deepEqual(await reader.filter([A, B]), [A, B]);
            assert.equal(state.requests.length, 1);
            assert.equal([A, B].filter((s) => reader.known(s)).length, 1, 'trimmed once the read is done');
        });
        await withReader({ maxPeople: 1 }, async ({ reader, state }) => {
            const people = Array.from({ length: 501 }, (_, i) => id(5000 + i));
            let calls = 0;
            state.answer = async (data) => {
                if (++calls === 2) assert.equal(reader.onEvent(event(people[0], 1, false)), 'applied');   // during the second batch
                return null;
            };
            const out = await reader.filter(people);
            assert.deepEqual(state.requests.map((r) => r.body.subjects.length), [500, 1]);
            assert.equal(out.length, 500);
            assert.ok(!out.includes(people[0]), 'the opt-out that came during the call is not lost to eviction');
            assert.equal(people.filter((s) => reader.known(s)).length, 1);
        });
    }],

    ['a checked_at that is not an RFC 3339 date-time is a malformed answer', async () => {
        for (const checked of ['invalid', '2026-12-23', '2026-02-30T00:00:00Z', '2026-12-23T24:00:00Z', '2026-12-23 10:00:00Z', 1798020000000]) {
            await withReader({ quietMs: 0 }, async ({ reader, state, warnings }) => {
                state.answer = async (d) => ({ status: 200, body: { subjects: { [d.subjects[0]]: { use_for_training: true, revision: 0 } }, checked_at: checked } });
                assert.equal(await reader.allowed(A), false, String(checked));
                assert.equal(reader.known(A), null, `${checked}: nothing stored`);
                assert.equal(warnings.length, 1, `${checked}: logged`);
            });
        }
        for (const checked of ['2026-12-23T10:00:00Z', '2026-12-23T10:00:00.123+01:00', '2024-02-29T23:59:60z']) {
            await withReader({}, async ({ reader, state }) => {
                state.answer = async (d) => ({ status: 200, body: { subjects: { [d.subjects[0]]: { use_for_training: true, revision: 0 } }, checked_at: checked } });
                assert.equal(await reader.allowed(A), true, checked);
            });
        }
    }],

    ['the options are checked', async () => {
        assert.throws(() => createAiTraining({ token: () => 't' }), /networkUrl/);
        assert.throws(() => createAiTraining({ networkUrl: 'http://n' }), /token/);
        assert.throws(() => createAiTraining({ networkUrl: 'http://n', token: () => 't', timeoutMs: 0 }), /timeoutMs/);
        assert.throws(() => createAiTraining({ networkUrl: 'http://n', token: () => 't', maxPeople: -1 }), /maxPeople/);
    }],
]);
