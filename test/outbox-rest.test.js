'use strict';
/**
 * An empty outbox rests by default (createPgOutbox and createServiceOutbox with no idleMaxMs): each empty look doubles
 * the wait up to 5 s, and a write is still sent at once when it comes through this process. On a fake clock: the
 * relay's own timers are held (helpers.relayTimers) and the clock moves by the wait each look asked for.
 */
const assert = require('node:assert/strict');
const { run, relayTimers } = require('./helpers');
const { createClient } = require('../src/core');
const { createServiceTokenClient } = require('../src/auth');
const { createEventsClient, createPgOutbox, createServiceOutbox, outboxSchema } = require('../src/events');
const { createMockPlatform } = require('../src/testing');
const { createDb } = require('../src/db');
const { createUsageReporter } = require('../src/usage');

const actor = { type: 'service', id: 'live' };
const subject = { type: 'stream', id: '12', revision: 1 };
const started = { event_type: 'live.stream.started', actor, subject };
const MINUTE = 60 * 1000;

function eventsClient() {
    const platform = createMockPlatform({ clients: { live: { secret: 'live-secret', grants: [['events.event.publish', 'openvibe.events']] } } });
    const tokens = createServiceTokenClient({ clientId: 'live', clientSecret: 'live-secret', fetch: platform.fetch });
    const client = createClient({ fetch: platform.fetch, tokenProvider: tokens, retries: 0 });
    return { platform, events: createEventsClient(client, { source: 'live' }) };
}

async function open() {
    const db = createDb({ pglite: true });
    await db.query(outboxSchema());
    return db;
}

/** A relay on the fake clock: look() runs the held look and moves the clock to the next one. */
function onClock(timers) {
    const c = { now: 0, looks: [] };
    c.look = async () => { c.looks.push(c.now); const next = await timers.fire(); c.now += next; return next; };
    c.until = async (t) => { while (c.now < t) await c.look(); };
    c.rest = async () => { for (let i = 0; i < 20 && timers.delays[timers.delays.length - 1] < 5000; i++) await c.look(); };
    return c;
}

const lastWait = (timers) => timers.delays[timers.delays.length - 1];

