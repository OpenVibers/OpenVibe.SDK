'use strict';
/**
 * The PostgreSQL outbox and inbox (ADR-004 on ADR-035): enqueue needs the transaction handle, so a rolled-back
 * change leaves no event; the relay publishes once, backs off on a transient failure, rejects only a permanently
 * refused row, and several relays on one table never send an event twice (FOR UPDATE SKIP LOCKED with a lease);
 * the inbox runs a handler once per event in the handler's transaction. PGlite always; PostgreSQL through
 * PgBouncer when OV_TEST_PG_URL is set.
 */
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { createClient } = require('../src/core');
const { createServiceTokenClient } = require('../src/auth');
const { createEventsClient, createPgOutbox, createPgInbox, outboxSchema, inboxSchema } = require('../src/events');
const { createMockPlatform } = require('../src/testing');
const { createDb, sql } = require('../src/db');

const actor = { type: 'service', id: 'live' };
const subject = { type: 'stream', id: '12', revision: 1 };

function eventsClient() {
    const platform = createMockPlatform({ clients: { live: { secret: 'live-secret', grants: [['events.event.publish', 'openvibe.events']] } } });
    const tokens = createServiceTokenClient({ clientId: 'live', clientSecret: 'live-secret', fetch: platform.fetch });
    const client = createClient({ fetch: platform.fetch, tokenProvider: tokens, retries: 0 });
    return { platform, events: createEventsClient(client, { source: 'live' }) };
}

/**
 * The relay's own timers, held instead of run: delays lists every wait it asked for, fire() runs the one it holds and
 * resolves when its look is done. Every other setTimeout (PGlite, the mock platform) is the real one.
 */
function relayTimers() {
    const realSet = global.setTimeout; const realClear = global.clearTimeout;
    const delays = []; let held = null;
    global.setTimeout = function (fn, ms, ...args) {
        if (!/[\\/]src[\\/]outbox\.js:/.test(String(new Error().stack).split('\n')[2] || '')) return realSet(fn, ms, ...args);
        const h = { fn, ms, unref() { return h; }, relay: true };
        delays.push(ms); held = h;
        return h;
    };
    global.clearTimeout = function (h) { if (h && h.relay) { if (held === h) held = null; return; } return realClear(h); };
    return {
        delays,
        async fire() { const h = held; held = null; assert.ok(h, 'the relay holds a timer'); await h.fn(); return delays[delays.length - 1]; },
        restore() { global.setTimeout = realSet; global.clearTimeout = realClear; },
    };
}

