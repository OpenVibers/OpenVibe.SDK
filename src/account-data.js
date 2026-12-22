'use strict';
/**
 * openvibe-sdk/account-data — a service's share of account export and deletion (ADR-033).
 *
 * Network asks every service holding network.account.export.contribute and network.account.deletion.confirm for its
 * part. network.account.export_requested wants the person's rows, pushed to POST /internal/account-exports/:id/parts
 * (network.account-export-part@1). network.account.deleted wants them gone, or made authorless where other people's
 * rows hang under them, and confirmed with counts at POST /internal/account-deletions/:id/confirmations
 * (network.account-deletion-confirmation@1). Network waits for every holder of those grants, so a service adopts this
 * module and its Events subscription first, and asks for the grants last.
 *
 *   const { createAccountData, createNetworkSender } = require('openvibe-sdk/account-data');
 *   const accountData = createAccountData({ db, service: 'food', tables: [
 *       { table: 'food_plans', subject: 'owner', value: (usr) => `user:${usr}`, file: 'plans.json' },
 *       { table: 'food_pantry', subject: 'owner', value: (usr) => `user:${usr}`, file: 'pantry.json' },
 *   ] });
 *   await accountData.ensureSchema();                    // or ACCOUNT_DATA_SCHEMA in a migration
 *   const send = createNetworkSender({ networkInternalUrl, clientId, clientSecret });
 *   app.use('/internal/events', accountData.consumer({ secrets: [process.env.FOOD_EVENTS_SECRET], send }));
 *   startSubscriptions({ eventsUrl, endpoint: 'http://127.0.0.1:4970/internal/events', secret, networkInternalUrl,
 *       clientId, clientSecret });                      // the two subscriptions, created at boot when missing
 *   // or, inside a consumer the service already has:  const outcome = await accountData.apply(event, { send });
 *
 * A table entry:
 *   table    the table (a plain lower-case identifier)
 *   subject  the column naming the person
 *   value    usr_… → what that column stores (default: the id itself); may return an array of forms
 *   file     the export file name (default '<table>.json', or '<table>.<subject>.json' for each of a table's entries
 *            when more than one of them takes the default: a table with two person roles has an entry per role, each
 *            its own file; an entry with its own file or null does not count); null leaves the entry out of the export
 *   columns  the exported columns (default: all). List them when a table holds anything that is not the person's to
 *            read (a token, a secret, someone else's private note).
 *   order    the export order column (default: created_at when the table has it, else the first column)
 *   erase    'delete' (default)
 *            | { anonymize: { <column>: <value>, … } }  the row stays, the subject column becomes NULL and the listed
 *              columns take the values (e.g. { body: '[deleted]' }): for rows other people's rows hang under
 *            | { keep: '<why>' }  nothing changes; counted as retained (a ledger the law makes us keep)
 *   kind     the name the counts use (default: the table)
 *
 * `extraExport(db, subject, { rowLimit })` → [{ name, content, truncated? }] and `extraErase(t, subjects, counts)` cover
 * what a table map cannot say (recounting cached totals, files in object storage); extraErase runs inside the erase
 * transaction. A custom reader cut at its cap says so: it reads rowLimit + 1 rows and marks the file `truncated: true`,
 * or returns { files, truncated: ['<name>', …] }; either way the name joins the part's truncated list, so the README
 * names the cut file. A reader that found exactly rowLimit rows is complete and marks nothing. A truncated name that is
 * not one of the part's files is a bug and throws. Any other result shape (an object without a files array, an unknown
 * key, a file without a flat .json name or a content, a marker that is not a boolean or a list of names) throws before
 * anything is sent, so the event is retried instead of a part without the reader's files being marked delivered.
 *
 * apply() answers 'exported' | 'erased' | 'confirmed' | 'closed' | 'unchanged' | 'ignored:<why>', and throws when
 * Network refuses for a reason worth retrying, so Events redelivers. It is idempotent per export and deletion id
 * (account_data_events): a redelivered deletion never erases twice, and a confirmation that failed is sent again.
 *
 * Telemetry is handled once here, for every service: when the telemetry table (telemetry_samples) exists and the
 * service's table map does not list it, that person's samples are exported as telemetry.json (at, service, operation,
 * resource, status, latency_ms) and erased by anonymizing (subject NULL, the sample kept, counted as a tombstone). A
 * service that lists telemetry_samples itself keeps its own entry.
 *
 * uncovered(db, { tables, taskKeyed, exempt }) lists the tables in the current schema with a person column (subject,
 * subject_id, owner, owner_id, created_by, updated_by, user_id, person, person_id, author, author_id, account_id) that
 * is not covered by how the table is owned: a table map entry for that column, a bare table name the service's own
 * code handles, a task child whose foreign key leads to an owned table and deletes with it (ON DELETE CASCADE), the
 * telemetry handling above, or an exemption ('table' or 'table.column' → why). A service's test asserts the list is
 * empty, so a new table with a person column, a second person role or a task link the schema does not prove fails CI
 * until it is covered or exempted with a reason.
 * A bare name in taskKeyed is refused (up to 0.236.0 it covered any table by its name alone): a caller taking a newer
 * pin moves each one to { table, key, parent }, to `tables` (the service's own export and erase handle it), or to
 * `exempt` with the reason. Export and erase are unchanged for every table map createAccountData accepted before (in
 * any order of its entries); a table with two or more entries taking the default file, which it refused (they all took
 * '<table>.json'), now exports one file per role.
 */
