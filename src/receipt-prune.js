'use strict';
const { performance } = require('node:perf_hooks');

// Events replay defaults to 365 days (Events server/config.js); a subscription can retry
// up to 20 attempts, with gaps up to one day (api/subscriptions.js, worker.js). Keep all
// 365 + 19 days plus 16 days' margin. Sites with extended replay/holds must keep longer or opt out.
const DEFAULT_RECEIPT_RETENTION_MS = 400 * 86400000;
const RECEIPT_BATCH_SIZE = 2000;
const RECEIPT_PAUSE_MS = 100;
const MAX_RECEIPT_BATCHES = 2500;
const TABLE = 'idempotency_receipts';
const DB_NOW = 'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms';
// timeOrigin is captured at process startup; elapsed performance time does not follow wall jumps.
// An earlier clock must never make a new receipt ancient, or a later clock expire it sooner.
const steadyNow = () => Math.floor(performance.timeOrigin + performance.now());

// Do not repeatedly scan a large legacy table before its owner has added a usable age index.
// Inspect its leading column rather than trusting a name (or an invalid concurrent build).
const INDEX_STATUS = `SELECT
    EXISTS (SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = to_regclass($1) AND a.attname = 'processed_at'
          AND a.atttypid = 'bigint'::regtype AND NOT a.attisdropped) AS present,
    EXISTS (SELECT 1 FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_am am ON am.oid = c.relam
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
        WHERE i.indrelid = to_regclass($1) AND a.attname = 'processed_at'
          AND i.indisvalid AND i.indisready AND i.indpred IS NULL AND am.amname = 'btree') AS indexed`;

function receiptIndexSql(table = TABLE, concurrent = false) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new TypeError('bad inbox table name');
    return `CREATE INDEX ${concurrent ? 'CONCURRENTLY ' : ''}IF NOT EXISTS ${table}_processed_at ON ${table} (processed_at)`;
}

function isEvents(source) { return source === 'events' || source === 'events-migrate'; }
function isDrill(source) {
    const site = source.replace(/-migrate$/, '').replace(/-/g, '_').toUpperCase();
    return process.env[`${site}_DRILL`] === '1' || process.env.OV_DRILL === '1';
}

// The standard receipt table is shared by legacy services. At the end of an owner migration
// (not on the runtime connection) install the index without making an applied migration change.
// Postgres builds it concurrently: writes keep working. PGlite has only one connection.
async function ensureReceiptIndex(session, { store, service, log }) {
    if (isEvents(service) || isDrill(service)) return;
    try {
        const [status] = await session.many(INDEX_STATUS, [TABLE]);
        if (!status?.present || status.indexed) return;
        await session.query(receiptIndexSql(TABLE, store !== 'pglite'));
        const [after] = await session.many(INDEX_STATUS, [TABLE]);
        if (!after?.indexed) throw new Error('no valid processed_at index (check interrupted index build)');
    } catch (err) {
        // The new retention feature waits for the next migration, not the serving path.
        log.warn?.(`[db] receipt cleanup index unavailable; cleanup will wait: ${err.message}`);
    }
}

function retentionMs(value) {
    if (value === false) return false;
    if (!Number.isSafeInteger(value) || value < DEFAULT_RECEIPT_RETENTION_MS)
        throw new TypeError('receiptPruneAfterMs must be at least 400 days in milliseconds or false');
    return value;
}

function createReceiptPruner({ db, source, olderThanMs, log }) {
    const retention = retentionMs(olderThanMs);
    let active = null, generation = 0, warned = false;
    const enabled = retention !== false && !isEvents(source);
    async function sweep(token) {
        const status = await db.maybe(INDEX_STATUS, [TABLE]);
        if (!status?.present) return 0; // services without an inbox do not need it
        if (!status.indexed) {
            if (!warned) log.warn?.(`[outbox:${source}] receipt cleanup waiting for processed_at index`);
            warned = true;
            return 0;
        }
        warned = false;
        // A single stable cutoff for the pass, read from the same database clock that records
        // new receipts. Also cap it at the monotonic process clock: a wall-clock jump in either
        // direction can delay cleanup, not age a receipt sooner during this process's lifetime.
        const now = await db.value(DB_NOW);
        if (!Number.isSafeInteger(now)) throw new Error('receipt cleanup database clock unavailable');
        const cutoff = Math.min(now, steadyNow()) - retention;
        let total = 0;
        for (let i = 0; i < MAX_RECEIPT_BATCHES && token === generation && !isDrill(source); i++) {
            // One autocommit statement per batch. The row lock skips a concurrent cleaner
            // (or an in-flight handler); no lock is held through the pause.
            const n = await db.exec(`DELETE FROM ${TABLE} WHERE ctid IN (
                SELECT ctid FROM ${TABLE} WHERE processed_at < $1
                ORDER BY processed_at LIMIT $2 FOR UPDATE SKIP LOCKED
            ) AND processed_at < $1`, [cutoff, RECEIPT_BATCH_SIZE]);
            total += n;
            if (n < RECEIPT_BATCH_SIZE || i === MAX_RECEIPT_BATCHES - 1 || token !== generation) break;
            await new Promise(resolve => setTimeout(resolve, RECEIPT_PAUSE_MS));
        }
        return total;
    }
    return {
        enabled,
        prune() {
            if (!enabled || isDrill(source)) return Promise.resolve(0);
            if (active) return active;
            const token = generation;
            // Even a caller inside a service transaction must not accidentally keep millions
            // of old receipt locks until that transaction commits.
            active = Promise.resolve().then(() => db.detached(() => sweep(token)))
                .catch(err => { log.warn?.(`[outbox:${source}] receipt cleanup failed: ${err.message}`); return 0; })
                .finally(() => { active = null; });
            return active;
        },
        stop() { generation++; return active || Promise.resolve(); },
    };
}

module.exports = { DEFAULT_RECEIPT_RETENTION_MS, steadyNow, receiptIndexSql, ensureReceiptIndex, createReceiptPruner, isDrill };
