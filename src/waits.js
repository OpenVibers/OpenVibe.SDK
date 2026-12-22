'use strict';
/**
 * openvibe-sdk/events (server): durable waits on the service's own PostgreSQL database (an openvibe-sdk/db handle).
 *
 * A wait is a record, not a running loop: a task that waits for an Events topic or a time is parked in a row, nothing
 * polls, and it wakes exactly once — when a verified event matches, when the person says Wake now, or when its
 * deadline passes. Any number of processes may offer events and sweep deadlines on one table; a wait still ends once.
 *
 *   const waits = createPgWaits(db, { onEnd: async (wait, t) => resumeTask(t, wait) });   // waitsSchema() in a migration
 *   const w = await waits.create({ owner: 'user:usr_…', ref: 'tsk_…', until: { topic: 'live.stream.started' },
 *       filter: { 'payload.channel.subject.id': 'usr_…' }, timeoutMs: 3600000, line: 'Waiting for the stream to start' });
 *   await waits.topics();                  // the open topic patterns, one Events subscription each
 *   await waits.offer(envelope);           // a VERIFIED delivery (verifyDelivery) → the waits it woke, each once
 *   await waits.expire();                  // deadlines due → each wait once: event waits time out, time waits wake
 *   await waits.wake(owner, id); await waits.cancel(owner, id);       // Wake now / Stop waiting, the owner's own only
 *
 * One deadline decides. deadline_ms is the only clock: before it, an event, the person or Stop waiting may end the
 * wait; at or after it, only the deadline does (an event wait times out, a time wait wakes), whether the sweeper
 * has run yet or not. Wake now or Stop waiting on a wait past its deadline ends it as the deadline says and returns
 * that, so every process reaches the same outcome.
 *
 * Handing on an ended wait is durable. With onEnd(wait, t), the continuation runs in the same transaction as the
 * transition and the wait is acknowledged with it: they commit together or not at all, so a crash never loses an ended
 * wait and never hands it on twice. Without onEnd, the process that ended a wait holds it for leaseMs and acknowledges
 * it with ack(id) once handed on; redeliver() gives an unacknowledged wait whose lease lapsed (its process died) to
 * one other process.
 *
 * What wakes a wait never widens it: the event is matched, and only its event_id, event_type and time are kept
 * (woken_by). Its payload is never stored, and the caller gets back the wait, not the event's instructions.
 */
const { ulid } = require('./core/ids');
const { OpenVibeError } = require('./core/errors');

const TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TOPIC_RE = /^[a-z0-9_]+(\.[a-z0-9_*]+)+$/;
const EVENT_TYPE_RE = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;
const PATH_RE = /^(payload(\.[A-Za-z0-9_]{1,64}){1,6}|subject\.(id|type)|actor\.(id|type)|source|trace_id)$/;
const WAIT_ID_RE = /^wai_[0-9A-HJKMNP-TV-Z]{26}$/;
/** RFC 3339 with an explicit offset: a time without one is read in the host's zone, so it would mean two things. */
const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ON_TIMEOUT = ['ask', 'retry', 'fail'];
const ROW = 'id, owner, ref, kind, topic, from_ms, filter, deadline_ms, on_timeout, line, status, woken_by, created_at, updated_at, finished_at, lease_until, deliveries, acked_at';