const { parseDelivery } = require('./events');
const { createServiceTokenClient } = require('./auth/tokens');

const TOPICS = Object.freeze(['network.account.export_requested', 'network.account.deleted']);
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const EXPORT_RE = /^exp_[0-9A-HJKMNP-TV-Z]{26}$/;
const DELETION_RE = /^del_[0-9A-HJKMNP-TV-Z]{26}$/;
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const FILE_RE = /^[a-z0-9][a-z0-9_.-]{0,62}\.json$/;
const MAX_FILES = 64;

/** The telemetry table openvibe-sdk/telemetry writes, and the sample fields a person may read (not `subject`). */
const TELEMETRY_TABLE = 'telemetry_samples';
const TELEMETRY_COLUMNS = Object.freeze(['at', 'service', 'operation', 'resource', 'status', 'latency_ms']);
/**
 * The columns that name a person; uncovered() wants every one a table carries covered. The common forms only: a
 * column the list does not name (buyer_id, seller_id) is still covered by a table map entry that names it.
 */
const PERSON_COLUMNS = Object.freeze([
    'subject', 'subject_id', 'owner', 'owner_id', 'created_by', 'updated_by', 'user_id', 'person', 'person_id',
    'author', 'author_id', 'account_id',
]);

const ACCOUNT_DATA_SCHEMA = `CREATE TABLE IF NOT EXISTS account_data_events (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    outcome JSONB,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ
)`;

function ident(name, what) {
    if (typeof name !== 'string' || !IDENT.test(name)) throw new TypeError(`openvibe-sdk/account-data: ${what} "${name}" is not a plain identifier`);
    return name;
}

function normaliseTables(tables) {
    if (!Array.isArray(tables)) throw new TypeError('openvibe-sdk/account-data: tables must be an array');
    // A table with two person roles (buyer_id and seller_id) has an entry per role, as uncovered() asks. When two or
    // more of a table's entries take the default file, each of those takes '<table>.<subject>.json', so they never
    // share a name. Only those entries count: an entry with its own file or file: null is not one, so a table map
    // accepted before (at most one default per table) keeps '<table>.json' whatever the order of its entries.
    const implicitOf = (t) => t.file !== null && !t.file; // what `t.file || <default>` always fell back on
    const defaults = new Map(); // table → how many of its entries take the default file
    for (const t of tables) if (t && typeof t.table === 'string' && implicitOf(t)) defaults.set(t.table, (defaults.get(t.table) || 0) + 1);
    const files = new Map(); // file → the entry that exports to it
    return tables.map((t) => {
        const table = ident(t && t.table, 'table');
        const subject = ident(t.subject, `${table}: subject column`);
        const implicit = implicitOf(t);
        const file = t.file === null ? null : (implicit ? (defaults.get(table) > 1 ? `${table}.${subject}.json` : `${table}.json`) : t.file);
        if (file !== null) {
            if (!FILE_RE.test(file)) {
                throw new TypeError(`openvibe-sdk/account-data: ${table}: file "${file}" must be a flat name ending in .json${implicit ? ' (the default; give the entry a file)' : ''}`);
            }
            if (files.has(file)) throw new TypeError(`openvibe-sdk/account-data: two tables export to ${file} (${files.get(file)} and ${table}.${subject}); give each its own file`);
            files.set(file, `${table}.${subject}`);
        }
        const columns = t.columns ? t.columns.map((c) => ident(c, `${table}: column`)) : null;
        const order = t.order ? ident(t.order, `${table}: order column`) : null;
        let erase = t.erase || 'delete';
        if (erase !== 'delete') {
            if (erase.anonymize) {
                for (const c of Object.keys(erase.anonymize)) ident(c, `${table}: anonymize column`);
            } else if (!(typeof erase.keep === 'string' && erase.keep)) {
                throw new TypeError(`openvibe-sdk/account-data: ${table}: erase is 'delete', { anonymize: {…} } or { keep: '<why>' }`);
            }
        }
        const value = typeof t.value === 'function' ? t.value : (s) => s;
        return { table, subject, file, columns, order, erase, value, kind: t.kind || table };
    });
}

