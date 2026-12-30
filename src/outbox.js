'use strict';
const { AsyncResource } = require('node:async_hooks');
const { receiptIndexSql, steadyNow } = require('./receipt-prune');
/**
 * openvibe-sdk/events (server): transactional outbox and inbox (ADR-004) on the service's own PostgreSQL database
 * (an openvibe-sdk/db handle, ADR-035): createPgOutbox / createPgInbox, with outboxSchema / inboxSchema for the
 * service's migration. (The better-sqlite3 kits were removed in 0.44.0: every service runs on PostgreSQL.)
 *
 *   const events = createEventsClient(client, { source: 'live' });
 *   const outbox = createPgOutbox(db, { events });
 *   await db.tx(async (t) => {
 *       await t.exec(sql`UPDATE streams SET is_live = true WHERE id = ${id}`);
 *       await outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject, payload });
 *   });                         // the event exists if and only if the change committed
 *   outbox.start();             // relay: publishes due rows, marks them sent, backs off on failure
 *
 *   const inbox = createPgInbox(db);
 *   await inbox.once('network', event.event_id, async (t) => { ...writes on t... });
 *
 * Delivery is at least once: a crash between publish and mark-sent republishes the same event_id,
 * which OpenVibe.Events answers as a duplicate. A 4xx other than 401/408/409/425/429 is permanent
 * (the row is marked rejected and never retried), and so is Events' 409 events.loop_detected (a trace that already
 * carries too many hops of that type is refused for good: retrying it only repeats the refusal); anything else is
 * retried with backoff.
 */

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;
const TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RETRYABLE_4XX = new Set([401, 408, 409, 425, 429]);
const MAX_TIMER_MS = 2 ** 31 - 1;   // the longest delay setTimeout keeps
// An idle relay's longest wait by default. A row this process commits through enqueue wakes the relay at once; a row
// written by another process (a second process on the table, an operator script) is seen within this long. No
// LISTEN/NOTIFY: LISTEN needs a session of its own, and DATABASE_URL goes through PgBouncer in transaction mode,
// which keeps none (openvibe-sdk/db: no LISTEN there); the cap is what holds for those writers. A writer elsewhere
// whose events must not wait (OpenRestream's ingest workers write openre.session.started, relayed by its coordinator)
// sets idleMaxMs: 0.
const IDLE_MAX_MS = 5000;

// Only Events refusing the envelope is permanent. A failure to get a token (no grant yet, Network
// restarting) says nothing about the event, so it is always retried.
/**
 * One relay pass at a time. A flush() while a pass runs gets the next pass, which starts after it (so it also covers rows
 * committed after that pass claimed); every call in the meantime shares that next pass. flush.idle() settles with both.
 */
function serialFlush(pass) {
    let current = null; let next = null;
    const flush = () => {
        if (!current) { current = pass().finally(() => { current = null; }); return current; }
        if (!next) next = current.catch(() => {}).then(() => { next = null; return flush(); });
        return next;
    };
    flush.idle = () => (next || current || Promise.resolve()).catch(() => {});
    return flush;
}

function isPermanent(err) {
    const s = err && err.status;
    if (err && typeof err.url === 'string' && /\/oauth\/token(\?|$)/.test(err.url)) return false;
    if (s === 409 && err.code === 'events.loop_detected') return true;
    return Number.isInteger(s) && s >= 400 && s < 500 && !RETRYABLE_4XX.has(s);
}

/** The outbox table's DDL, for a service migration (the runtime role cannot create tables). */
function outboxSchema(table = 'event_outbox') {
    if (!TABLE_RE.test(table)) throw new TypeError('bad outbox table name');
    return `CREATE TABLE IF NOT EXISTS ${table} (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id        text NOT NULL UNIQUE,
    envelope        jsonb NOT NULL,
    traceparent     text,
    created_at      bigint NOT NULL,
    attempts        integer NOT NULL DEFAULT 0,
    next_attempt_at bigint NOT NULL DEFAULT 0,
    sent_at         bigint,
    seq             bigint,
    rejected_at     bigint,
    last_error      text
);
CREATE INDEX IF NOT EXISTS ${table}_due ON ${table} (next_attempt_at, id) WHERE sent_at IS NULL AND rejected_at IS NULL;
CREATE INDEX IF NOT EXISTS ${table}_sent ON ${table} (sent_at) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS ${table}_rejected ON ${table} (rejected_at) WHERE rejected_at IS NOT NULL;`;
}