/** The waits table's DDL, for a service migration (the runtime role cannot create tables). */
function waitsSchema(table = 'event_waits') {
    if (!TABLE_RE.test(table)) throw new TypeError('bad waits table name');
    return `CREATE TABLE IF NOT EXISTS ${table} (
    id          text PRIMARY KEY,
    owner       text NOT NULL,
    ref         text,
    kind        text NOT NULL,
    topic       text,
    from_ms     bigint,
    filter      jsonb NOT NULL DEFAULT '{}',
    deadline_ms bigint NOT NULL,
    on_timeout  text,
    line        text NOT NULL,
    status      text NOT NULL DEFAULT 'waiting',
    woken_by    jsonb,
    created_at  bigint NOT NULL,
    updated_at  bigint NOT NULL,
    finished_at bigint,
    lease_until bigint,
    deliveries  integer NOT NULL DEFAULT 0,
    acked_at    bigint
);
CREATE INDEX IF NOT EXISTS ${table}_topic ON ${table} (split_part(topic, '.', 1)) WHERE status = 'waiting' AND topic IS NOT NULL;
CREATE INDEX IF NOT EXISTS ${table}_due ON ${table} (deadline_ms) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS ${table}_owner ON ${table} (owner, created_at) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS ${table}_unacked ON ${table} (lease_until) WHERE status <> 'waiting' AND acked_at IS NULL;`;
}

/** 'live.*' matches live.stream.started; a * stands for one or more segments, as Events' subscriptions do. */
function topicMatches(pattern, type) {
    const seg = '[a-z0-9_]+';
    const parts = String(pattern).split('.').map((p) => (p === '*' ? `${seg}(?:\\.${seg})*` : p.replace(/[^a-z0-9_]/g, '')));
    return new RegExp(`^${parts.join('\\.')}$`).test(String(type));
}

function pick(envelope, path) {
    let v = envelope;
    for (const k of path.split('.')) {
        if (v === null || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, k)) return undefined;
        v = v[k];
    }
    return v;
}

/** Every clause must hold: the value at the path equals the clause's value, or one of its values. */
function filterMatches(filter, envelope) {
    for (const [path, want] of Object.entries(filter || {})) {
        const got = pick(envelope, path);
        if (got === undefined || got === null || typeof got === 'object') return false;
        if (!(Array.isArray(want) ? want : [want]).some((w) => w === got)) return false;
    }
    return true;
}

/** An RFC 3339 date-time with an offset, on a real calendar day → epoch ms; anything else → NaN. */
function parseDateTime(v) {
    if (typeof v !== 'string') return NaN;
    const m = DATE_TIME_RE.exec(v);
    if (!m) return NaN;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const day = new Date(Date.UTC(y, mo - 1, d));
    if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return NaN;
    return Date.parse(v);
}

const invalid = (detail) => new OpenVibeError({ code: 'events.wait_invalid', status: 422, detail });
const isPlain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o)
    && (Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null);
const text = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !CONTROL_RE.test(v);

function checkFilter(filter) {
    if (filter == null) return {};
    if (!isPlain(filter)) throw invalid('filter is an object of path: value');
    const entries = Object.entries(filter);
    if (entries.length > 8) throw invalid('a filter has at most eight clauses');
    const scalar = (v) => (typeof v === 'string' && v.length <= 200 && !v.includes('\u0000')) || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean';
    for (const [path, v] of entries) {
        if (!PATH_RE.test(path)) throw invalid(`filter path "${path}" is not one a wait may read`);
        if (Array.isArray(v) ? !(v.length > 0 && v.length <= 12 && v.every(scalar)) : !scalar(v)) throw invalid(`filter value for "${path}" must be a short scalar or up to twelve of them`);
    }
    return filter;
}

function positiveInt(name, v) {
    if (!Number.isSafeInteger(v) || v < 1) throw new TypeError(`${name} is a whole number of at least 1`);
    return v;
}

function limitOf(name, v, max) {
    if (!Number.isSafeInteger(v) || v < 1 || v > max) throw new TypeError(`${name} is a whole number from 1 to ${max}`);
    return v;
}

/**
 * createPgWaits(db, opts) → { create, offer, expire, wake, cancel, ack, redeliver, get, list, topics, schema, ensureSchema }.
 * minMs/maxMs bound an event wait's timeout (default 1 minute and 7 days); perOwner bounds one owner's open waits (20).
 * onEnd(wait, t) is the continuation, run in the transition's own transaction; leaseMs (5 minutes) is how long the
 * process that ended a wait holds it before redeliver() may hand it to another, when there is no onEnd.
 */