/**
 * What extraExport returned, checked before anything is sent: nothing (null/undefined), an array of files, or
 * { files: [...], truncated?: ['<name>', ...] }. Any other shape, a file that is not { name, content, truncated? }
 * with a flat .json name and a content, or a truncated marker that is not a boolean or a list of names throws, so the
 * event is retried rather than a part that silently lacks the reader's files being sent and marked delivered.
 */
function readExtra(extra) {
    const bad = (why) => new TypeError(`openvibe-sdk/account-data: extraExport ${why}`);
    let list;
    let cut = [];
    if (extra == null) list = [];
    else if (Array.isArray(extra)) list = extra;
    else if (typeof extra === 'object') {
        const keys = Object.keys(extra).filter((k) => k !== 'files' && k !== 'truncated');
        if (keys.length) throw bad(`returned unknown key "${keys[0]}"; expected { files, truncated? }`);
        if (!Array.isArray(extra.files)) throw bad('returned an object without a files array');
        if (extra.truncated !== undefined) {
            if (!Array.isArray(extra.truncated) || !extra.truncated.every((n) => typeof n === 'string')) throw bad('truncated must be a list of file names');
            cut = extra.truncated.slice();
        }
        list = extra.files;
    } else throw bad('must return nothing, an array of files or { files, truncated? }');
    list.forEach((f, i) => {
        if (!f || typeof f !== 'object' || Array.isArray(f)) throw bad(`file ${i} is not an object`);
        const keys = Object.keys(f).filter((k) => k !== 'name' && k !== 'content' && k !== 'truncated');
        if (keys.length) throw bad(`file ${i} has unknown key "${keys[0]}"; expected { name, content, truncated? }`);
        if (typeof f.name !== 'string' || !FILE_RE.test(f.name)) throw bad(`file ${i} name must be a flat name ending in .json`);
        if (f.content === undefined) throw bad(`file "${f.name}" has no content`);
        if (f.truncated !== undefined && typeof f.truncated !== 'boolean') throw bad(`file "${f.name}" truncated must be true or false`);
    });
    return { list, cut };
}

