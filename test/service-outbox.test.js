'use strict';
/** createServiceOutbox: the per-service outbox wrapper, against PGlite and the mock platform. */
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { createServiceOutbox } = require('../src/events');
const { outboxSchema } = require('../src/events');
const { createMockPlatform } = require('../src/testing');
const { createDb, sql } = require('../src/db');

const actor = { type: 'service', id: 'trade' };
const subject = { type: 'instrument', id: 'AAPL' };
const platform = () => createMockPlatform({ clients: { trade: { secret: 'trade-secret', grants: [['events.event.publish', 'openvibe.events']] } } });

async function open(table = 'event_outbox') {
    const db = createDb({ pglite: true });
    await db.query(`CREATE TABLE changes (id INTEGER PRIMARY KEY); ${outboxSchema(table)}`);
    return db;
}
const make = (db, p, over = {}) => createServiceOutbox({
    db, source: 'trade', eventsUrl: 'https://events.openvibe.network', networkInternalUrl: 'https://openvibe.network',
    clientId: 'trade', clientSecret: 'trade-secret', fetch: p.fetch, log: { warn() {}, log() {} }, ...over,
});

run([
    ['idleMaxMs reaches the relay: an idle outbox waits long, and emit in the change\'s transaction wakes it on commit', async () => {
        const db = await open(); const p = platform();
        try {
            let looks = 0;
            const watched = new Proxy(db, { get(target, key) { const v = target[key]; if (key === 'many') return (...a) => { looks += 1; return v.apply(target, a); }; return typeof v === 'function' ? v.bind(target) : v; } });
            const out = make(watched, p, { intervalMs: 20, idleMaxMs: 5000 });
            out.start();
            await new Promise((r) => setTimeout(r, 1300));   // empty looks at 0, 20, 60, 140, 300, 620, 1260: the next is at 2540
            assert.ok(looks <= 10, `an empty outbox was asked ${looks} times in 1.3 s`);
            const committed = Date.now();
            await db.tx(async () => { await db.exec(sql`INSERT INTO changes (id) VALUES (9)`); await out.emit({ event_type: 'trade.observation.created', actor, subject }); });
            while (p.state.events.length < 1 && Date.now() - committed < 2000) await new Promise((r) => setTimeout(r, 10));
            const took = Date.now() - committed;
            await out.stop();
            assert.equal(p.state.events.length, 1);
            assert.ok(took < 500, `published ${took} ms after the commit`);
        } finally { await db.close(); }
    }],
    ['emit joins the change\'s transaction: a rollback leaves nothing, a commit publishes once', async () => {
        const db = await open(); const p = platform();
        try {
            const out = make(db, p);
            assert.equal(out.enabled, true);
            await assert.rejects(db.tx(async (t) => { await t.exec(sql`INSERT INTO changes (id) VALUES (1)`); await out.emitIn(t, { event_type: 'trade.observation.created', actor, subject }); throw new Error('boom'); }), /boom/);
            assert.equal((await out.status()).pending, 0);
            const env = await db.tx(async (t) => { await t.exec(sql`INSERT INTO changes (id) VALUES (2)`); return out.emitIn(t, { event_type: 'trade.observation.created', actor, subject }); });
            assert.ok(env.event_id);
            assert.deepEqual(await out.outbox.flush(), { sent: 1, failed: 0, rejected: 0 });
            assert.equal(p.state.events.length, 1);
            assert.equal(p.state.events[0].event.source, 'trade');
            const s = await out.status();
            assert.deepEqual([s.enabled, s.pending, s.rejected, s.last_error], [true, 0, 0, null]);
        } finally { await db.close(); }
    }],
    ['without the events URL or the client secret the relay is off and rows wait', async () => {
        const db = await open(); const p = platform();
        try {
            const out = make(db, p, { clientSecret: null });
            assert.equal(out.enabled, false);
            await db.tx((t) => out.emitIn(t, { event_type: 'trade.observation.created', actor, subject }));
            out.start(); await out.kick(); out.stop();
            const s = await out.status();
            assert.deepEqual([s.enabled, s.pending], [false, 1]);
            assert.equal(p.state.events.length, 0);
        } finally { await db.close(); }
    }],
    ['eventTypes refuses an undeclared type; validate refuses a malformed envelope', async () => {
        const db = await open(); const p = platform();
        try {
            const out = make(db, p, { eventTypes: ['trade.observation.created'] });
            await assert.rejects(db.tx((t) => out.emitIn(t, { event_type: 'trade.other', actor, subject })), /undeclared event type trade.other/);
            const strict = make(db, p, { validate: (env) => (env.subject && env.subject.id ? { valid: true } : { valid: false, errors: [{ path: '/subject/id', message: 'is required' }] }) });
            await assert.rejects(db.tx((t) => strict.emitIn(t, { event_type: 'trade.observation.created', actor, subject: { type: 'instrument' } })), /invalid envelope for trade.observation.created: \/subject\/id is required/);
            await db.tx((t) => strict.emitIn(t, { event_type: 'trade.observation.created', actor, subject }));
            assert.equal((await strict.status()).pending, 1);
        } finally { await db.close(); }
    }],
    ['moderationAction is <source>.moderation.action; owner_subject can be withheld', async () => {
        const db = await open(); const p = platform();
        try {
            const out = make(db, p);
            await db.tx(async () => out.moderationAction({ action: 'hide', target: { type: 'post', id: 9, owner_subject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ' }, actorSubject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR', reason: 'spam' }));
            const noOwner = make(db, p, { moderationOwnerSubject: false });
            await db.tx(async () => noOwner.moderationAction({ action: 'hide', target: { type: 'post', id: 10, owner_subject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ' } }));
            await out.outbox.flush();
            const [a, b] = p.state.events.map((e) => e.event);
            assert.equal(a.event_type, 'trade.moderation.action');
            assert.deepEqual([a.payload.target.owner_subject, a.actor.type, a.subject.id], ['usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', 'user', 'post:9']);
            assert.deepEqual([b.payload.target.owner_subject, b.actor], [null, { type: 'service', id: 'trade' }]);
        } finally { await db.close(); }
    }],
    ['sent rows older than pruneAfterMs go (prune()), unsent and recent ones stay; false keeps everything', async () => {
        const db = await open(); const p = platform();
        try {
            let t = 1_000_000_000;
            const out = make(db, p, { now: () => t, pruneAfterMs: 1000 });
            await db.tx((tx) => out.emitIn(tx, { event_type: 'trade.observation.created', actor, subject }));
            await out.outbox.flush();
            t += 500;
            await db.tx((tx) => out.emitIn(tx, { event_type: 'trade.observation.created', actor, subject: { ...subject, id: 'later' } }));
            await out.outbox.flush();
            await db.tx((tx) => out.emitIn(tx, { event_type: 'trade.observation.created', actor, subject: { ...subject, id: 'unsent' } }));
            t += 800;   // the first sent row is 1,300 ms old, the second 800 ms
            assert.equal(await out.prune(), 1);
            assert.equal(await db.value(sql`SELECT count(*)::int FROM event_outbox`), 2, 'the recent sent row and the unsent one stay');
            const keep = make(db, p, { now: () => t + 10_000, pruneAfterMs: false });
            assert.equal(await keep.prune(), 0, 'false: nothing is pruned');
            out.start(); await out.stop();   // start() schedules the prune timers and stop() clears them (the test would hang otherwise)
        } finally { await db.close(); }
    }],
    ['a service with its own table name; misuse is a TypeError', async () => {
        const db = await open('tips_event_outbox'); const p = platform();
        try {
            const out = make(db, p, { table: 'tips_event_outbox' });
            await db.tx((t) => out.emitIn(t, { event_type: 'trade.observation.created', actor, subject }));
            assert.equal(await db.value(sql`SELECT count(*)::int FROM tips_event_outbox`), 1);
        } finally { await db.close(); }
        assert.throws(() => createServiceOutbox({ source: 'x' }), TypeError);
        assert.throws(() => createServiceOutbox({ db: {}, source: 'Bad Name' }), TypeError);
    }],
]);