/** The inbox table's DDL, for a service migration. */
function inboxSchema(table = 'idempotency_receipts') {
    if (!TABLE_RE.test(table)) throw new TypeError('bad inbox table name');
    return `CREATE TABLE IF NOT EXISTS ${table} (
    consumer     text NOT NULL,
    event_id     text NOT NULL,
    processed_at bigint NOT NULL,
    PRIMARY KEY (consumer, event_id)
);
${receiptIndexSql(table)};`;
}

/**
 * createPgOutbox(db, { events }) on an openvibe-sdk/db handle. enqueue takes the caller's transaction handle,
 * so the event exists if and only if the change commits:
 *
 *   await db.tx(async (t) => {
 *       await t.exec(sql`UPDATE streams SET is_live = true WHERE id = ${id}`);
 *       await outbox.enqueue(t, { event_type: 'live.stream.started', actor, subject, payload });
 *   });
 *   outbox.kick();
 *
 * The relay claims due rows with a short lease (FOR UPDATE SKIP LOCKED), so any number of processes and hosts
 * relay one table without double-sending; a relay that dies mid-batch leaves its rows to the next after the
 * lease. Delivery stays at least once (Events answers a repeated event_id as a duplicate).
 */
/**
 * A count kept for keepMs, shared by callers at the same moment. pending() and rejected() count the outbox table
 * (rejected rows have no index, so a large outbox is read whole: 115 ms on Deals, 45 ms on Search, 2026-11-02),
 * and the metric gauges and readiness ask on every scrape and probe.
 */
function keptCount(read, keepMs, now) {
    let kept = null;
    return () => {
        if (!(keepMs > 0)) return read();
        const t = now();
        if (kept && (kept.pending || t - kept.at < keepMs)) return kept.pending || Promise.resolve(kept.value);
        const pending = Promise.resolve().then(read);
        kept = { at: t, pending };
        return pending.then((value) => { if (kept && kept.pending === pending) kept = { at: t, value }; return value; },
            (err) => { if (kept && kept.pending === pending) kept = null; throw err; });
    };
}