function createAccountData({ db, service, tables, extraExport = null, extraErase = null, note = null, rowLimit = 5000, log = console } = {}) {
    if (!db || typeof db.many !== 'function' || typeof db.tx !== 'function') throw new TypeError('openvibe-sdk/account-data: db must be an openvibe-sdk/db handle');
    if (typeof service !== 'string' || !service) throw new TypeError('openvibe-sdk/account-data: service is required');
    const entries = normaliseTables(tables || []);
    // Telemetry is every service's, so the SDK covers it once; a service that names the table keeps its own entry.
    const handled = entries.slice();
    if (!entries.some((e) => e.table === TELEMETRY_TABLE)) {
        if (entries.some((e) => e.file === 'telemetry.json')) throw new TypeError('openvibe-sdk/account-data: a table already exports to telemetry.json, the telemetry export');
        handled.push({
            table: TELEMETRY_TABLE, subject: 'subject', file: 'telemetry.json', columns: [...TELEMETRY_COLUMNS],
            order: 'at', erase: { anonymize: {} }, value: (s) => s, kind: TELEMETRY_TABLE,
        });
    }
    const columnCache = new Map();

    /** The table's columns, or null when the table does not exist (yet): a table a migration has not made is skipped. */
    async function columnsOf(q, table) {
        if (columnCache.has(table)) return columnCache.get(table);
        const rows = await q.many('SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1', [table]);
        const cols = rows.length ? rows.map((r) => r.column_name) : null;
        if (cols) columnCache.set(table, cols);
        return cols;
    }

    const formsOf = (entry, subjects) => [...new Set(subjects.flatMap((s) => [].concat(entry.value(s))).filter((v) => v != null).map(String))];

    async function ensureSchema() { await db.exec(ACCOUNT_DATA_SCHEMA); }

    /** The person's part: one file per table that has rows for them, newest first, cut at rowLimit. */
    async function exportPart(subject) {
        const files = [];
        const truncated = [];
        for (const e of handled) {
            if (e.file === null) continue;
            const cols = await columnsOf(db, e.table);
            if (!cols || !cols.includes(e.subject)) continue;
            const order = e.order || (cols.includes('created_at') ? 'created_at' : cols[0]);
            const list = e.columns ? e.columns.filter((c) => cols.includes(c)) : null;
            const select = list && list.length ? list.map((c) => `"${c}"`).join(', ') : '*';
            const rows = await db.many(`SELECT ${select} FROM "${e.table}" WHERE "${e.subject}" = ANY($1::text[]) ORDER BY "${order}" DESC LIMIT ${Number(rowLimit) + 1}`, [formsOf(e, [subject])]);
            if (!rows.length) continue;
            if (rows.length > rowLimit) truncated.push(e.file);
            files.push({ name: e.file, content: rows.slice(0, rowLimit) });
        }
        if (extraExport) {
            const { list, cut } = readExtra(await extraExport(db, subject, { rowLimit: Number(rowLimit) }));
            for (const f of list) {
                files.push({ name: f.name, content: f.content });
                if (f.truncated === true) cut.push(f.name);
            }
            for (const name of cut) {
                if (!files.some((f) => f.name === name)) throw new Error(`openvibe-sdk/account-data: truncated "${name}" is not an export file`);
                if (!truncated.includes(name)) truncated.push(name);
            }
        }
        if (files.length > MAX_FILES) throw new Error(`openvibe-sdk/account-data: ${files.length} export files; at most ${MAX_FILES}`);
        const part = { subject, files, truncated };
        if (note) part.note = String(note).slice(0, 500);
        return part;
    }

    /** Erase everything the subjects (the account and the accounts merged into it) left here, in one transaction. */
    async function erase(subjects) {
        const erased = {};
        const retained = {};
        const add = (o, k, n) => { if (n) o[k] = (o[k] || 0) + n; };
        await db.tx(async (t) => {
            for (const e of handled) {
                const cols = await columnsOf(t, e.table);
                if (!cols || !cols.includes(e.subject)) continue;
                const forms = formsOf(e, subjects);
                if (e.erase === 'delete') {
                    add(erased, e.kind, await t.exec(`DELETE FROM "${e.table}" WHERE "${e.subject}" = ANY($1::text[])`, [forms]));
                } else if (e.erase.anonymize) {
                    const sets = [`"${e.subject}" = NULL`];
                    const values = [forms];
                    for (const [c, v] of Object.entries(e.erase.anonymize)) {
                        if (!cols.includes(c)) continue;
                        values.push(v);
                        sets.push(`"${c}" = $${values.length}`);
                    }
                    add(retained, 'tombstones', await t.exec(`UPDATE "${e.table}" SET ${sets.join(', ')} WHERE "${e.subject}" = ANY($1::text[])`, values));
                } else {
                    add(retained, e.kind, Number(await t.value(`SELECT COUNT(*)::int FROM "${e.table}" WHERE "${e.subject}" = ANY($1::text[])`, [forms])) || 0);
                }
            }
            if (extraErase) await extraErase(t, subjects, { erased, retained, add });
        });
        return { erased, retained };
    }

    /** One envelope → an outcome (see the header); throws to be redelivered. */
    async function apply(ev, { send } = {}) {
        if (!ev || !TOPICS.includes(ev.event_type)) return 'ignored:type';
        if (ev.source !== 'network') return 'ignored:source';
        if (typeof send !== 'function') throw new TypeError('openvibe-sdk/account-data: apply needs { send } (createNetworkSender)');
        const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
        if (ev.event_type === 'network.account.export_requested') {
            if (!EXPORT_RE.test(String(p.export_id || '')) || !SUBJECT_RE.test(String(p.subject || ''))) return 'ignored:payload';
            const seen = await db.maybe('SELECT sent_at FROM account_data_events WHERE id = $1', [p.export_id]);
            if (seen && seen.sent_at) return 'unchanged';
            const part = await exportPart(p.subject);
            const res = await send(`/internal/account-exports/${p.export_id}/parts`, part);
            // 404/409: the export was built at its deadline or no longer exists; a late part has nowhere to go.
            const outcome = res.ok ? 'exported' : (res.status === 409 || res.status === 404 ? 'closed' : null);
            if (!outcome) throw new Error(`openvibe-sdk/account-data: export part refused (${res.status})`);
            await db.exec(`INSERT INTO account_data_events (id, kind, subject, outcome, sent_at) VALUES ($1, 'export', $2, $3, now())
                ON CONFLICT (id) DO UPDATE SET outcome = excluded.outcome, sent_at = excluded.sent_at`,
            [p.export_id, p.subject, JSON.stringify({ result: outcome, files: part.files.length })]);
            return outcome;
        }
        if (!DELETION_RE.test(String(p.deletion_id || '')) || !SUBJECT_RE.test(String(p.subject || ''))) return 'ignored:payload';
        let rec = await db.maybe('SELECT * FROM account_data_events WHERE id = $1', [p.deletion_id]);
        let result = 'confirmed';
        if (!rec) {
            const subjects = [p.subject, ...(Array.isArray(p.aliases) ? p.aliases.filter((s) => SUBJECT_RE.test(String(s))) : [])];
            const counts = await erase(subjects);
            await db.exec(`INSERT INTO account_data_events (id, kind, subject, outcome) VALUES ($1, 'deletion', $2, $3)
                ON CONFLICT (id) DO NOTHING`, [p.deletion_id, p.subject, JSON.stringify(counts)]);
            log.log(`[AccountData] ${service}: deletion ${p.deletion_id} ${JSON.stringify(counts)}`);
            rec = await db.maybe('SELECT * FROM account_data_events WHERE id = $1', [p.deletion_id]);
            result = 'erased';
        }
        if (rec.sent_at) return 'unchanged';
        const o = rec.outcome || {};
        const completedAt = new Date(rec.applied_at).toISOString();
        const res = await send(`/internal/account-deletions/${p.deletion_id}/confirmations`, { subject: p.subject, completed_at: completedAt, erased: o.erased || {}, retained: o.retained || {} });
        if (!res.ok && res.status !== 404) throw new Error(`openvibe-sdk/account-data: confirmation refused (${res.status})`);
        await db.exec('UPDATE account_data_events SET sent_at = now() WHERE id = $1', [p.deletion_id]);
        return result;
    }

    /**
     * A request handler for POST /internal/events, for a service with no consumer of its own:
     *   app.post('/internal/events', accountData.consumer({ secrets, send }))
     * (no body parser before it: the v2 signature covers the raw body). It verifies the signature under any of
     * `secrets`, answers 2xx once applied (Events retries anything else) and hands events of other topics to
     * `onEvent(event)` when given (otherwise they are acknowledged and ignored). Loopback only: a request that came
     * through a proxy (X-Forwarded-For, X-Real-IP, CF-Connecting-IP) is refused.
     */
    function consumer({ secrets = [], send, onEvent = null, now = () => Date.now(), limit = 256 * 1024 } = {}) {
        const keys = (secrets || []).filter((s) => typeof s === 'string' && s.length >= 32);
        const reply = (res, status, body) => {
            res.statusCode = status;
            res.setHeader('Content-Type', status < 300 ? 'application/json' : 'application/problem+json');
            res.setHeader('Cache-Control', 'no-store');
            res.end(JSON.stringify(body));
        };
        const problem = (res, status, code, detail) => reply(res, status, { type: 'about:blank', title: code, status, code, detail });
        const readRaw = (req) => (Buffer.isBuffer(req.body) ? Promise.resolve(req.body) : new Promise((resolve, reject) => {
            const chunks = [];
            let size = 0;
            req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
            req.on('end', () => resolve(Buffer.concat(chunks)));
            req.on('error', reject);
        }));
        return async function handle(req, res) {
            if (req.method !== 'POST') return problem(res, 405, 'method_not_allowed', 'POST only');
            if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']) return problem(res, 403, `${service}.internal_only`, 'internal route');
            if (!keys.length) return problem(res, 503, `${service}.events_disabled`, 'no events secret is configured');
            let raw;
            try { raw = await readRaw(req); } catch (err) { return problem(res, err.status || 400, 'bad_request', 'unreadable body'); }
            let delivery = null;
            for (const k of keys) { delivery = parseDelivery(raw, req.headers, k, { requireV2: true, now: now() }); if (delivery) break; }
            if (!delivery || !delivery.event || typeof delivery.event.event_type !== 'string') return problem(res, 401, `${service}.bad_signature`, 'X-OpenVibe-Signature-V2 does not verify or is outside the replay window');
            const ev = delivery.event;
            try {
                let outcome;
                if (TOPICS.includes(ev.event_type)) outcome = await apply(ev, { send });
                else if (onEvent) outcome = (await onEvent(ev)) || 'applied';
                else outcome = 'ignored:type';
                return reply(res, 200, { event_id: ev.event_id, outcome });
            } catch (err) {
                log.warn(`[AccountData] ${service}: ${ev.event_type} ${ev.event_id} failed: ${(err && err.message) || err}`);
                return problem(res, 503, `${service}.retry`, 'not applied; Events will retry');
            }
        };
    }

    return { apply, exportPart, erase, ensureSchema, consumer, TOPICS, tables: entries.map((e) => ({ table: e.table, subject: e.subject, file: e.file, erase: e.erase })) };
}