function cases(label, open) {
    return [
        [`${label}: pending() and rejected() keep their count for countsCacheMs, shared by callers at the same moment`, async () => {
            const { db, done } = await open();
            try {
                const { events } = eventsClient();
                let counts = 0;
                const watched = new Proxy(db, {
                    get(target, key) {
                        if (key === 'value') return (...args) => { counts += 1; return target.value(...args); };
                        const v = target[key];
                        return typeof v === 'function' ? v.bind(target) : v;
                    },
                });
                let t = 1000;
                const kept = createPgOutbox(watched, { events, now: () => t, countsCacheMs: 30000 });
                const [a, b] = await Promise.all([kept.pending(), kept.pending()]);
                assert.equal(counts, 1, 'two callers at once: one count');
                assert.equal(a, b);
                await db.tx((tx) => kept.enqueue(tx, { event_type: 'live.stream.started', actor, subject }));
                assert.equal(await kept.pending(), 0, 'within the window: the kept count');
                assert.equal(counts, 1);
                t += 30000;
                assert.equal(await kept.pending(), 1, 'past it: counted again');
                assert.equal(await kept.rejected(), 0);
                assert.equal(counts, 3, 'rejected() keeps its own count');
                const every = createPgOutbox(watched, { events });
                await every.pending();
                await every.pending();
                assert.equal(counts, 5, 'without countsCacheMs (and outside production) every call counts');
            } finally { await done(); }
        }],
        [`${label}: the schema indexes the rejected rows rejected() counts`, async () => {
            const { db, done } = await open();
            try {
                assert.match(outboxSchema('event_outbox'), /CREATE INDEX IF NOT EXISTS event_outbox_rejected ON event_outbox \(rejected_at\) WHERE rejected_at IS NOT NULL/);
                await db.query(`INSERT INTO event_outbox (event_id, envelope, created_at, rejected_at) VALUES
                    ('evt_rejected', '{}'::jsonb, 1, 2), ('evt_live', '{}'::jsonb, 1, NULL)`);
                await db.query('SET enable_seqscan = off');
                const plan = (await db.many('EXPLAIN SELECT count(*) FROM event_outbox WHERE rejected_at IS NOT NULL')).map((r) => Object.values(r)[0]).join('\n');
                assert.match(plan, /event_outbox_rejected/, 'the rejected count is an index-only scan of the partial index');
            } finally { await done(); }
        }],
        [`${label}: the claim reads the waiting rows from outboxSchema's _due index, not 300,000 sent ones`, async () => {
            const { db, done } = await open();
            try {
                const { events } = eventsClient();
                const asked = [];
                const watched = new Proxy(db, {
                    get(target, key) {
                        if (key === 'many') return (text, values) => { asked.push([text, values]); return target.many(text, values); };
                        const v = target[key];
                        return typeof v === 'function' ? v.bind(target) : v;
                    },
                });
                // Like production (12-30): many sent rows, a few waiting.
                await db.query(`INSERT INTO event_outbox (event_id, envelope, created_at, sent_at)
                    SELECT 'evt_s' || n, jsonb_build_object('n', n), n, n FROM generate_series(1, 300000) n`);
                await db.query(`INSERT INTO event_outbox (event_id, envelope, created_at) SELECT 'evt_w' || n, '{}'::jsonb, n FROM generate_series(1, 3) n`);
                await db.query('ANALYZE event_outbox');
                const outbox = createPgOutbox(watched, { events, now: () => 1_000_000 });
                await outbox.flush().catch(() => {});   // the rows are not envelopes: only the claim matters here
                const [text, values] = asked.find(([q]) => /^UPDATE event_outbox SET next_attempt_at/.test(q));
                await db.query('BEGIN');
                const plan = (await db.many(`EXPLAIN ${text}`, values)).map((r) => Object.values(r)[0]).join('\n');
                await db.query('ROLLBACK');
                assert.match(plan, /event_outbox_due/, plan);
                assert.doesNotMatch(plan, /Seq Scan/, plan);
            } finally { await done(); }
        }],
        [`${label}: idleMaxMs: empty looks wait longer and longer; a commit through enqueue looks at once`, async () => {
            const { db, done } = await open();
            try {
                const { platform, events } = eventsClient();
                let looks = 0;
                const watched = new Proxy(db, {
                    get(target, key) {
                        if (key === 'many') return (...args) => { looks += 1; return target.many(...args); };
                        const v = target[key];
                        return typeof v === 'function' ? v.bind(target) : v;
                    },
                });
                const outbox = createPgOutbox(watched, { events, intervalMs: 20, idleMaxMs: 5000 });
                outbox.start();
                await new Promise((r) => setTimeout(r, 1500));
                // Every 20 ms that is 50 or more looks; doubling from 20 ms it is 0, 20, 60, 140, 300, 620, 1260: seven.
                assert.ok(looks <= 10, `an empty outbox was asked ${looks} times in 1.5 s`);
                const committed = Date.now();
                await db.tx((t) => outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject }));
                while (platform.state.events.length < 1 && Date.now() - committed < 2000) await new Promise((r) => setTimeout(r, 10));
                const took = Date.now() - committed;
                assert.equal(platform.state.events.length, 1, 'the event went out');
                assert.ok(took < 500, `the commit woke the relay (${took} ms; the next empty look was over a second away)`);
                await outbox.stop();
            } finally { await done(); }
        }],
        [`${label}: idleMaxMs: a retry this relay set is tried when it comes due, not a long wait later`, async () => {
            const { db, done } = await open();
            try {
                const { platform, events } = eventsClient();
                let fail = true; let failedAt = 0;
                const flaky = { prepare: events.prepare, publish: (...a) => { if (fail) { fail = false; failedAt = Date.now(); return Promise.reject(Object.assign(new Error('down'), { status: 503 })); } return events.publish(...a); } };
                const outbox = createPgOutbox(db, { events: flaky, intervalMs: 20, idleMaxMs: 5000, backoffMs: [700] });
                await db.tx((t) => outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject }));
                outbox.start();
                const deadline = Date.now() + 3000;
                while (platform.state.events.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
                await outbox.stop();
                assert.equal(platform.state.events.length, 1, 'the retry went out');
                const took = Date.now() - failedAt;
                // Doubling alone looks at 20, 60, 140, 300, 620 (not due yet), then 1260 ms after the failure.
                assert.ok(took >= 650 && took < 1000, `retried ${took} ms after the failure (backoff 700 ms)`);
            } finally { await done(); }
        }],
        [`${label}: idleMaxMs: Infinity: the wait stops at the longest timer Node keeps, never past it (which Node runs after 1 ms)`, async () => {
            const { db, done } = await open();
            const timers = relayTimers();
            try {
                const { events } = eventsClient();
                const outbox = createPgOutbox(db, { events, intervalMs: 1000, idleMaxMs: Infinity });
                outbox.start();
                const waits = [];
                for (let i = 0; i < 30; i++) waits.push(await timers.fire());
                await outbox.stop();
                assert.ok(waits.every((ms) => ms <= 2 ** 31 - 1), `a wait above 2^31-1 ms: ${waits.filter((ms) => ms > 2 ** 31 - 1)[0]}`);
                assert.equal(waits[waits.length - 1], 2 ** 31 - 1, 'an idle relay goes on waiting as long as a timer can');
            } finally { timers.restore(); await done(); }
        }],
        [`${label}: idleMaxMs: a retry coming due whose look fails is looked for again after intervalMs, not after the idle wait`, async () => {
            const { db, done } = await open();
            const timers = relayTimers();
            try {
                const { platform, events } = eventsClient();
                let clock = 1_000_000; let failClaim = false; let fail = true;
                const flaky = { prepare: events.prepare, publish: (...a) => { if (fail) { fail = false; return Promise.reject(Object.assign(new Error('down'), { status: 503 })); } return events.publish(...a); } };
                const watched = new Proxy(db, {
                    get(target, key) {
                        if (key === 'many') return (...a) => { if (failClaim) { failClaim = false; return Promise.reject(new Error('connection terminated')); } return target.many(...a); };
                        const v = target[key];
                        return typeof v === 'function' ? v.bind(target) : v;
                    },
                });
                const outbox = createPgOutbox(watched, { events: flaky, intervalMs: 20, idleMaxMs: 5000, backoffMs: [700], now: () => clock, onError: () => {} });
                await db.tx((t) => outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject }));
                outbox.start();
                assert.equal(await timers.fire(), 20, 'the publish failed: the row comes due in 700 ms');
                let last = 0;
                for (let i = 0; i < 9; i++) last = await timers.fire();   // empty looks before it is due: the idle wait grows to 5000
                assert.equal(last, 700, 'each sleep stops at the retry');
                clock += 700;
                failClaim = true;                                       // the look at the retry fails (a dropped connection)
                assert.equal(await timers.fire(), 20, 'the retry is still due: the next look comes after intervalMs');
                await timers.fire();
                await outbox.stop();
                assert.equal(platform.state.events.length, 1, 'the retry went out');
            } finally { timers.restore(); await done(); }
        }],
        [`${label}: a kick() from inside a transaction never hands the relay that transaction`, async () => {
            const { db, done } = await open();
            try {
                const { platform, events } = eventsClient();
                // Every claim the relay makes records whether it ran inside an ambient transaction.
                const inTx = [];
                const watched = new Proxy(db, {
                    get(target, key) {
                        if (key === 'many') return (...args) => { inTx.push(target.inTransaction()); return target.many(...args); };
                        const v = target[key];
                        return typeof v === 'function' ? v.bind(target) : v;
                    },
                });
                const outbox = createPgOutbox(watched, { events, intervalMs: 15 });
                outbox.start();
                // An inbox handler: the event's row and the wake-up happen inside the handler's transaction, which
                // stays open a while after (Network's go-live notice fans out to every follower before it commits).
                await db.tx(async (t) => {
                    await outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject });
                    outbox.kick();
                    await new Promise((r) => setTimeout(r, 80));
                });
                // PGlite's claim can take longer than a fixed sleep on loaded CI hosts.
                const deadline = Date.now() + 2000;
                while ((inTx.length < 3 || platform.state.events.length < 1) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
                await outbox.stop();
                assert.equal(platform.state.events.length, 1, 'the event went out');
                assert.ok(inTx.length >= 3, `the relay kept ticking (${inTx.length} claims)`);
                assert.ok(inTx.every((x) => x === false), 'no tick ran inside the handler\'s transaction');
            } finally { await done(); }
        }],
        [`${label}: enqueue needs the transaction; a rollback leaves no event; a commit publishes once`, async () => {
            const { db, done } = await open();
            try {
                const { platform, events } = eventsClient();
                const outbox = createPgOutbox(db, { events });
                await assert.rejects(outbox.enqueue(null, { event_type: 'live.stream.started', actor, subject }), /transaction handle/);
                await assert.rejects(db.tx(async (t) => {
                    await t.exec(sql`INSERT INTO streams (id, is_live) VALUES (1, true)`);
                    await outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject });
                    throw new Error('boom');
                }), /boom/);
                assert.equal(await outbox.pending(), 0);
                const env = await db.tx(async (t) => {
                    await t.exec(sql`INSERT INTO streams (id, is_live) VALUES (2, true)`);
                    return outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject, payload: { stream_id: 2 } }, { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' });
                });
                assert.equal(env.trace_id, '0af7651916cd43dd8448eb211c80319c');
                assert.deepEqual(await outbox.flush(), { sent: 1, failed: 0, rejected: 0 });
                assert.equal(await outbox.pending(), 0);
                assert.equal(platform.state.events.length, 1);
                assert.equal(platform.state.events[0].event.event_id, env.event_id);
                await outbox.flush();
                assert.equal(platform.state.events.length, 1, 'nothing republished');
                assert.strictEqual(await db.value(sql`SELECT seq FROM event_outbox WHERE event_id = ${env.event_id}`), null, 'Events hands out no sequence number (ADR-042): nothing is recorded');
                // Published in the order written (UPDATE … RETURNING alone has no order).
                const written = [];
                for (let i = 0; i < 12; i++) {
                    written.push((await db.tx(async (t) => outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject, payload: { stream_id: 100 + i } }))).event_id);
                }
                await db.exec(sql`UPDATE event_outbox SET attempts = attempts WHERE event_id = ${written[3]}`);   // a later row version for one of them
                await outbox.flush();
                assert.deepEqual(platform.state.events.slice(1).map((e) => e.event.event_id), written);
            } finally { await done(); }
        }],
        [`${label}: transient failures back off; a permanent refusal rejects only its row`, async () => {
            const { db, done } = await open();
            try {
                const { platform, events } = eventsClient();
                let t = 1_000_000; let fail = true;
                const flaky = { prepare: events.prepare, publish: (...a) => (fail ? Promise.reject(Object.assign(new Error('down'), { status: 503 })) : events.publish(...a)) };
                const outbox = createPgOutbox(db, { events: flaky, now: () => t });
                await db.tx(async (tx) => { for (let i = 0; i < 3; i++) await outbox.enqueue(tx, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: String(i) } }); });
                assert.deepEqual(await outbox.flush(), { sent: 0, failed: 3, rejected: 0 });
                fail = false;
                assert.deepEqual(await outbox.flush(), { sent: 0, failed: 0, rejected: 0 }, 'not due yet');
                t += 1000;
                assert.deepEqual(await outbox.flush(), { sent: 3, failed: 0, rejected: 0 });
                assert.equal(platform.state.events.length, 3);
                const picky = { prepare: events.prepare, publish: (env) => (Array.isArray(env) || env.subject.id === 'bad' ? Promise.reject(Object.assign(new Error('invalid'), { status: 422 })) : events.publish(env)) };
                const o2 = createPgOutbox(db, { events: picky, now: () => t });
                await db.tx(async (tx) => { await o2.enqueue(tx, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: 'bad' } }); await o2.enqueue(tx, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: 'ok' } }); });
                assert.deepEqual(await o2.flush(), { sent: 1, failed: 0, rejected: 1 });
                assert.equal(await o2.rejected(), 1);
            } finally { await done(); }
        }],
        [`${label}: a 429 pauses the whole relay for its retry_after_seconds (else a minute), then it drains`, async () => {
            const { db, done } = await open();
            try {
                const { platform, events } = eventsClient();
                let t = 2_000_000; let limited = 1; let calls = 0;
                const tooMany = (s) => Object.assign(new Error('rate_limited'), { status: 429, problem: s == null ? null : { code: 'rate_limited', status: 429, retry_after_seconds: s } });
                const busy = { prepare: events.prepare, publish: (...a) => { calls++; return limited ? Promise.reject(tooMany(limited === 1 ? 20 : null)) : events.publish(...a); } };
                const outbox = createPgOutbox(db, { events: busy, batchSize: 2, now: () => t });
                await db.tx(async (tx) => { for (let i = 0; i < 6; i++) await outbox.enqueue(tx, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: `r${i}` } }); });
                assert.deepEqual(await outbox.flush(), { sent: 0, failed: 2, rejected: 0 }, 'the first batch is refused');
                t += 1000;
                assert.deepEqual(await outbox.flush(), { sent: 0, failed: 0, rejected: 0 }, 'paused: the next rows are not even tried');
                assert.equal(calls, 1, 'one refused request, not one per tick');
                t += 20000;
                limited = 2;   // refused again, with no retry_after_seconds: a minute
                await outbox.flush();
                t += 59000;
                assert.deepEqual(await outbox.flush(), { sent: 0, failed: 0, rejected: 0 }, 'still within the minute');
                t += 2000; limited = 0;
                let sent = 0; for (let i = 0; i < 5; i++) sent += (await outbox.flush()).sent;
                assert.equal(sent, 6, 'every row went out once the window reopened');
                assert.equal(platform.state.events.length, 6);
                assert.equal(await outbox.rejected(), 0, 'a 429 never rejects');
            } finally { await done(); }
        }],
        [`${label}: a token-endpoint refusal is retried, never rejected`, async () => {
            const { db, done } = await open();
            try {
                const { events } = eventsClient();
                const noGrant = { prepare: events.prepare, publish: () => Promise.reject(Object.assign(new Error('unauthorized_client'), { status: 400, url: 'http://127.0.0.1:4000/oauth/token' })) };
                const outbox = createPgOutbox(db, { events: noGrant });
                await db.tx(async (t) => { await outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: 'tok' } }); });
                assert.deepEqual(await outbox.flush(), { sent: 0, failed: 1, rejected: 0 }, 'no grant yet says nothing about the event');
                assert.equal(await outbox.rejected(), 0);
                assert.equal(await outbox.pending(), 1);
            } finally { await done(); }
        }],
        [`${label}: Events' loop refusal (409 events.loop_detected) rejects the row; any other 409 is retried`, async () => {
            const { db, done } = await open();
            try {
                const { events } = eventsClient();
                // Like Events: a batch holding the looped event is refused as a loop, so the relay tries each row alone.
                const looped = { prepare: events.prepare, publish: (env) => Promise.reject(Object.assign(new Error('loop'), { status: 409, code: (Array.isArray(env) ? env : [env]).some((e) => e.subject.id === 'loop') ? 'events.loop_detected' : 'events.conflict' })) };
                const outbox = createPgOutbox(db, { events: looped });
                await db.tx(async (t) => {
                    await outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: 'loop' } });
                    await outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: 'busy' } });
                });
                assert.deepEqual(await outbox.flush(), { sent: 0, failed: 1, rejected: 1 });
                assert.equal(await outbox.rejected(), 1, 'the looped event is not retried');
                assert.equal(await outbox.pending(), 1, 'the other conflict waits for its retry');
            } finally { await done(); }
        }],
        [`${label}: a flush during a pass also publishes what was committed after that pass claimed`, async () => {
            const { db, done } = await open();
            try {
                const { events } = eventsClient();
                let release; const gate = new Promise((r) => { release = r; });
                const sent = [];
                const slow = { prepare: events.prepare, publish: async (input, o) => { await gate; for (const e of [].concat(input)) sent.push(e.subject.id); return await events.publish(input, o); } };
                const outbox = createPgOutbox(db, { events: slow });
                await db.tx(async (t) => { await outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: '12' } }); });
                const first = outbox.flush();
                await new Promise((r) => setTimeout(r, 20));
                await db.tx(async (t) => { await outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: '13' } }); });
                const second = outbox.flush();
                assert.equal(outbox.flush(), second, 'calls during a pass share the next one');
                release();
                await first; await second;
                assert.deepEqual(sent.sort(), ['12', '13']);
                assert.equal(await outbox.pending(), 0);
            } finally { await done(); }
        }],
        [`${label}: the inbox runs a handler once, inside its transaction`, async () => {
            const { db, done } = await open();
            try {
                const inbox = createPgInbox(db);
                let runs = 0;
                const a = await inbox.once('network', 'evt_1', async (t) => { runs++; await t.exec(sql`INSERT INTO streams (id, is_live) VALUES (7, false)`); return 'ok'; });
                const b = await inbox.once('network', 'evt_1', async () => { runs++; });
                assert.deepEqual([a, b, runs], [{ duplicate: false, result: 'ok' }, { duplicate: true }, 1]);
                await assert.rejects(inbox.once('network', 'evt_2', async () => { throw new Error('fail'); }), /fail/);
                assert.equal(await inbox.seen('network', 'evt_2'), false, 'a failed handler leaves no receipt: it runs again next time');
            } finally { await done(); }
        }],
    ];
}