function createPgWaits(db, { table = 'event_waits', now = () => Date.now(), minMs = 60_000, maxMs = 7 * 24 * 3600_000, perOwner = 20, leaseMs = 5 * 60_000, onEnd = null } = {}) {
    if (!db || typeof db.tx !== 'function' || typeof db.many !== 'function') throw new TypeError('an openvibe-sdk/db handle is required');
    if (!TABLE_RE.test(table)) throw new TypeError('bad waits table name');
    if (typeof now !== 'function') throw new TypeError('now is a function returning epoch milliseconds');
    positiveInt('minMs', minMs); positiveInt('maxMs', maxMs); positiveInt('perOwner', perOwner); positiveInt('leaseMs', leaseMs);
    if (maxMs < minMs) throw new TypeError('maxMs is at least minMs');
    if (onEnd != null && typeof onEnd !== 'function') throw new TypeError('onEnd is a function (wait, t)');
    const defaultTimeout = Math.min(Math.max(15 * 60_000, minMs), maxMs);
    /** The one clock every decision reads: whole epoch milliseconds, or nothing is decided. */
    const clock = () => {
        const t = now();
        if (!Number.isSafeInteger(t) || t < 0) throw new TypeError('now() must return whole epoch milliseconds');
        return t;
    };
    const iso = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
    const view = (r) => r && ({
        id: r.id, owner: r.owner, ref: r.ref, kind: r.kind,
        until: r.kind === 'event' ? { topic: r.topic, from: iso(r.from_ms) } : { at: iso(r.deadline_ms) },
        filter: r.filter || {}, deadline_at: iso(r.deadline_ms), on_timeout: r.on_timeout, line: r.line, status: r.status,
        woken_by: r.woken_by || null, created_at: iso(r.created_at), updated_at: iso(r.updated_at), finished_at: iso(r.finished_at),
        deliveries: Number(r.deliveries) || 0, acked_at: iso(r.acked_at),
    });

    /** An ending before the deadline (an event, the person, Stop waiting): a wait already ended or due is left alone (null). */
    const finish = (q, where, args, status, wokenBy, at) => q.maybe(
        `UPDATE ${table} SET status = $1, woken_by = $2, updated_at = $3, finished_at = $3, lease_until = $4, deliveries = 1
          WHERE ${where} AND status = 'waiting' AND deadline_ms > $3 RETURNING ${ROW}`,
        [status, wokenBy == null ? null : JSON.stringify(wokenBy), at, at + leaseMs, ...args]);
    /** The deadline's ending, for waits at or past it: an event wait times out, a time wait wakes. */
    const DEADLINE_SET = `status = CASE WHEN kind = 'time' THEN 'woken' ELSE 'timed_out' END,
                    woken_by = CASE WHEN kind = 'time' THEN jsonb_build_object('by', 'time', 'at', $2::text) ELSE NULL END,
                    updated_at = $1, finished_at = $1, lease_until = $3, deliveries = 1`;
    const byDeadline = (q, where, args, at) => q.maybe(
        `UPDATE ${table} SET ${DEADLINE_SET} WHERE ${where} AND status = 'waiting' AND deadline_ms <= $1 RETURNING ${ROW}`,
        [at, iso(at), at + leaseMs, ...args]);

    /**
     * Hand on one transition. With onEnd: the transition, the continuation and the acknowledgement are one
     * transaction. Without: the row comes back leased to this process, to be acknowledged with ack(id).
     */
    async function deliver(transition) {
        if (!onEnd) return view(await transition(db));
        return db.tx(async (t) => {
            const row = await transition(t);
            if (!row) return null;
            await onEnd(view(row), t);
            return view(await t.one(`UPDATE ${table} SET acked_at = $2, lease_until = NULL WHERE id = $1 RETURNING ${ROW}`, [row.id, clock()]));
        });
    }

    async function create(input) {
        if (!isPlain(input)) throw invalid('create takes { owner, until, line, … }');
        const known = ['owner', 'ref', 'until', 'filter', 'timeoutMs', 'onTimeout', 'line'];
        for (const k of Object.keys(input)) if (!known.includes(k)) throw invalid(`create does not take "${k}"`);
        const { owner, ref = null, until, filter = null, line } = input;
        if (!text(owner, 200)) throw invalid('owner names whose wait it is, 1 to 200 characters');
        if (ref != null && !text(ref, 200)) throw invalid('ref is the caller\'s own id, 1 to 200 characters');
        if (typeof line !== 'string' || !line.trim() || line.length > 200 || CONTROL_RE.test(line)) throw invalid('line says what is awaited, 1 to 200 characters on one line');
        if (!isPlain(until)) throw invalid('until is { topic } or { at }');
        const hasTopic = until.topic !== undefined, hasAt = until.at !== undefined;
        if (hasTopic === hasAt) throw invalid('until is either { topic } or { at }, never both');
        const at = clock();
        let kind, topic = null, fromMs = null, deadline, onTimeout = null;
        if (hasTopic) {
            for (const k of Object.keys(until)) if (k !== 'topic' && k !== 'from') throw invalid(`an event wait's until does not take "${k}"`);
            if (typeof until.topic !== 'string' || until.topic.length > 200 || !TOPIC_RE.test(until.topic)) throw invalid('until.topic is an Events topic such as live.stream.started or codes.task.*');
            const timeoutMs = input.timeoutMs === undefined ? defaultTimeout : input.timeoutMs;
            if (!Number.isSafeInteger(timeoutMs) || timeoutMs < minMs || timeoutMs > maxMs) throw invalid(`timeoutMs is a whole number of milliseconds from ${minMs} to ${maxMs}`);
            onTimeout = input.onTimeout === undefined ? 'ask' : input.onTimeout;
            if (!ON_TIMEOUT.includes(onTimeout)) throw invalid(`onTimeout is one of ${ON_TIMEOUT.join(', ')}`);
            kind = 'event'; topic = until.topic; deadline = at + timeoutMs;
            fromMs = until.from === undefined || until.from === null ? at : parseDateTime(until.from);
            if (!Number.isFinite(fromMs)) throw invalid('until.from is an RFC 3339 date-time with its offset, such as 2026-12-22T10:00:00Z');
            if (fromMs >= deadline) throw invalid('until.from is before the wait\'s deadline');
        } else {
            for (const k of Object.keys(until)) if (k !== 'at') throw invalid(`a time wait's until does not take "${k}"`);
            for (const k of ['timeoutMs', 'onTimeout']) if (input[k] !== undefined) throw invalid(`a time wait ends at until.at; it takes no ${k}`);
            if (filter != null) throw invalid('a time wait has no filter');
            kind = 'time'; deadline = parseDateTime(until.at);
            if (!Number.isFinite(deadline)) throw invalid('until.at is an RFC 3339 date-time with its offset, such as 2026-12-22T10:00:00Z');
            if (deadline <= at || deadline > at + maxMs) throw invalid('until.at is a future time within the longest wait');
        }
        const clauses = checkFilter(filter);
        return db.tx(async (t) => {
            // One owner's creates queue on one lock, so two at once cannot both pass the bound.
            await t.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${table}:${owner}`]);
            const open = Number(await t.value(`SELECT count(*) FROM ${table} WHERE owner = $1 AND status = 'waiting'`, [owner]));
            if (open >= perOwner) throw new OpenVibeError({ code: 'events.wait_limit', status: 429, detail: `at most ${perOwner} open waits` });
            return view(await t.one(
                `INSERT INTO ${table} (id, owner, ref, kind, topic, from_ms, filter, deadline_ms, on_timeout, line, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11) RETURNING ${ROW}`,
                [`wai_${ulid(at)}`, owner, ref, kind, topic, fromMs, JSON.stringify(clauses), deadline, onTimeout, line.trim(), at]));
        });
    }

    /**
     * Offer one event. Pass only an envelope whose delivery signature was verified; the event is matched, never
     * trusted. A wait ends once, so the same event offered again (a redelivery) wakes nothing more. With onEnd, a
     * continuation that throws leaves its wait waiting and the error is thrown after the other waits are handed on, so
     * the delivery fails and Events redelivers it.
     */
    async function offer(envelope) {
        if (!isPlain(envelope)) throw new TypeError('offer takes an events envelope');
        const { event_type: type, event_id: eventId } = envelope;
        if (typeof type !== 'string' || type.length > 200 || !EVENT_TYPE_RE.test(type)) throw new TypeError('offer: event_type is an Events topic such as live.stream.started');
        if (!text(eventId, 128)) throw new TypeError('offer: event_id is 1 to 128 characters');
        const eventMs = parseDateTime(envelope.timestamp);
        if (!Number.isFinite(eventMs)) throw new TypeError('offer: timestamp is an RFC 3339 date-time with its offset');
        const at = clock();
        const rows = await db.many(
            `SELECT ${ROW} FROM ${table} WHERE status = 'waiting' AND topic IS NOT NULL AND split_part(topic, '.', 1) = $1 AND deadline_ms > $2`,
            [type.split('.')[0], at]);
        const woken = [];
        let failure = null;
        for (const r of rows) {
            if (!topicMatches(r.topic, type)) continue;
            if (eventMs < Number(r.from_ms)) continue;
            if (!filterMatches(r.filter, envelope)) continue;
            const wokenBy = { by: 'event', event_id: eventId, event_type: type, at: iso(at) };
            try {
                const done = await deliver((q) => finish(q, 'id = $5', [r.id], 'woken', wokenBy, at));
                if (done) woken.push(done);
            } catch (err) { failure = failure || err; }
        }
        if (failure) throw failure;
        return woken;
    }

    /** Deadlines due, each claimed by one process: an event wait times out (its on_timeout says what next), a time wait wakes. */
    async function expire({ limit = 100 } = {}) {
        limitOf('limit', limit, 1000);
        const at = clock();
        const due = `id IN (SELECT id FROM ${table} WHERE status = 'waiting' AND deadline_ms <= $1 AND NOT (id = ANY($4::text[]))
                            ORDER BY deadline_ms, id LIMIT $5 FOR UPDATE SKIP LOCKED)`;
        if (!onEnd) {
            const rows = await db.many(
                `UPDATE ${table} SET ${DEADLINE_SET} WHERE ${due} AND status = 'waiting' AND deadline_ms <= $1 RETURNING ${ROW}`,
                [at, iso(at), at + leaseMs, [], limit]);
            return rows.map(view);
        }
        // One transaction per wait, so one continuation that fails holds back only its own wait.
        const ended = [], skip = [];
        let failure = null;
        while (ended.length + skip.length < limit) {
            let claimed = null;
            try {
                const w = await deliver(async (q) => { claimed = await byDeadline(q, due, [skip, 1], at); return claimed; });
                if (!w) break;
                ended.push(w);
            } catch (err) {
                if (!claimed) throw err;
                skip.push(claimed.id); failure = failure || err;
            }
        }
        if (failure) throw failure;
        return ended;
    }

    /** The owner's own open wait, ended by the person; past its deadline it ends as the deadline says. */
    const settleMine = (owner, id, status, wokenBy) => {
        if (!text(owner, 200)) throw new TypeError('owner is 1 to 200 characters');
        if (typeof id !== 'string' || !WAIT_ID_RE.test(id)) return Promise.resolve(null);
        const at = clock();
        return deliver(async (q) => (await finish(q, 'id = $5 AND owner = $6', [id, owner], status, wokenBy && wokenBy(at), at))
            || byDeadline(q, 'id = $4 AND owner = $5', [id, owner], at));
    };
    const mine = async (owner, id) => {
        if (!text(owner, 200)) throw new TypeError('owner is 1 to 200 characters');
        if (typeof id !== 'string' || !WAIT_ID_RE.test(id)) return null;
        return db.maybe(`SELECT ${ROW} FROM ${table} WHERE id = $1 AND owner = $2`, [id, owner]);
    };

    /**
     * Ended waits whose handing on was never acknowledged and whose lease lapsed (the process that ended them
     * stopped): each to one process, leased again. With onEnd, each is handed on and acknowledged in one transaction.
     */
    async function redeliver({ limit = 100 } = {}) {
        limitOf('limit', limit, 1000);
        const at = clock();
        const lapsed = `id IN (SELECT id FROM ${table} WHERE status <> 'waiting' AND acked_at IS NULL AND lease_until <= $1
                               AND NOT (id = ANY($3::text[])) ORDER BY lease_until, id LIMIT $4 FOR UPDATE SKIP LOCKED)`;
        const claim = (q, skip, n) => q.many(
            `UPDATE ${table} SET lease_until = $2, deliveries = deliveries + 1 WHERE ${lapsed} AND acked_at IS NULL RETURNING ${ROW}`,
            [at, at + leaseMs, skip, n]);
        if (!onEnd) return (await claim(db, [], limit)).map(view);
        const handed = [], skip = [];
        let failure = null;
        while (handed.length + skip.length < limit) {
            let claimed = null;
            try {
                const w = await deliver(async (q) => { claimed = (await claim(q, skip, 1))[0] || null; return claimed; });
                if (!w) break;
                handed.push(w);
            } catch (err) {
                if (!claimed) throw err;
                skip.push(claimed.id); failure = failure || err;
            }
        }
        if (failure) throw failure;
        return handed;
    }

    return {
        create, offer, expire, redeliver,
        /** Wake now: the owner's own open wait, by the person. Another owner's wait, or one already ended, is null. */
        wake: (owner, id) => settleMine(owner, id, 'woken', (at) => ({ by: 'person', at: iso(at) })),
        /** Stop waiting: the owner's own open wait ends cancelled. */
        cancel: (owner, id) => settleMine(owner, id, 'cancelled', null),
        /** The ended wait was handed on: true the first time, false if it was already acknowledged (or is not ended). */
        async ack(id) {
            if (typeof id !== 'string' || !WAIT_ID_RE.test(id)) throw new TypeError('ack takes a wait id');
            const r = await db.maybe(
                `UPDATE ${table} SET acked_at = $2, lease_until = NULL WHERE id = $1 AND status <> 'waiting' AND acked_at IS NULL RETURNING id`,
                [id, clock()]);
            return Boolean(r);
        },
        get: async (owner, id) => view(await mine(owner, id)),
        async list(owner, { open = true, limit = 50 } = {}) {
            if (!text(owner, 200)) throw new TypeError('owner is 1 to 200 characters');
            if (typeof open !== 'boolean') throw new TypeError('open is true or false');
            limitOf('limit', limit, 200);
            return (await db.many(
                `SELECT ${ROW} FROM ${table} WHERE owner = $1 ${open ? "AND status = 'waiting'" : ''} ORDER BY created_at DESC, id DESC LIMIT $2`,
                [owner, limit])).map(view);
        },
        /** The distinct topic patterns open waits want: one Events subscription (and one cursor) each. */
        topics: async () => (await db.many(`SELECT DISTINCT topic FROM ${table} WHERE status = 'waiting' AND topic IS NOT NULL ORDER BY topic`)).map((r) => r.topic),
        schema: () => waitsSchema(table),
        ensureSchema: () => db.query(waitsSchema(table)),
    };
}

module.exports = { createPgWaits, waitsSchema, topicMatches, filterMatches };