/**
 * The tables in the current schema that name a person but that no account-data table map covers: the guard that
 * makes a forgotten table fail a service's test instead of being found five deletion stages later.
 *
 *   assert.deepEqual(await uncovered(db, {
 *       tables: accountData.tables,
 *       taskKeyed: [{ table: 'scan_results', key: 'task_id', parent: 'scan_tasks' }],
 *       exempt: { account_data_events: 'the ledger of requests itself', 'trades.broker': 'a service id, never a person' },
 *   }), []);
 *
 * It checks how a table is owned, not only its name. Every person column (PERSON_COLUMNS) of a table must be covered:
 *   - a table map entry { table, subject } covers its subject column, and only when the table has that column; a
 *     table with two person roles (buyer_id and seller_id) needs an entry for each, and an entry whose subject column
 *     is not in the table (registered under the wrong owner) reports the table;
 *   - a bare name in `tables` ('t' or { table: 't' } without subject) covers the whole table: the service's own
 *     extraExport/extraErase handles it;
 *   - a task child { table, key, parent } covers its `key` column (a task's key, not a person) only when the schema has
 *     a foreign key from table(key) to `parent` declared ON DELETE CASCADE, and `parent` is owned: a table map entry
 *     with its subject column, a bare name, or a task child that is verified the same way. The cascade is what proves
 *     the child's rows go when the parent's are erased: with NO ACTION or RESTRICT the erase fails on them, with SET
 *     NULL or SET DEFAULT they stay behind, detached. A child whose rows the service's own erase removes is a bare
 *     name in `tables` instead. A declared link that does not hold reports the table.
 *     A bare name in `taskKeyed` is refused: it proved nothing (before this version it covered any table by name);
 *   - `exempt` maps 'table' (the whole table) or 'table.column' (one column, e.g. an opaque service role) to the
 *     reason, and every exemption needs one.
 * `telemetry_samples` is covered by createAccountData itself. A table not made yet is never reported. The result is
 * the reported tables, sorted by name.
 */
