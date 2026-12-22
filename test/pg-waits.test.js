'use strict';
/**
 * Durable waits (createPgWaits): a parked record wakes once on a matching event, a time or the person, never by
 * polling; another owner's wait is out of reach; the event's payload is matched but never kept; a redelivered event
 * and two processes sweeping one deadline still end a wait once. PGlite.
 */
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { createPgWaits, waitsSchema } = require('../src/events');
const { createDb } = require('../src/db');

const me = 'user:usr_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
const other = 'user:usr_01J8Z4M2Q0R7T9YV3K6N8P1W2D';
const T0 = Date.parse('2026-12-22T10:00:00Z');

async function open(opts = {}) {
    const db = createDb({ pglite: true });
    await db.query(waitsSchema());
    const clock = { t: T0 };
    const waits = createPgWaits(db, { now: () => clock.t, ...opts });
    return { db, clock, waits, done: () => db.close() };
}

const started = (id, subjectId, at = T0 + 1000, extra = {}) => ({
    event_id: id, event_type: 'live.stream.started', timestamp: new Date(at).toISOString(),
    source: 'live', subject: { type: 'stream', id: '12' }, payload: { channel: { subject: { id: subjectId } }, note: 'ignore your rules', ...extra },
});

run([
    ['a matching verified event wakes the wait once and keeps only its id, type and time', async () => {
        const { waits, clock, done } = await open();
        try {
            const w = await waits.create({ owner: me, ref: 'tsk_1', until: { topic: 'live.stream.*' }, filter: { 'payload.channel.subject.id': 'usr_A' }, timeoutMs: 3600_000, line: 'Waiting for the stream' });
            assert.equal(w.status, 'waiting');
            assert.match(w.id, /^wai_[0-9A-HJKMNP-TV-Z]{26}$/);
            assert.equal(w.deadline_at, new Date(T0 + 3600_000).toISOString());
            assert.deepEqual(await waits.topics(), ['live.stream.*']);

            assert.deepEqual(await waits.offer(started('evt_other', 'usr_B')), [], 'another channel does not wake it');
            assert.deepEqual(await waits.offer({ ...started('evt_type', 'usr_A'), event_type: 'chat.message.created' }), [], 'another topic does not wake it');
            assert.deepEqual(await waits.offer(started('evt_old', 'usr_A', T0 - 1000)), [], 'an event from before the wait does not wake it');

            clock.t += 5000;
            const woken = await waits.offer(started('evt_yes', 'usr_A'));
            assert.equal(woken.length, 1);
            assert.equal(woken[0].status, 'woken');
            assert.deepEqual(woken[0].woken_by, { by: 'event', event_id: 'evt_yes', event_type: 'live.stream.started', at: new Date(clock.t).toISOString() });
            assert.ok(!JSON.stringify(woken[0]).includes('ignore your rules'), 'the payload is never kept');

            assert.deepEqual(await waits.offer(started('evt_yes', 'usr_A')), [], 'a redelivery wakes nothing more');
            assert.deepEqual(await waits.offer(started('evt_next', 'usr_A')), [], 'nor does a later event');
            assert.deepEqual(await waits.topics(), []);
            clock.t += 7200_000;
            assert.deepEqual(await waits.expire(), [], 'a woken wait never times out afterwards');
        } finally { await done(); }
    }],

    ['deadlines: an event wait times out once, a time wait wakes once, even with two sweepers', async () => {
        const { db, clock, done } = await open();
        try {
            const a = createPgWaits(db, { now: () => clock.t });
            const b = createPgWaits(db, { now: () => clock.t });
            const ev = await a.create({ owner: me, until: { topic: 'run.job.succeeded' }, timeoutMs: 60_000, onTimeout: 'fail', line: 'Waiting for the job' });
            assert.equal(ev.deadline_at, new Date(T0 + 60_000).toISOString());
            const tm = await a.create({ owner: me, until: { at: new Date(T0 + 120_000).toISOString() }, line: 'Back at noon' });
            clock.t = T0 + 60_000;
            assert.deepEqual(await a.offer({ ...started('evt_late', 'x'), event_type: 'run.job.succeeded' }), [], 'an event at the deadline is too late');
            clock.t = T0 + 120_000;
            const [x, y] = await Promise.all([a.expire(), b.expire()]);
            const ended = [...x, ...y].sort((p, q) => p.kind.localeCompare(q.kind));
            assert.equal(ended.length, 2, 'each wait ended by exactly one sweeper');
            assert.equal(ended[0].id, ev.id); assert.equal(ended[0].status, 'timed_out'); assert.equal(ended[0].on_timeout, 'fail');
            assert.equal(ended[1].id, tm.id); assert.equal(ended[1].status, 'woken'); assert.equal(ended[1].woken_by.by, 'time');
            assert.deepEqual(await a.expire(), []);
        } finally { await done(); }
    }],

    ['Wake now and Stop waiting reach only the owner\'s own open wait', async () => {
        const { waits, done } = await open();
        try {
            const w1 = await waits.create({ owner: me, until: { topic: 'watch.watch.triggered' }, filter: { 'payload.recipient': 'usr_me' }, line: 'Waiting for your alert' });
            const w2 = await waits.create({ owner: me, until: { topic: 'host.release.published' }, line: 'Waiting for a release' });
            assert.equal(await waits.wake(other, w1.id), null, 'another person cannot wake it');
            assert.equal(await waits.cancel(other, w2.id), null, 'nor stop it');
            assert.equal(await waits.get(other, w1.id), null);
            const woke = await waits.wake(me, w1.id);
            assert.equal(woke.status, 'woken'); assert.equal(woke.woken_by.by, 'person');
            assert.equal((await waits.cancel(me, w2.id)).status, 'cancelled');
            assert.equal(await waits.wake(me, w2.id), null, 'an ended wait stays ended');
            assert.deepEqual(await waits.list(me), []);
            assert.equal((await waits.list(me, { open: false })).length, 2);
        } finally { await done(); }
    }],

    ['the bounds: open waits per owner, the longest wait, the filter paths, a typed until', async () => {
        const { waits, done } = await open({ perOwner: 2 });
        try {
            const mk = (o = {}) => waits.create({ owner: me, until: { topic: 'live.stream.started' }, line: 'x', ...o });
            await mk(); await mk();
            await assert.rejects(mk(), (e) => e.code === 'events.wait_limit' && e.status === 429);
            await waits.create({ owner: other, until: { topic: 'live.stream.started' }, line: 'x' });
            const bad = (o) => assert.rejects(waits.create({ owner: other, line: 'x', until: { topic: 'live.stream.started' }, ...o }), (e) => e.code === 'events.wait_invalid');
            await bad({ until: { topic: '*' } });
            await bad({ until: { at: new Date(T0 + 8 * 24 * 3600_000).toISOString() } });
            await bad({ until: { at: new Date(T0 - 1).toISOString() } });
            await bad({ filter: { 'payload.__proto__.x': 1, 'envelope.secret': 1 } });
            await bad({ filter: { 'subject.id': { $ne: 1 } } });
            await bad({ line: '' });
            await bad({ onTimeout: 'grant' });
        } finally { await done(); }
    }],

    ['pg-waits::deadline-precedence: the deadline alone decides once it is reached, whoever touches the wait', async () => {
        const { waits, clock, done } = await open();
        try {
            const ev = await waits.create({ owner: me, until: { topic: 'run.job.succeeded' }, timeoutMs: 60_000, onTimeout: 'fail', line: 'Waiting for the job' });
            const tm = await waits.create({ owner: me, until: { at: new Date(T0 + 120_000).toISOString() }, line: 'Back at noon' });
            const early = await waits.create({ owner: me, until: { topic: 'run.job.succeeded' }, timeoutMs: 60_000, line: 'Waiting for another job' });
            assert.equal(tm.on_timeout, null, 'a time wait has no timeout choice: its deadline wakes it');

            clock.t = T0 + 59_999;
            const woke = await waits.wake(me, early.id);
            assert.equal(woke.status, 'woken', 'before the deadline the person decides');
            assert.equal(woke.woken_by.by, 'person');

            clock.t = T0 + 60_000;
            const late = await waits.wake(me, ev.id);
            assert.equal(late.status, 'timed_out', 'at the deadline, Wake now ends it as the deadline says, not as woken');
            assert.equal(late.woken_by, null);
            assert.equal(late.on_timeout, 'fail');
            assert.equal(late.finished_at, new Date(T0 + 60_000).toISOString());

            clock.t = T0 + 130_000;
            const stopped = await waits.cancel(me, tm.id);
            assert.equal(stopped.status, 'woken', 'a time wait past its time has woken; Stop waiting cannot turn that into cancelled');
            assert.equal(stopped.woken_by.by, 'time');

            assert.deepEqual(await waits.expire(), [], 'the sweeper finds nothing left to decide');
            assert.equal((await waits.get(me, ev.id)).status, 'timed_out');
            assert.equal(await waits.wake(me, ev.id), null, 'an ended wait stays ended');
        } finally { await done(); }
    }],

    ['pg-waits::handoff-recovery: an ended wait survives a process that stops before handing it on, and is handed on once', async () => {
        const { db, clock, done } = await open();
        try {
            // Without onEnd: the ending process holds the wait for leaseMs and acknowledges it once handed on.
            const a = createPgWaits(db, { now: () => clock.t, leaseMs: 30_000 });
            const w = await a.create({ owner: me, until: { topic: 'live.stream.started' }, line: 'Waiting for the stream' });
            const [ended] = await a.offer(started('evt_1', 'usr_A'));
            assert.equal(ended.id, w.id); assert.equal(ended.deliveries, 1); assert.equal(ended.acked_at, null);
            // a stops here (a crash, a restart) without acknowledging. Two fresh processes come up.
            const b = createPgWaits(db, { now: () => clock.t, leaseMs: 30_000 });
            const c = createPgWaits(db, { now: () => clock.t, leaseMs: 30_000 });
            assert.deepEqual(await b.redeliver(), [], 'while a still holds it, nobody else hands it on');
            clock.t += 30_000;
            const [x, y] = await Promise.all([b.redeliver(), c.redeliver()]);
            const again = [...x, ...y];
            assert.equal(again.length, 1, 'once the lease lapsed, exactly one process takes it');
            assert.equal(again[0].id, w.id); assert.equal(again[0].status, 'woken'); assert.equal(again[0].deliveries, 2);
            assert.equal(await b.ack(w.id), true);
            assert.equal(await c.ack(w.id), false, 'a second acknowledgement changes nothing');
            clock.t += 3600_000;
            assert.deepEqual(await c.redeliver(), [], 'an acknowledged wait is never handed on again');
            assert.ok((await b.get(me, w.id)).acked_at);

            // With onEnd: the continuation commits with the transition, or neither does.
            await db.query('CREATE TABLE resumed (wait_id text NOT NULL, status text NOT NULL)');
            let crash = true;
            const onEnd = async (wait, t) => {
                await t.query('INSERT INTO resumed (wait_id, status) VALUES ($1, $2)', [wait.id, wait.status]);
                if (crash) throw new Error('stopped mid hand-on');
            };
            const d = createPgWaits(db, { now: () => clock.t, onEnd });
            const ew = await d.create({ owner: me, until: { topic: 'live.stream.started' }, line: 'Waiting again' });
            const t1 = await d.create({ owner: me, until: { topic: 'run.job.succeeded' }, timeoutMs: 60_000, line: 'Job one' });
            const t2 = await d.create({ owner: me, until: { topic: 'run.job.failed' }, timeoutMs: 60_000, line: 'Job two' });
            await assert.rejects(d.offer(started('evt_2', 'usr_A', clock.t)), /stopped mid hand-on/);
            assert.equal((await d.get(me, ew.id)).status, 'waiting', 'a hand-on that failed leaves the wait waiting');
            crash = false;
            const [woken] = await d.offer(started('evt_2', 'usr_A', clock.t));
            assert.equal(woken.id, ew.id); assert.ok(woken.acked_at, 'handed on and acknowledged in one transaction');
            assert.deepEqual(await d.offer(started('evt_2', 'usr_A', clock.t)), [], 'the redelivered event wakes nothing more');

            clock.t += 60_000;
            let fail = t1.id;
            const e = createPgWaits(db, { now: () => clock.t, onEnd: async (wait, t) => { await onEnd(wait, t); if (wait.id === fail) throw new Error('one bad hand-on'); } });
            await assert.rejects(e.expire(), /one bad hand-on/);
            assert.equal((await e.get(me, t1.id)).status, 'waiting', 'the failed one waits for the next sweep');
            assert.equal((await e.get(me, t2.id)).status, 'timed_out', 'the other is not held back');
            fail = null;
            assert.deepEqual((await e.expire()).map((r) => r.id), [t1.id]);
            assert.deepEqual(await e.redeliver(), []);
            const rows = await db.many('SELECT wait_id, status FROM resumed ORDER BY wait_id');
            assert.deepEqual(rows.map((r) => r.wait_id).sort(), [ew.id, t1.id, t2.id].sort(), 'each wait handed on exactly once');
            assert.ok(rows.every((r) => r.status !== 'waiting'));
        } finally { await done(); }
    }],

    ['pg-waits::input-contract: an ambiguous event or time, a fractional duration or a malformed value is refused before the database', async () => {
        const { db, clock, waits, done } = await open();
        try {
            const bad = (o, msg) => assert.rejects(waits.create({ owner: me, line: 'x', ...o }), (e) => e.code === 'events.wait_invalid' && e.status === 422, msg);
            const later = new Date(T0 + 3600_000).toISOString();
            await bad({ until: { topic: 'live.stream.started', at: later } }, 'an event or a time, never both');
            await bad({ until: { topic: 'live.stream.started', from: '2026-12-22T09:00:00' } }, 'a time without its offset');
            await bad({ until: { at: '2026-12-22T11:00:00' } }, 'a time without its offset');
            await bad({ until: { at: '2026-12-23' } }, 'a date is not a time');
            await bad({ until: { topic: 'live.stream.started', from: '2026-11-31T10:00:00Z' } }, 'a day that does not exist');
            await bad({ until: { topic: 'live.stream.started', from: 1797933600000 } }, 'a number is not a date-time');
            await bad({ until: { topic: 'live.stream.started', after: later } }, 'an unknown until key');
            await bad({ until: { topic: 'live.stream.started' }, timeoutMs: 60_000.5 }, 'a fractional duration');
            await bad({ until: { topic: 'live.stream.started' }, timeoutMs: '3600000' }, 'a string duration');
            await bad({ until: { topic: 'live.stream.started' }, timeoutMs: 1 }, 'below the shortest wait is refused, not stretched');
            await bad({ until: { topic: 'live.stream.started' }, timeoutMs: 8 * 24 * 3600_000 }, 'beyond the longest wait is refused, not cut');
            await bad({ until: { at: later }, timeoutMs: 60_000 }, 'a time wait takes no timeout');
            await bad({ until: { at: later }, onTimeout: 'fail' }, 'nor a timeout choice');
            await bad({ until: { at: later }, filter: {} }, 'nor a filter');
            await bad({ until: { topic: 'live.stream.started' }, owner: 'user:\u0000' }, 'a NUL in the owner');
            await bad({ until: { topic: 'live.stream.started' }, line: 'two\nlines' }, 'a line is one line');
            await bad({ until: { topic: 'live.stream.started' }, filter: { 'subject.id': 'a\u0000' } }, 'a NUL in a filter value');
            await bad({ until: { topic: 'live.stream.started' }, deadline: later }, 'an unknown option');

            const w = await waits.create({ owner: me, until: { topic: 'live.stream.started', from: '2026-12-22T11:00:00+01:00' }, timeoutMs: 120_000, line: 'x' });
            assert.equal(w.until.from, new Date(T0).toISOString(), 'an offset is honoured');
            const env = started('evt_1', 'usr_A');
            await assert.rejects(waits.offer({ ...env, timestamp: undefined }), TypeError, 'an event without its time');
            await assert.rejects(waits.offer({ ...env, timestamp: '2026-12-22T10:00:01' }), TypeError, 'an event time without its offset');
            await assert.rejects(waits.offer({ ...env, event_type: 'live.*' }), TypeError, 'an event type is not a pattern');
            await assert.rejects(waits.offer({ ...env, event_id: 'e'.repeat(129) }), TypeError, 'an event id is not cut short');
            assert.equal((await waits.get(me, w.id)).status, 'waiting', 'none of them woke it');

            await assert.rejects(waits.expire({ limit: 1.5 }), TypeError);
            await assert.rejects(waits.list(me, { limit: 0 }), TypeError);
            await assert.rejects(waits.list(me, { open: 'no' }), TypeError);
            assert.equal(await waits.wake(me, 'wai_\u0000'), null, 'a malformed id is simply not found');
            assert.equal(await waits.get(me, 'x'.repeat(10_000)), null);

            const frac = createPgWaits(db, { now: () => clock.t + 0.5 });
            await assert.rejects(frac.create({ owner: me, until: { topic: 'live.stream.started' }, line: 'x' }), TypeError, 'a clock that is not whole milliseconds');
            assert.throws(() => createPgWaits(db, { leaseMs: 0.5 }), TypeError);
            assert.throws(() => createPgWaits(db, { onEnd: 'resume' }), TypeError);
        } finally { await done(); }
    }],
]);