function createPgOutbox(db, {
    events, table = 'event_outbox', batchSize = 50, intervalMs = 1000, leaseMs = 60000,
    backoffMs = [1000, 5000, 30000, 120000, 600000], now = () => Date.now(), onError = null,
    // How long pending() and rejected() keep their count: 30 s in production (NODE_ENV), every call counts elsewhere.
    countsCacheMs = process.env.NODE_ENV === 'production' ? 30000 : 0,
    // The longest wait between looks that find nothing: IDLE_MAX_MS (5 s) unless set. Each empty look doubles the wait
    // up to it; a look that finds rows, kick(), a commit that enqueued a row through this outbox and a retry coming due
    // bring it back to intervalMs. idleMaxMs: 0 (or anything not above intervalMs) is off: every look comes intervalMs
    // after the last. An empty look every 1-2 s was the most expensive statement on production's database (Run, 1.8
    // million runs 11-18 to 12-30, 38 ms each), and about sixty outboxes asked it all day.
    idleMaxMs = Math.max(intervalMs, IDLE_MAX_MS),
} = {}) {
    if (!db || typeof db.query !== 'function' || typeof db.tx !== 'function') throw new TypeError('an openvibe-sdk/db handle is required');
    if (!events || typeof events.publish !== 'function' || typeof events.prepare !== 'function') {
        throw new TypeError('events must be an openvibe-sdk events client (createEventsClient)');
    }
    if (!TABLE_RE.test(table)) throw new TypeError('bad outbox table name');
    let timer = null; let running = false;
    // Node runs a timer longer than 2^31-1 ms after 1 ms: an idleMaxMs past it (Infinity, "only when woken") would turn
    // a long-idle relay into a look every millisecond, so the wait stops there.
    const longest = Math.min(idleMaxMs, MAX_TIMER_MS);
    const idles = longest > intervalMs;
    let wait = intervalMs;          // the wait after the last look: intervalMs, or longer after empty looks
    let retryAt = Infinity;         // the soonest a row this relay put back may be tried again
    let wakes = 0;                  // commits that wrote a row: a look already under way may have missed them
    // A commit that wrote a row: if the relay waits longer than intervalMs, look now (else the next look is close).
    const wake = () => { wakes += 1; if (running && wait > intervalMs) { wait = intervalMs; schedule(0); } };
    const backoff = (attempts) => backoffMs[Math.min(attempts, backoffMs.length - 1)];
    // A 429 (Events' per-actor limit) pauses the whole relay until the limit's window reopens (its
    // retry_after_seconds, else a minute): every row it would claim next is under the same limit, so a burst (a
    // re-index) was refused on every tick for the rest of the minute (Search, 935 refusals on 2026-10-23).
    let pausedUntil = 0;
    const pauseMs = (err) => {
        const s = Number(err && err.problem && err.problem.retry_after_seconds);
        return (Number.isFinite(s) && s > 0 ? Math.min(s, 3600) : 60) * 1000;
    };

    async function enqueue(t, envelope, { traceparent } = {}) {
        if (!t || typeof t.query !== 'function' || typeof t.tx !== 'function') throw new TypeError('outbox.enqueue(t, …): pass the transaction handle db.tx gives you');
        const m = traceparent && TRACEPARENT_RE.exec(traceparent);
        const env = events.prepare(envelope, { traceId: m ? m[1] : undefined, now: now() });
        await t.query(`INSERT INTO ${table} (event_id, envelope, traceparent, created_at) VALUES ($1, $2, $3, $4)`, [env.event_id, JSON.stringify(env), m ? traceparent : null, now()]);
        if (idles && typeof t.afterCommit === 'function') t.afterCommit(wake);
        return env;
    }

    async function claim() {
        const t = now();
        const rows = await db.many(`UPDATE ${table} SET next_attempt_at = $1
            WHERE id IN (SELECT id FROM ${table} WHERE sent_at IS NULL AND rejected_at IS NULL AND next_attempt_at <= $2
                         ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED)
            RETURNING id, event_id, envelope, traceparent, attempts`, [t + leaseMs, t, batchSize]);
        // UPDATE … RETURNING has no order: publish in the order the rows were written.
        return rows.sort((a, b) => Number(a.id) - Number(b.id));
    }

    async function markFailure(row, err) {
        const message = String((err && err.message) || err).slice(0, 500);
        if (isPermanent(err)) await db.query(`UPDATE ${table} SET rejected_at = $1, attempts = attempts + 1, last_error = $2 WHERE id = $3`, [now(), message, row.id]);
        else {
            const at = now() + backoff(row.attempts);
            await db.query(`UPDATE ${table} SET attempts = attempts + 1, next_attempt_at = $1, last_error = $2 WHERE id = $3`, [at, message, row.id]);
            retryAt = Math.min(retryAt, at);
        }
        if (onError) { try { onError(err, row); } catch { /* reporting must not break the relay */ } }
    }

    async function publishRows(rows) {
        const stats = { sent: 0, failed: 0, rejected: 0 };
        const envelopes = rows.map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));
        const traceparent = rows[0].traceparent || undefined;
        try {
            await events.publish(rows.length === 1 ? envelopes[0] : envelopes, { traceparent });
            // Events hands out no sequence number (ADR-042): the `seq` column, where a table still has one, stays empty.
            await db.query(`UPDATE ${table} SET sent_at = $1, attempts = attempts + 1, last_error = NULL WHERE id = ANY($2::bigint[])`,
                [now(), rows.map((r) => r.id)]);
            stats.sent += rows.length;
        } catch (err) {
            if (err && err.status === 429) pausedUntil = now() + pauseMs(err);
            if (rows.length > 1 && isPermanent(err)) {
                for (const row of rows) { const s = await publishRows([row]); stats.sent += s.sent; stats.failed += s.failed; stats.rejected += s.rejected; }
            } else {
                for (const row of rows) await markFailure(row, err);
                if (isPermanent(err)) stats.rejected += rows.length; else stats.failed += rows.length;
            }
        }
        return stats;
    }

    async function doFlush() {
        const total = { sent: 0, failed: 0, rejected: 0 };
        // A retry that is due is covered by this look once its claim answers: a claim that fails (a dropped connection)
        // leaves it due, so the next look still comes after intervalMs.
        let due = now() >= retryAt;
        let looked = false; let found = false; const seen = wakes;
        for (;;) {
            if (now() < pausedUntil) break;
            looked = true;
            const rows = await claim();
            if (due) { retryAt = Infinity; due = false; }
            if (!rows.length) break;
            found = true;
            const s = await publishRows(rows);
            total.sent += s.sent; total.failed += s.failed; total.rejected += s.rejected;
            if (s.failed || rows.length < batchSize) break;
        }
        // A paused relay asked nothing, so its wait stays as it was.
        if (looked) wait = found || !idles || wakes !== seen ? intervalMs : Math.min(longest, wait * 2);
        return total;
    }
    /** The wait before the next look: the current wait, but never past a retry this relay set (nor under intervalMs). */
    const nextWait = () => Math.max(intervalMs, Math.min(wait, retryAt - now()));
    const flush = serialFlush(doFlush);
    // The relay's timers run in the async context the outbox was made in (a service's boot), never the caller's.
    // kick() is often called inside a transaction that stays open (an inbox handler that goes on fanning out): a
    // timer made there inherited it through openvibe-sdk/db's AsyncLocalStorage, so its ticks ran inside that
    // transaction on its connection, and when the connection died mid-transaction every tick failed until the
    // handler finished ("Client was closed and is not queryable" on OpenVibe.Network, 2026-10-16, for about a
    // minute after each go-live notice).
    const home = new AsyncResource('openvibe-outbox');
    function schedule(ms) {
        if (!running) return;
        clearTimeout(timer);
        timer = home.runInAsyncScope(() => setTimeout(async () => {
            timer = null;
            try { await flush(); } catch (err) { if (onError) { try { onError(err); } catch { /* ignore */ } } }
            schedule(nextWait());
        }, ms));
        if (timer.unref) timer.unref();
    }
    return {
        schema: () => outboxSchema(table),
        /** Create the table where the handle may (tests, PGlite); services put schema() in a migration. */
        ensureSchema: () => db.query(outboxSchema(table)),
        enqueue, flush,
        start() { if (!running) { running = true; wait = intervalMs; schedule(0); } },   // the first look is at once
        stop() { running = false; clearTimeout(timer); timer = null; return flush.idle(); },
        kick() { wait = intervalMs; schedule(0); },
        /** A row this process committed past enqueue (its own INSERT, the usage reporter): look now if the outbox rests. */
        wake,
        pending: keptCount(() => db.value(`SELECT count(*) FROM ${table} WHERE sent_at IS NULL AND rejected_at IS NULL`), countsCacheMs, now),
        rejected: keptCount(() => db.value(`SELECT count(*) FROM ${table} WHERE rejected_at IS NOT NULL`), countsCacheMs, now),
        prune: (olderThanMs = 7 * 24 * 60 * 60 * 1000) => db.exec(`DELETE FROM ${table} WHERE sent_at IS NOT NULL AND sent_at < $1`, [now() - olderThanMs]),
    };
}

