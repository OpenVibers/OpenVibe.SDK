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
 * An HTTP condition wait (until: { url, everyMs, expect }) is a read-only check of an approved origin: check() GETs
 * each due URL at most once per everyMs across every process, never follows a redirect, sends no credentials, and
 * wakes the wait when the status (and the JSON values named) hold. Only origins in opts.httpOrigins may be asked
 * (none by default, so HTTP waits are off until a service names one); the answer's body is read, never kept.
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
const JSON_PATH_RE = /^[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64}){0,7}$/;
const ON_TIMEOUT = ['ask', 'retry', 'fail'];
/** The most of an HTTP condition's answer read to test its JSON values; a longer answer does not hold. */
const HTTP_MAX_BYTES = 64 * 1024;
const ROW = 'id, owner, ref, kind, topic, from_ms, filter, deadline_ms, on_timeout, line, status, woken_by, created_at, updated_at, finished_at, lease_until, deliveries, acked_at, http, next_check_ms, checks, last_check';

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
CREATE INDEX IF NOT EXISTS ${table}_unacked ON ${table} (lease_until) WHERE status <> 'waiting' AND acked_at IS NULL;
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS http jsonb;
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS next_check_ms bigint;
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS checks integer NOT NULL DEFAULT 0;
ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS last_check jsonb;
CREATE INDEX IF NOT EXISTS ${table}_check ON ${table} (next_check_ms) WHERE status = 'waiting' AND kind = 'http';`;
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

/** path: value clauses, at most eight; each value a short scalar or up to twelve of them. */
function checkClauses(clauses, name, pathRe) {
    if (clauses == null) return {};
    if (!isPlain(clauses)) throw invalid(`${name} is an object of path: value`);
    const entries = Object.entries(clauses);
    if (entries.length > 8) throw invalid(`${name} has at most eight clauses`);
    const scalar = (v) => (typeof v === 'string' && v.length <= 200 && !v.includes('\u0000')) || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean';
    for (const [path, v] of entries) {
        if (!pathRe.test(path)) throw invalid(`${name} path "${path}" is not one a wait may read`);
        if (Array.isArray(v) ? !(v.length > 0 && v.length <= 12 && v.every(scalar)) : !scalar(v)) throw invalid(`${name} value for "${path}" must be a short scalar or up to twelve of them`);
    }
    return clauses;
}
const checkFilter = (filter) => checkClauses(filter, 'filter', PATH_RE);

/** An approved origin: https, or http on this machine (a test stub); nothing but the origin. */
function approvedOrigin(o) {
    let u;
    try { u = new URL(o); } catch { u = null; }
    const local = u && u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    if (!u || !(u.protocol === 'https:' || local) || u.username || u.password || (u.pathname !== '/' && u.pathname !== '')
        || u.search || u.hash || String(o).replace(/\/$/, '') !== u.origin) throw new TypeError(`httpOrigins: "${o}" is not an https origin`);
    return u.origin;
}

/** Read at most max bytes of an answer's body; null when it is longer. */
async function readCapped(res, max) {
    if (!res.body || typeof res.body.getReader !== 'function') {
        const buf = Buffer.from(await res.arrayBuffer());
        return buf.length > max ? null : buf;
    }
    const reader = res.body.getReader(), parts = [];
    let n = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.byteLength;
        if (n > max) { await reader.cancel().catch(() => {}); return null; }
        parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts);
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
function createPgWaits(db, {
    table = 'event_waits', now = () => Date.now(), minMs = 60_000, maxMs = 7 * 24 * 3600_000, perOwner = 20, leaseMs = 5 * 60_000, onEnd = null,
    httpOrigins = [], httpMinEveryMs = 60_000, httpTimeoutMs = 10_000, fetch: fetchImpl = globalThis.fetch,
} = {}) {
    if (!db || typeof db.tx !== 'function' || typeof db.many !== 'function') throw new TypeError('an openvibe-sdk/db handle is required');
    if (!TABLE_RE.test(table)) throw new TypeError('bad waits table name');
    if (typeof now !== 'function') throw new TypeError('now is a function returning epoch milliseconds');
    positiveInt('minMs', minMs); positiveInt('maxMs', maxMs); positiveInt('perOwner', perOwner); positiveInt('leaseMs', leaseMs);
    if (maxMs < minMs) throw new TypeError('maxMs is at least minMs');
    if (onEnd != null && typeof onEnd !== 'function') throw new TypeError('onEnd is a function (wait, t)');
    if (!Array.isArray(httpOrigins)) throw new TypeError('httpOrigins is a list of https origins');
    const origins = new Set(httpOrigins.map(approvedOrigin));
    positiveInt('httpMinEveryMs', httpMinEveryMs); limitOf('httpTimeoutMs', httpTimeoutMs, 60_000);
    if (origins.size && typeof fetchImpl !== 'function') throw new TypeError('fetch is a function');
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
        until: r.kind === 'event' ? { topic: r.topic, from: iso(r.from_ms) }
            : r.kind === 'http' ? { url: r.http.url, every_ms: r.http.every_ms, expect: r.http.expect } : { at: iso(r.deadline_ms) },
        filter: r.filter || {}, deadline_at: iso(r.deadline_ms), on_timeout: r.on_timeout, line: r.line, status: r.status,
        woken_by: r.woken_by || null, created_at: iso(r.created_at), updated_at: iso(r.updated_at), finished_at: iso(r.finished_at),
        deliveries: Number(r.deliveries) || 0, acked_at: iso(r.acked_at),
        ...(r.kind === 'http' ? { checks: Number(r.checks) || 0, last_check: r.last_check || null } : {}),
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

    /** until: { url, everyMs?, expect?: { status?, json? } } → the stored condition; only an approved origin. */
    function checkHttp(until) {
        for (const k of Object.keys(until)) if (!['url', 'everyMs', 'expect'].includes(k)) throw invalid(`an HTTP wait's until does not take "${k}"`);
        if (!origins.size) throw invalid('no origin is approved for HTTP waits here');
        let u = null;
        if (typeof until.url === 'string' && until.url.length <= 2000 && !CONTROL_RE.test(until.url)) { try { u = new URL(until.url); } catch { u = null; } }
        if (!u || u.username || u.password || until.url.includes('#')) throw invalid('until.url is an absolute URL with no credentials or fragment');
        if (!origins.has(u.origin)) throw invalid('until.url is not on an approved origin');
        const everyMs = until.everyMs === undefined ? Math.min(Math.max(5 * 60_000, httpMinEveryMs), maxMs) : until.everyMs;
        if (!Number.isSafeInteger(everyMs) || everyMs < httpMinEveryMs || everyMs > maxMs) throw invalid(`until.everyMs is a whole number of milliseconds from ${httpMinEveryMs} to ${maxMs}`);
        const expect = until.expect == null ? {} : until.expect;
        if (!isPlain(expect)) throw invalid('until.expect is { status, json }');
        for (const k of Object.keys(expect)) if (k !== 'status' && k !== 'json') throw invalid(`until.expect does not take "${k}"`);
        const status = expect.status === undefined ? [200] : [].concat(expect.status);
        if (!status.length || status.length > 12 || !status.every((c) => Number.isInteger(c) && c >= 100 && c <= 599)) throw invalid('until.expect.status is an HTTP status or up to twelve of them');
        return { url: u.href, every_ms: everyMs, expect: { status, json: checkClauses(expect.json, 'until.expect.json', JSON_PATH_RE) } };
    }

    /** One read-only GET: { status, held } or { status: null, held: false, error }. Never the body. */
    async function probe(cond) {
        if (!origins.has(new URL(cond.url).origin)) return { status: null, held: false, error: 'not_approved' };
        let res;
        try {
            res = await fetchImpl(cond.url, {
                method: 'GET', redirect: 'manual', credentials: 'omit',
                headers: { accept: 'application/json' }, signal: AbortSignal.timeout(httpTimeoutMs),
            });
        } catch (err) {
            return { status: null, held: false, error: err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'unreachable' };
        }
        const status = res.status;
        const want = cond.expect.json || {};
        if (!cond.expect.status.includes(status) || !Object.keys(want).length) {
            if (res.body && typeof res.body.cancel === 'function') await res.body.cancel().catch(() => {});
            return { status, held: cond.expect.status.includes(status) };
        }
        let body;
        try { body = await readCapped(res, HTTP_MAX_BYTES); } catch { return { status, held: false, error: 'timeout' }; }
        if (body === null) return { status, held: false, error: 'too_large' };
        let doc;
        try { doc = JSON.parse(body.toString('utf8')); } catch { return { status, held: false, error: 'not_json' }; }
        return { status, held: doc !== null && typeof doc === 'object' && filterMatches(want, doc) };
    }

    /**
     * The HTTP condition waits due a check, each claimed by one process and checked once per everyMs: a GET of the
     * approved URL, and the wait wakes when the condition holds. Resolves to the waits it woke. With onEnd, a
     * continuation that throws leaves its wait waiting for its next check, and the error is thrown after the others.
     */
    async function check({ limit = 20 } = {}) {
        limitOf('limit', limit, 200);
        if (!origins.size) return [];
        const at = clock();
        const due = await db.many(
            `UPDATE ${table} SET next_check_ms = $1 + (http->>'every_ms')::bigint, checks = checks + 1
              WHERE id IN (SELECT id FROM ${table} WHERE status = 'waiting' AND kind = 'http' AND next_check_ms <= $1 AND deadline_ms > $1
                           ORDER BY next_check_ms, id LIMIT $2 FOR UPDATE SKIP LOCKED)
              RETURNING ${ROW}`, [at, limit]);
        const woken = [];
        let failure = null;
        for (const r of due) {
            const result = await probe(r.http);
            const t = clock();
            await db.query(`UPDATE ${table} SET last_check = $2 WHERE id = $1 AND status = 'waiting'`,
                [r.id, JSON.stringify({ at: iso(t), ...result })]);
            if (!result.held) continue;
            try {
                const done = await deliver((q) => finish(q, 'id = $5', [r.id], 'woken', { by: 'http', status: result.status, at: iso(t) }, t));
                if (done) woken.push(done);
            } catch (err) { failure = failure || err; }
        }
        if (failure) throw failure;
        return woken;
    }

    async function create(input) {
        if (!isPlain(input)) throw invalid('create takes { owner, until, line, … }');
        const known = ['owner', 'ref', 'until', 'filter', 'timeoutMs', 'onTimeout', 'line'];
        for (const k of Object.keys(input)) if (!known.includes(k)) throw invalid(`create does not take "${k}"`);
        const { owner, ref = null, until, filter = null, line } = input;
        if (!text(owner, 200)) throw invalid('owner names whose wait it is, 1 to 200 characters');
        if (ref != null && !text(ref, 200)) throw invalid('ref is the caller\'s own id, 1 to 200 characters');
        if (typeof line !== 'string' || !line.trim() || line.length > 200 || CONTROL_RE.test(line)) throw invalid('line says what is awaited, 1 to 200 characters on one line');
        if (!isPlain(until)) throw invalid('until is { topic }, { at } or { url }');
        const hasTopic = until.topic !== undefined, hasAt = until.at !== undefined, hasUrl = until.url !== undefined;
        if (hasTopic + hasAt + hasUrl !== 1) throw invalid('until is one of { topic }, { at } or { url }');
        const at = clock();
        let kind, topic = null, fromMs = null, deadline, onTimeout = null, http = null, nextCheck = null;
        const timeout = () => {
            const timeoutMs = input.timeoutMs === undefined ? defaultTimeout : input.timeoutMs;
            if (!Number.isSafeInteger(timeoutMs) || timeoutMs < minMs || timeoutMs > maxMs) throw invalid(`timeoutMs is a whole number of milliseconds from ${minMs} to ${maxMs}`);
            onTimeout = input.onTimeout === undefined ? 'ask' : input.onTimeout;
            if (!ON_TIMEOUT.includes(onTimeout)) throw invalid(`onTimeout is one of ${ON_TIMEOUT.join(', ')}`);
            deadline = at + timeoutMs;
        };
        if (hasUrl) {
            if (filter != null) throw invalid('an HTTP wait has no filter; its until.expect says what must hold');
            http = checkHttp(until);
            timeout();
            kind = 'http'; nextCheck = at;
        } else if (hasTopic) {
            for (const k of Object.keys(until)) if (k !== 'topic' && k !== 'from') throw invalid(`an event wait's until does not take "${k}"`);
            if (typeof until.topic !== 'string' || until.topic.length > 200 || !TOPIC_RE.test(until.topic)) throw invalid('until.topic is an Events topic such as live.stream.started or codes.task.*');
            timeout();
            kind = 'event'; topic = until.topic;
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
                `INSERT INTO ${table} (id, owner, ref, kind, topic, from_ms, filter, deadline_ms, on_timeout, line, created_at, updated_at, http, next_check_ms)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13) RETURNING ${ROW}`,
                [`wai_${ulid(at)}`, owner, ref, kind, topic, fromMs, JSON.stringify(clauses), deadline, onTimeout, line.trim(), at,
                    http && JSON.stringify(http), nextCheck]));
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
        create, offer, expire, redeliver, check,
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