async function uncovered(db, { tables = [], taskKeyed = [], exempt = {} } = {}) {
    if (!db || typeof db.many !== 'function') throw new TypeError('openvibe-sdk/account-data: uncovered needs an openvibe-sdk/db handle');
    const must = (list, what) => { if (!Array.isArray(list)) throw new TypeError(`openvibe-sdk/account-data: uncovered: ${what} must be an array`); };
    must(tables, 'tables');
    must(taskKeyed, 'taskKeyed');
    if (!exempt || typeof exempt !== 'object' || Array.isArray(exempt)) throw new TypeError('openvibe-sdk/account-data: uncovered: exempt must be a table → reason object');

    const whole = new Set([TELEMETRY_TABLE]); // covered as a whole: telemetry, bare names, exempt tables
    const owners = []; // { table, subject }: a table map entry
    for (const entry of tables) {
        const table = ident(typeof entry === 'string' ? entry : entry && entry.table, 'tables entry');
        if (entry && typeof entry === 'object' && entry.subject != null) owners.push({ table, subject: ident(entry.subject, `${table}: subject column`) });
        else whole.add(table);
    }
    const links = taskKeyed.map((entry) => {
        if (!entry || typeof entry !== 'object') {
            throw new TypeError(`openvibe-sdk/account-data: uncovered: taskKeyed "${entry}" needs { table, key, parent }: the task-key column and the owned table it references. A table the service's own export and erase handle moves to tables: ['${entry}']; one left out on purpose moves to exempt with the reason`);
        }
        const table = ident(entry.table, 'taskKeyed table');
        return { table, key: ident(entry.key, `taskKeyed ${table}: key column`), parent: ident(entry.parent, `taskKeyed ${table}: parent table`) };
    });
    const exemptTables = new Set();
    const exemptColumns = new Map(); // table → Set of columns
    for (const [name, reason] of Object.entries(exempt)) {
        const [table, column, extra] = name.split('.');
        ident(table, 'exempt table');
        if (column !== undefined) ident(column, `exempt ${table}: column`);
        if (extra !== undefined) throw new TypeError(`openvibe-sdk/account-data: uncovered: exempt "${name}" is 'table' or 'table.column'`);
        if (typeof reason !== 'string' || !reason.trim()) throw new TypeError(`openvibe-sdk/account-data: uncovered: exempt "${name}" needs a reason`);
        if (column === undefined) { whole.add(table); exemptTables.add(table); } else exemptColumns.set(table, (exemptColumns.get(table) || new Set()).add(column));
    }

    const schema = new Map(); // table → Set of columns, base tables of the current schema
    for (const r of await db.many(`SELECT c.table_name AS table, c.column_name AS column
        FROM information_schema.columns c
        JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE'`)) {
        if (!schema.has(r.table)) schema.set(r.table, new Set());
        schema.get(r.table).add(r.column);
    }
    // Only a link that deletes with its parent (ON DELETE CASCADE) proves the child's lifecycle.
    const foreign = new Set((await db.many(`SELECT cl.relname AS table, a.attname AS column, p.relname AS parent
        FROM pg_constraint con
        JOIN pg_class cl ON cl.oid = con.conrelid
        JOIN pg_class p ON p.oid = con.confrelid
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        WHERE con.contype = 'f' AND con.confdeltype = 'c' AND array_length(con.conkey, 1) = 1
          AND cl.relnamespace = current_schema()::regnamespace AND p.relnamespace = cl.relnamespace`))
        .map((r) => `${r.table}.${r.column}>${r.parent}`));

    const has = (table, column) => schema.has(table) && schema.get(table).has(column);
    const reported = new Set();
    const covering = new Map(); // table → Set of covered columns
    const cover = (table, column) => covering.set(table, (covering.get(table) || new Set()).add(column));
    for (const o of owners) {
        if (!schema.has(o.table)) continue; // not made yet
        if (has(o.table, o.subject)) cover(o.table, o.subject);
        else reported.add(o.table); // registered under an owner column the table does not have
    }
    // A task child holds when its foreign key is real and cascades, and its parent is owned; a chain resolves the parent first. An
    // exempt table owns nothing, so a child of one never holds.
    const owned = (table) => owners.some((o) => o.table === table && has(table, o.subject))
        || (whole.has(table) && schema.has(table) && !exemptTables.has(table));
    const held = new Set(); // the links that hold
    const childOf = new Set(); // the tables with a link that holds
    for (let changed = true; changed;) {
        changed = false;
        for (const l of links) {
            if (held.has(l) || !foreign.has(`${l.table}.${l.key}>${l.parent}`)) continue;
            if (owned(l.parent) || (l.parent !== l.table && childOf.has(l.parent))) { held.add(l); childOf.add(l.table); changed = true; }
        }
    }
    for (const l of links) {
        if (!schema.has(l.table)) continue; // not made yet
        if (held.has(l)) cover(l.table, l.key);
        else reported.add(l.table); // a declared link the schema does not prove
    }

    for (const [table, columns] of schema) {
        if (whole.has(table) || reported.has(table)) continue;
        const done = covering.get(table) || new Set();
        const skip = exemptColumns.get(table) || new Set();
        if ([...columns].some((c) => PERSON_COLUMNS.includes(c) && !done.has(c) && !skip.has(c))) reported.add(table);
    }
    return [...reported].sort();
}