const schema = `CREATE TABLE streams (id bigint PRIMARY KEY, is_live boolean NOT NULL);\n${outboxSchema()}\n${inboxSchema()}`;
const tests = cases('pglite', async () => {
    const db = createDb({ pglite: true });
    await db.query(schema);
    return { db, done: () => db.close() };
});

if (process.env.OV_TEST_PG_URL && process.env.OV_TEST_PG_DIRECT_URL) {
    const pgOpen = async () => {
        const owner = createDb({ url: process.env.OV_TEST_PG_DIRECT_URL });
        await owner.query('DROP TABLE IF EXISTS streams, event_outbox, idempotency_receipts CASCADE');
        await owner.query(schema);
        await owner.close();
        const db = createDb({ url: process.env.OV_TEST_PG_URL, max: 6 });
        return { db, done: () => db.close() };
    };
    tests.push(...cases('postgresql+pgbouncer', pgOpen));
    tests.push(['postgresql+pgbouncer: three relays on one table send each event exactly once', async () => {
        const { db, done } = await pgOpen();
        try {
            const { platform, events } = eventsClient();
            const slow = { prepare: events.prepare, publish: async (...a) => { await new Promise((r) => setTimeout(r, 30)); return events.publish(...a); } };
            const relays = [0, 1, 2].map(() => createPgOutbox(db, { events: slow, batchSize: 7 }));
            await db.tx(async (t) => { for (let i = 0; i < 60; i++) await relays[0].enqueue(t, { event_type: 'live.stream.started', actor, subject: { type: 'stream', id: String(i) } }); });
            const results = await Promise.all(relays.map(async (r) => { let sent = 0; for (;;) { const s = await r.flush(); sent += s.sent; if (!s.sent) break; } return sent; }));
            assert.equal(results.reduce((a, b) => a + b, 0), 60);
            assert.equal(platform.state.events.length, 60, 'no event sent twice');
            assert.ok(results.filter((n) => n > 0).length >= 2, `the work was shared: ${results}`);
        } finally { await done(); }
    }]);
} else console.log('pg outbox through PgBouncer: skipped (OV_TEST_PG_URL not set; scripts/test-services.sh up)');

run(tests);
