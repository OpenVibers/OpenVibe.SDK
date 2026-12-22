'use strict';
/**
 * openvibe-sdk/events (server): durable waits on the service's own PostgreSQL database (an openvibe-sdk/db handle).
 *
 * A wait is a record, not a running loop: a task that waits for an Events topic or a time is parked in a row, nothing
 * polls, and it wakes exactly once — when a verified event matches, when the person says Wake now, or when its
 * deadline passes. Any number of processes may offer events and sweep deadlines on one table; a wait still ends once.
 *
 *   const waits = createPgWaits(db);                                   // waitsSchema() goes in the service's migration
 *   const w = await waits.create({ owner: 'user:usr_…', ref: 'tsk_…', until: { topic: 'live.stream.started' },
 *       filter: { 'payload.channel.subject.id': 'usr_…' }, timeoutMs: 3600000, line: 'Waiting for the stream to start' });
 *   await waits.topics();                  // the open topic patterns, one Events subscription each
 *   await waits.offer(envelope);           // a VERIFIED delivery (verifyDelivery) → the waits it woke, each once
 *   await waits.expire();                  // deadlines due → each wait once: event waits time out, time waits wake
 *   await waits.wake(owner, id); await waits.cancel(owner, id);       // Wake now / Stop waiting, the owner's own only
 *
 * What wakes a wait never widens it: the event is matched, and only its event_id, event_type and time are kept
 * (woken_by). Its payload is never stored, and the caller gets back the wait, not the event's instructions.
 */
const { ulid } = require('./core/ids');
const { OpenVibeError } = require('./core/errors');

const TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TOPIC_RE = /^[a-z0-9_]+(\.[a-z0-9_*]+)+$/;
const PATH_RE = /^(payload(\.[A-Za-z0-9_]{1,64}){1,6}|subject\.(id|type)|actor\.(id|type)|source|trace_id)$/;
const ON_TIMEOUT = ['ask', 'retry', 'fail'];
const ROW = 'id, owner, ref, kind, topic, from_ms, filter, deadline_ms, on_timeout, line, status, woken_by, created_at, updated_at, finished_at';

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
    on_timeout  text NOT NULL,
    line        text NOT NULL,
    status      text NOT NULL DEFAULT 'waiting',
    woken_by    jsonb,
    created_at  bigint NOT NULL,
    updated_at  bigint NOT NULL,
    finished_at bigint
);
CREATE INDEX IF NOT EXISTS ${table}_topic ON ${table} (split_part(topic, '.', 1)) WHERE status = 'waiting' AND topic IS NOT NULL;
CREATE INDEX IF NOT EXISTS ${table}_due ON ${table} (deadline_ms) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS ${table}_owner ON ${table} (owner, created_at) WHERE status = 'waiting';`;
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

const invalid = (detail) => new OpenVibeError({ code: 'events.wait_invalid', status: 422, detail });

function checkFilter(filter) {
    if (filter == null) return {};
    if (typeof filter !== 'object' || Array.isArray(filter)) throw invalid('filter is an object of path: value');
    const entries = Object.entries(filter);
    if (entries.length > 8) throw invalid('a filter has at most eight clauses');
    const scalar = (v) => (typeof v === 'string' && v.length <= 200) || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean';
    for (const [path, v] of entries) {
        if (!PATH_RE.test(path)) throw invalid(`filter path "${path}" is not one a wait may read`);
        if (Array.isArray(v) ? !(v.length > 0 && v.length <= 12 && v.every(scalar)) : !scalar(v)) throw invalid(`filter value for "${path}" must be a short scalar or up to twelve of them`);
    }
    return filter;
}

/**
 * createPgWaits(db, opts) → { create, offer, expire, wake, cancel, get, list, topics, schema, ensureSchema }.
 * minMs/maxMs bound an event wait's timeout (default 1 minute and 7 days); perOwner bounds one owner's open waits (20).
 */
function createPgWaits(db, { table = 'event_waits', now = () => Date.now(), minMs = 60_000, maxMs = 7 * 24 * 3600_000, perOwner = 20 } = {}) {
    if (!db || typeof db.tx !== 'function' || typeof db.many !== 'function') throw new TypeError('an openvibe-sdk/db handle is required');
    if (!TABLE_RE.test(table)) throw new TypeError('bad waits table name');
    const iso = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
    const view = (r) => r && ({
        id: r.id, owner: r.owner, ref: r.ref, kind: r.kind,
        until: r.kind === 'event' ? { topic: r.topic, from: iso(r.from_ms) } : { at: iso(r.deadline_ms) },
        filter: r.filter || {}, deadline_at: iso(r.deadline_ms), on_timeout: r.on_timeout, line: r.line, status: r.status,
        woken_by: r.woken_by || null, created_at: iso(r.created_at), updated_at: iso(r.updated_at), finished_at: iso(r.finished_at),
    });
    /** The one transition out of waiting: a wait another process already ended is left alone (null). */
    const finish = (q, id, status, wokenBy, at) => q.maybe(
        `UPDATE ${table} SET status = $2, woken_by = $3, updated_at = $4, finished_at = $4 WHERE id = $1 AND status = 'waiting' RETURNING ${ROW}`,
        [id, status, wokenBy == null ? null : JSON.stringify(wokenBy), at]);

    async function create({ owner, ref = null, until, filter = null, timeoutMs = 15 * 60_000, onTimeout = 'ask', line } = {}) {
        if (typeof owner !== 'string' || !owner || owner.length > 200) throw invalid('owner names whose wait it is');
        if (ref != null && (typeof ref !== 'string' || ref.length > 200)) throw invalid('ref is the caller\'s own id, at most 200 characters');
        if (typeof line !== 'string' || !line.trim() || line.length > 200) throw invalid('line says what is awaited, 1 to 200 characters');
        if (!ON_TIMEOUT.includes(onTimeout)) throw invalid(`onTimeout is one of ${ON_TIMEOUT.join(', ')}`);
        const at = now();
        let kind, topic = null, fromMs = null, deadline;
        if (until && typeof until.topic === 'string') {
            if (!TOPIC_RE.test(until.topic) || until.topic.length > 200) throw invalid('until.topic is an Events topic such as live.stream.started or codes.task.*');
            kind = 'event'; topic = until.topic;
            fromMs = until.from == null ? at : Date.parse(until.from);
            if (!Number.isFinite(fromMs)) throw invalid('until.from is a date-time');
            deadline = at + Math.max(minMs, Math.min(Number(timeoutMs) || 0, maxMs));
        } else if (until && until.at != null) {
            kind = 'time'; deadline = Date.parse(until.at);
            if (!Number.isFinite(deadline) || deadline <= at || deadline > at + maxMs) throw invalid('until.at is a future time within the longest wait');
        } else throw invalid('until is { topic } or { at }');
        const clauses = checkFilter(filter);
        if (kind === 'time' && Object.keys(clauses).length) throw invalid('a time wait has no filter');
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
     * trusted. A wait ends once, so the same event offered again (a redelivery) wakes nothing more.
     */
    async function offer(envelope) {
        const type = envelope && envelope.event_type;
        const eventId = envelope && envelope.event_id;
        if (typeof type !== 'string' || !type || typeof eventId !== 'string' || !eventId) throw new TypeError('offer takes an events envelope with event_id and event_type');
        const at = now();
        const eventMs = Date.parse(envelope.timestamp);
        const rows = await db.many(
            `SELECT ${ROW} FROM ${table} WHERE status = 'waiting' AND topic IS NOT NULL AND split_part(topic, '.', 1) = $1 AND deadline_ms > $2`,
            [type.split('.')[0], at]);
        const woken = [];
        for (const r of rows) {
            if (!topicMatches(r.topic, type)) continue;
            if (Number.isFinite(eventMs) && eventMs < Number(r.from_ms)) continue;
            if (!filterMatches(r.filter, envelope)) continue;
            const done = await finish(db, r.id, 'woken', { by: 'event', event_id: eventId.slice(0, 128), event_type: type.slice(0, 200), at: iso(at) }, at);
            if (done) woken.push(view(done));
        }
        return woken;
    }

    /** Deadlines due, each claimed by one process: an event wait times out (its on_timeout says what next), a time wait wakes. */
    async function expire({ limit = 100 } = {}) {
        const at = now();
        const rows = await db.many(
            `UPDATE ${table} w SET status = CASE WHEN w.kind = 'time' THEN 'woken' ELSE 'timed_out' END,
                    woken_by = CASE WHEN w.kind = 'time' THEN jsonb_build_object('by', 'time', 'at', $2::text) ELSE NULL END,
                    updated_at = $1, finished_at = $1
             WHERE w.id IN (SELECT id FROM ${table} WHERE status = 'waiting' AND deadline_ms <= $1 ORDER BY deadline_ms, id LIMIT $3 FOR UPDATE SKIP LOCKED)
               AND w.status = 'waiting'
             RETURNING ${ROW}`, [at, iso(at), Math.max(1, Math.min(Number(limit) || 100, 1000))]);
        return rows.map(view);
    }

    const mine = async (owner, id) => db.maybe(`SELECT ${ROW} FROM ${table} WHERE id = $1 AND owner = $2`, [String(id), String(owner)]);
    return {
        create, offer, expire,
        /** Wake now: the owner's own open wait, by the person. Another owner's wait, or one already ended, is null. */
        async wake(owner, id) { const r = await mine(owner, id); const at = now(); return r ? view(await finish(db, r.id, 'woken', { by: 'person', at: iso(at) }, at)) : null; },
        /** Stop waiting: the owner's own open wait ends cancelled. */
        async cancel(owner, id) { const r = await mine(owner, id); return r ? view(await finish(db, r.id, 'cancelled', null, now())) : null; },
        get: async (owner, id) => view(await mine(owner, id)),
        list: async (owner, { open = true, limit = 50 } = {}) => (await db.many(
            `SELECT ${ROW} FROM ${table} WHERE owner = $1 ${open ? "AND status = 'waiting'" : ''} ORDER BY created_at DESC, id DESC LIMIT $2`,
            [String(owner), Math.max(1, Math.min(Number(limit) || 50, 200))])).map(view),
        /** The distinct topic patterns open waits want: one Events subscription (and one cursor) each. */
        topics: async () => (await db.many(`SELECT DISTINCT topic FROM ${table} WHERE status = 'waiting' AND topic IS NOT NULL ORDER BY topic`)).map((r) => r.topic),
        schema: () => waitsSchema(table),
        ensureSchema: () => db.query(waitsSchema(table)),
    };
}

module.exports = { createPgWaits, waitsSchema, topicMatches, filterMatches };