/**
 * send(path, body) → Response: POST to Network's internal routes with this service's own client-credentials token
 * (audience openvibe.network). A 401 refreshes the token once.
 */
function createNetworkSender({ networkInternalUrl, clientId, clientSecret, fetch: fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
    if (!networkInternalUrl) throw new TypeError('createNetworkSender: networkInternalUrl is required');
    const base = String(networkInternalUrl).replace(/\/+$/, '');
    const tokens = createServiceTokenClient({ tokenUrl: `${base}/oauth/token`, clientId, clientSecret, audience: 'openvibe.network', fetch: fetchImpl });
    return async function send(path, body, retried = false) {
        const res = await fetchImpl(`${base}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(await tokens.authHeaders()) },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 401 && !retried) { tokens.invalidate(); return send(path, body, true); }
        return res;
    };
}

/**
 * The boot-time half: create any missing Events subscription for `topics` (default the two account topics) to this
 * service's loopback `endpoint`, idempotently, retried with backoff in the background. Off (null) when the Events URL,
 * the delivery secret or the client secret is unset. The token is this service's own, audience openvibe.events, scope
 * events.subscription.manage. A subscription already there for the same topic and endpoint is left alone, so a
 * restart creates nothing; Events answers 409 for a racing duplicate, which counts as done.
 *
 *   const subs = startSubscriptions({ eventsUrl, endpoint: `http://127.0.0.1:${port}/internal/events`, secret,
 *       networkInternalUrl, clientId, clientSecret });
 *   // graceful stop: subs && subs.stop()
 *
 * `done` resolves true once every topic is subscribed, false when the retries ran out or stop() came first.
 */
/** True for an /internal/ path on an address that is not this machine's loopback. */
function internalOnPublicHost(endpoint) {
    let u;
    try { u = new URL(String(endpoint)); } catch { return false; }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const loopback = host === 'localhost' || host === '::1' || /^127\./.test(host);
    return !loopback && /^\/internal\//.test(u.pathname);
}

function startSubscriptions({
    eventsUrl, endpoint, secret, topics = TOPICS, networkInternalUrl, clientId, clientSecret,
    fetch: fetchImpl = globalThis.fetch, log = console, delays = [0, 10_000, 60_000, 5 * 60_000, 15 * 60_000],
} = {}) {
    if (!eventsUrl || !endpoint || !secret || !clientId || !clientSecret || !networkInternalUrl) return null;
    // An /internal/ path on a public address never receives anything: nginx answers 404 there (12-10: Bench and Cam
    // pointed at https://<site>/internal/events and missed every account export since October). The service's own
    // loopback port is the address.
    if (internalOnPublicHost(endpoint)) {
        log.warn(`[Events] not subscribing: ${endpoint} is an /internal/ path on a public address (nginx answers 404 there); use the service's loopback address, e.g. http://127.0.0.1:<port>/internal/events`);
        return null;
    }
    const base = String(eventsUrl).replace(/\/+$/, '');
    const tokens = createServiceTokenClient({ tokenUrl: `${String(networkInternalUrl).replace(/\/+$/, '')}/oauth/token`, clientId, clientSecret, audience: 'openvibe.events', scope: 'events.subscription.manage', fetch: fetchImpl });
    const call = async (method, path, body) => {
        const res = await fetchImpl(`${base}${path}`, {
            method,
            headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(await tokens.authHeaders()) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(15000),
        });
        if (res.status === 401) tokens.invalidate();
        return { status: res.status, ok: res.ok, body: await res.json().catch(() => ({})) };
    };
    const attempt = async () => {
        const listed = await call('GET', '/api/v1/subscriptions');
        if (!listed.ok) throw new Error(`listing subscriptions: ${listed.status}`);
        // Only a subscription that delivers counts (12-10: a disabled one left a topic unsubscribed for good).
        const live = (s) => s.enabled !== false && s.enabled !== 0 && s.state !== 'disabled' && s.status !== 'disabled';
        const mine = (listed.body.subscriptions || []).filter((s) => s.endpoint === endpoint && live(s));
        for (const topic of topics) {
            if (mine.some((s) => s.topic_pattern === topic)) continue;
            const r = await call('POST', '/api/v1/subscriptions', { topic_pattern: topic, endpoint, secret });
            if (!r.ok && r.status !== 409) throw new Error(`subscribing to ${topic}: ${r.status} ${r.body.code || ''}`.trim());
            if (r.ok) log.log(`[Events] subscription created: ${r.body.id} (${topic} → ${endpoint})`);
        }
    };
    let i = 0;
    let timer = null;
    let stopped = false;
    let settle;
    const done = new Promise((resolve) => { settle = resolve; });
    const schedule = (ms) => { timer = setTimeout(run, ms); if (timer.unref) timer.unref(); };
    function run() {
        timer = null;
        if (stopped) return;
        attempt().then(() => settle(true), (err) => {
            if (stopped) return;
            if (++i < delays.length) schedule(delays[i]);
            else { log.warn(`[Events] subscriptions not created: ${err.message}`); settle(false); }
        });
    }
    schedule(delays[0] || 0);
    return { topics: [...topics], endpoint, done, stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; settle(false); } };
}

module.exports = { createAccountData, createNetworkSender, startSubscriptions, uncovered, ACCOUNT_DATA_SCHEMA, TOPICS };