run([
    ['an idle outbox looks 12 times a minute by default, not 60; the first look after start is at once; idleMaxMs: 0 keeps 60', async () => {
        const db = await open();
        try {
            const { events } = eventsClient();
            const perMinute = async (opts) => {
                const timers = relayTimers();
                try {
                    const clock = onClock(timers);
                    const outbox = createPgOutbox(db, { events, now: () => clock.now, ...opts });
                    outbox.start();
                    assert.equal(timers.delays[0], 0, 'the first look after start is at once');
                    await clock.until(2 * MINUTE);
                    await outbox.stop();
                    const cap = Math.max(5000, opts.intervalMs || 0);
                    assert.ok(timers.delays.every((ms) => ms <= cap), `a wait past the cap: ${Math.max(...timers.delays)}`);
                    return [clock.looks.filter((t) => t < MINUTE).length, clock.looks.filter((t) => t >= MINUTE).length];
                } finally { timers.restore(); }
            };
            // Looks at 0, 2 and 6 s, then every 5 s (each empty look doubles the wait up to 5 s).
            assert.deepEqual(await perMinute({}), [13, 12], 'default (intervalMs 1000)');
            assert.deepEqual(await perMinute({ intervalMs: 2000 }), [13, 12], 'intervalMs 2000');
            assert.deepEqual(await perMinute({ idleMaxMs: 0 }), [60, 60], 'idleMaxMs: 0 is off');
            assert.deepEqual(await perMinute({ intervalMs: 15000 }), [4, 4], 'an intervalMs above the cap keeps its pace');
        } finally { await db.close(); }
    }],
    ['a rested outbox sends at once on a commit through enqueue, on kick(), and keeps its pace after a pass that sent', async () => {
        const db = await open();
        const timers = relayTimers();
        try {
            const { platform, events } = eventsClient();
            const clock = onClock(timers);
            const outbox = createPgOutbox(db, { events, now: () => clock.now });
            outbox.start();
            await clock.rest();
            assert.equal(lastWait(timers), 5000, 'the outbox rests');

            await db.tx((t) => outbox.enqueue(t, started));
            assert.equal(lastWait(timers), 0, 'the commit looks at once');
            assert.equal(await clock.look(), 1000, 'a pass that sent: the next look comes after intervalMs');
            assert.equal(platform.state.events.length, 1);

            await clock.rest();
            const env = events.prepare(started, { now: clock.now });
            await db.query('INSERT INTO event_outbox (event_id, envelope, created_at) VALUES ($1, $2, $3)', [env.event_id, JSON.stringify(env), clock.now]);
            assert.equal(lastWait(timers), 5000, 'a row written past enqueue does not wake it');
            outbox.kick();
            assert.equal(lastWait(timers), 0, 'kick() looks at once');
            await clock.look();
            assert.equal(platform.state.events.length, 2);
            await outbox.stop();
        } finally { timers.restore(); await db.close(); }
    }],
    ['a row another process writes is sent within the cap (5 s), with idleMaxMs: 0 within intervalMs', async () => {
        const db = await open();
        try {
            const { platform, events } = eventsClient();
            for (const [opts, most] of [[{}, 5000], [{ idleMaxMs: 0 }, 1000]]) {
                const timers = relayTimers();
                try {
                    const clock = onClock(timers);
                    const outbox = createPgOutbox(db, { events, now: () => clock.now, ...opts });
                    outbox.start();
                    await clock.until(MINUTE);
                    // Another process commits a row (OpenRestream's ingest worker; an operator script): nothing wakes this relay.
                    const written = clock.looks[clock.looks.length - 1] + 1;   // just after a look: the longest it can wait
                    const env = events.prepare(started, { now: written });
                    await db.query('INSERT INTO event_outbox (event_id, envelope, created_at) VALUES ($1, $2, $3)', [env.event_id, JSON.stringify(env), written]);
                    const before = platform.state.events.length;
                    while (platform.state.events.length === before) await clock.look();
                    const took = clock.looks[clock.looks.length - 1] - written;
                    assert.ok(took <= most, `sent ${took} ms after another process wrote it (at most ${most})`);
                    await outbox.stop();
                } finally { timers.restore(); }
            }
        } finally { await db.close(); }
    }],
    ['a failing receiver is retried on its own backoff, never later, while the outbox rests between', async () => {
        const db = await open();
        const timers = relayTimers();
        try {
            const { events } = eventsClient();
            const clock = onClock(timers);
            const tried = [];
            const down = { prepare: events.prepare, publish: () => { tried.push(clock.now); return Promise.reject(Object.assign(new Error('down'), { status: 503 })); } };
            const outbox = createPgOutbox(db, { events: down, now: () => clock.now, onError: () => {} });
            await db.tx((t) => outbox.enqueue(t, started));
            outbox.start();
            await clock.until(200 * 1000);
            await outbox.stop();
            // backoffMs [1000, 5000, 30000, 120000, …] after each failure.
            assert.deepEqual(tried, [0, 1000, 6000, 36000, 156000]);
            assert.ok(clock.looks.length < 70, `${clock.looks.length} looks in 200 s (200 at the steady pace)`);
            assert.ok(timers.delays.every((ms) => ms <= 5000));
        } finally { timers.restore(); await db.close(); }
    }],
    ['a rested usage reporter sends a reading recorded in this process at once, not up to 5 s later (its tick is 2 s)', async () => {
        const db = createDb({ pglite: true });
        await db.query(outboxSchema('usage_outbox'));
        const timers = relayTimers();
        try {
            const clock = onClock(timers);
            const posted = [];
            const fetchImpl = async (url, init) => { posted.push(JSON.parse(init.body).idempotency_key); return { ok: true, status: 201 }; };
            const reporter = createUsageReporter({
                db, service: 'run', source: 'run.jobs', billingUrl: 'https://billing.openvibe.network',
                tokenClient: { getToken: async () => 'token' }, fetchImpl, now: () => clock.now, log: { warn() {} },
            });
            reporter.start();
            await clock.rest();
            assert.equal(lastWait(timers), 5000, 'the reporter rests');
            const reading = (n) => reporter.sample({ idempotency_key: reporter.key('job', 'j1', n), operation: 'function.invoke', quantity: 1, unit: 's' });

            await db.tx(async (t) => { await reporter.record(t, reading(1)); throw new Error('rolled back'); }).catch(() => {});
            assert.equal(lastWait(timers), 5000, 'a reading rolled back does not wake it');

            await db.tx((t) => reporter.record(t, reading(1)));
            assert.equal(lastWait(timers), 0, 'the commit looks at once');
            await clock.look();
            assert.deepEqual(posted, ['run:job:j1:1']);

            await clock.rest();
            await db.tx((t) => reporter.record(t, reading(1)));
            assert.equal(lastWait(timers), 5000, 'a replayed reading (nothing written) does not wake it');
            await reporter.stop();
        } finally { timers.restore(); await db.close(); }
    }],
    ['createServiceOutbox: rests by default, and idleMaxMs: 0 reaches the relay (it is off)', async () => {
        const db = await open();
        const p = createMockPlatform({ clients: { trade: { secret: 'trade-secret', grants: [['events.event.publish', 'openvibe.events']] } } });
        try {
            // NaN: a service's Number(process.env.X) with X unset keeps the default.
            for (const [over, wait] of [[{}, 5000], [{ idleMaxMs: NaN }, 5000], [{ idleMaxMs: 0 }, 1000]]) {
                const timers = relayTimers();
                try {
                    const out = createServiceOutbox({
                        db, source: 'trade', eventsUrl: 'https://events.openvibe.network', networkInternalUrl: 'https://openvibe.network',
                        clientId: 'trade', clientSecret: 'trade-secret', fetch: p.fetch, log: { warn() {}, log() {} }, ...over,
                    });
                    out.start();
                    for (let i = 0; i < 10; i++) await timers.fire();
                    assert.equal(lastWait(timers), wait, JSON.stringify(over));
                    await out.stop();
                } finally { timers.restore(); }
            }
        } finally { await db.close(); }
    }],
]);