/**
 * createPgInbox(db): run fn once per (consumer, eventId), in one transaction with its receipt.
 *   const r = await inbox.once('network', event.event_id, async (t) => { … writes with t … });   // { duplicate, result }
 */
function createPgInbox(db, { table = 'idempotency_receipts', now } = {}) {
    if (!db || typeof db.tx !== 'function') throw new TypeError('an openvibe-sdk/db handle is required');
    if (!TABLE_RE.test(table)) throw new TypeError('bad inbox table name');
    return {
        schema: () => inboxSchema(table),
        ensureSchema: () => db.query(inboxSchema(table)),
        async once(consumer, eventId, fn) {
            if (!consumer || !eventId) throw new TypeError('consumer and eventId are required');
            return db.tx(async (t) => {
                // Retention uses the database clock too. An explicitly injected clock remains
                // available for deterministic fixtures, not the default service wall clock. A
                // backwards jump in the database's clock must not make a fresh receipt ancient.
                const n = now
                    ? await t.exec(`INSERT INTO ${table} (consumer, event_id, processed_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [String(consumer), String(eventId), now()])
                    : await t.exec(`INSERT INTO ${table} (consumer, event_id, processed_at)
                        VALUES ($1, $2, GREATEST(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint, $3::bigint)) ON CONFLICT DO NOTHING`, [String(consumer), String(eventId), steadyNow()]);
                if (n === 0) return { duplicate: true };
                return { duplicate: false, result: await fn(t) };
            });
        },
        seen: async (consumer, eventId) => Boolean(await db.maybe(`SELECT 1 FROM ${table} WHERE consumer = $1 AND event_id = $2`, [String(consumer), String(eventId)])),
    };
}

module.exports = { createPgOutbox, createPgInbox, outboxSchema, inboxSchema, isPermanent };
