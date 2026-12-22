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
            const ev = await a.create({ owner: me, until: { topic: 'run.job.succeeded' }, timeoutMs: 1, onTimeout: 'fail', line: 'Waiting for the job' });
            assert.equal(ev.deadline_at, new Date(T0 + 60_000).toISOString(), 'a timeout is at least a minute');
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
]);
