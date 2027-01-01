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
 *   columns  the exported columns. List them when a table holds anything that is not the person's to read (a token,
 *            a secret, someone else's private note). columns: 'all' exports the whole row on purpose. Left out, the
 *            whole row is exported too (the old default), unless the service passes requireColumns: true, which
 *            refuses an exported table that does not say which columns it sends. A list is a hard ceiling: a listed
 *            column the installed schema lacks is left out, and when none of them exists (an older or newer schema,
 *            N−1) the file is left out with the status 'incompatible', never widened to the whole row. An empty list,
 *            `null` or any other value that is neither a list nor 'all' is refused when the map is made. The map is
 *            copied and frozen when it is made.
 *   order    the export order column (default: created_at when the table has it, else the primary key, else the first
 *            exported column ORDER BY accepts, never one the columns list leaves out); when the installed schema lacks it or cannot sort it (json, xml, an array), the
 *            export uses the default order rather than failing. The primary key breaks ties, so the cut is stable. A
 *            table with no column that can be sorted is left out with the status 'incompatible'.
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
 * names the cut file. A reader that found exactly rowLimit rows is complete and marks nothing. A truncated name may
 * also name a dataset that has no file in the part (left out at a size budget, or carried inside another file), as
 * network.account-export-part@1 allows; a name that is not a flat <dataset>.json of at most 64 characters throws. A
 * reader's file may not reuse a table map file name (telemetry.json included), even one this export left out, nor
 * return a name twice: either throws before anything is sent. Any other result shape (an object without a files array, an unknown
 * key, a file without a flat .json name or a content, a marker that is not a boolean or a list of names) throws before
 * anything is sent, so the event is retried instead of a part without the reader's files being marked delivered.
 *
 * Export and erase find a person's rows the same way: one owner rule per table (the subject column, matched against
 * every form value() returns), so a row the export shows is a row the erase removes, anonymizes or counts as kept.
 *
 * apply() answers 'exported' | 'erased' | 'confirmed' | 'closed' | 'unchanged' | 'ignored:<why>', and throws when
 * Network refuses for a reason worth retrying, so Events redelivers. It is idempotent per export and deletion id
 * (account_data_events): a redelivered deletion never erases twice, and a confirmation that failed is sent again.
 *
 * exportReport(subject) → { part, tables } is exportPart() with a status per export file: 'exported', 'empty' (no rows
 * for the person), 'absent' (the table is not made yet, a legitimate not-yet-shipped table) or 'incompatible' (the
 * subject column or every listed column is missing, or no column can be sorted, so nothing is sent for that file). An
 * 'incompatible' file whose table holds rows of the person (or has no subject column to tell) is named in the part's
 * truncated list, a dataset incomplete in this part, so the README does not report it whole. apply() keeps those
 * statuses with the export in account_data_events; the part itself stays network.account-export-part@1 as it was.
 *
 * Telemetry is handled once here, for every service: when the telemetry table (telemetry_samples) exists and the
 * service's table map does not list it, that person's samples are exported as telemetry.json (at, service, operation,
 * resource, status, latency_ms) and erased by anonymizing (subject NULL, the sample kept, counted as a tombstone). A
 * service that lists telemetry_samples itself keeps its own entry.
 *
 * uncovered(db, { tables, taskKeyed, exempt }) lists the tables in the current schema with a person column (subject,
 * subject_id, owner, owner_id, created_by, updated_by, user_id, person, person_id, author, author_id, account_id) that
 * is not covered by how the table is owned: a table map entry for that column, the owner columns the service's own
 * code handles ({ table, handles: [...] } in `tables`), a task child whose foreign key leads to an owned table and
 * deletes with it (ON DELETE CASCADE), the telemetry handling above, or an exemption ('table' or 'table.column' → why).
 * A service's test asserts the list is empty, so a new table with a person column, a second person role or a task link
 * the schema does not prove fails CI until it is covered or exempted with a reason.
 * A bare name in taskKeyed is refused (up to 0.236.0 it covered any table by its name alone): a caller taking a newer
 * pin moves each one to { table, key, parent }, to `tables` as { table, handles: [<owner column>, …] } (the service's
 * own export and erase handle it), or to `exempt` with the reason. A bare name in `tables` ('t' or { table: 't' }) is
 * refused too (up to 0.248.0 it covered the whole table by its name alone, so an owner column added later or one the
 * code no longer finds stayed green): a handled table names the owner columns its extraExport/extraErase export and
 * erase by, and covers only those, only while the table has each of them. Export and erase are unchanged for every
 * table map createAccountData accepted before (in any order of its entries); a table with two or more entries taking
 * the default file, which it refused (they all took '<table>.json'), now exports one file per role.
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
/** network.account-export-part@1: the longest name the truncated list takes. */
const MAX_NAME = 64;
// The information_schema data types ORDER BY accepts. json, xml, the geometric types, arrays and user-defined types are
// not listed: an export never orders by them.
const SORTABLE_TYPES = new Set([
    'text', 'character varying', 'character', 'name', 'smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision',
    'boolean', 'date', 'timestamp with time zone', 'timestamp without time zone', 'time with time zone',
    'time without time zone', 'interval', 'uuid', 'bytea', 'jsonb', 'inet', 'cidr', 'macaddr', 'money', 'oid',
]);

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

function normaliseTables(tables, requireColumns) {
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
            // A per-role default joins the part's truncated list when the rows are cut or left out, and that list takes
            // names of at most MAX_NAME characters: a longer one would make every export part refused, so it is refused here.
            if (implicit && defaults.get(table) > 1 && file.length > MAX_NAME) {
                throw new TypeError(`openvibe-sdk/account-data: ${table}: the default file "${file}" is longer than ${MAX_NAME} characters, the longest name an export part's truncated list takes; give the entry a file`);
            }
            if (files.has(file)) throw new TypeError(`openvibe-sdk/account-data: two tables export to ${file} (${files.get(file)} and ${table}.${subject}); give each its own file`);
            files.set(file, `${table}.${subject}`);
        }
        // Leaving `columns` out opts into the whole row (refused with requireColumns), and 'all' asks for it by name. A
        // present key that is neither 'all' nor a non-empty list (null, undefined, an empty list, another string) is a
        // configuration error, refused here rather than exported as SELECT *.
        let columns = null;
        if ('columns' in t) {
            if (t.columns === 'all') columns = 'all';
            else if (Array.isArray(t.columns) && t.columns.length) columns = Object.freeze(t.columns.map((c) => ident(c, `${table}: column`)));
            else throw new TypeError(`openvibe-sdk/account-data: ${table}: columns lists at least one column, or says 'all' (leave it out to export every column)`);
        }
        if (requireColumns && file !== null && columns === null) {
            throw new TypeError(`openvibe-sdk/account-data: ${table}: list the columns a person may read, or say columns: 'all' to export the whole row`);
        }
        const order = t.order ? ident(t.order, `${table}: order column`) : null;
        const erase = policyOf(table, t.erase || 'delete');
        const value = typeof t.value === 'function' ? t.value : (s) => s;
        return Object.freeze({ table, subject, file, columns, order, erase, value, kind: t.kind || table });
    });
}

/**
 * The erase policy, copied and frozen when the map is made: changing the caller's table map, or accountData.tables,
 * afterwards cannot turn a kept ledger into a delete or widen what an anonymization writes.
 */
function policyOf(table, erase) {
    if (erase === 'delete') return erase;
    if (erase && typeof erase === 'object' && erase.anonymize) {
        const anonymize = {};
        for (const [c, v] of Object.entries(erase.anonymize)) anonymize[ident(c, `${table}: anonymize column`)] = v;
        return Object.freeze({ anonymize: Object.freeze(anonymize) });
    }
    if (erase && typeof erase === 'object' && typeof erase.keep === 'string' && erase.keep) return Object.freeze({ keep: erase.keep });
    throw new TypeError(`openvibe-sdk/account-data: ${table}: erase is 'delete', { anonymize: {…} } or { keep: '<why>' }`);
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

function createAccountData({ db, service, tables, extraExport = null, extraErase = null, note = null, rowLimit = 5000, requireColumns = false, log = console } = {}) {
    if (!db || typeof db.many !== 'function' || typeof db.tx !== 'function') throw new TypeError('openvibe-sdk/account-data: db must be an openvibe-sdk/db handle');
    if (typeof service !== 'string' || !service) throw new TypeError('openvibe-sdk/account-data: service is required');
    const strict = requireColumns === true;
    const entries = normaliseTables(tables || [], strict);
    // Telemetry is every service's, so the SDK covers it once; a service that names the table keeps its own entry.
    const handled = entries.slice();
    if (!entries.some((e) => e.table === TELEMETRY_TABLE)) {
        if (entries.some((e) => e.file === 'telemetry.json')) throw new TypeError('openvibe-sdk/account-data: a table already exports to telemetry.json, the telemetry export');
        handled.push(Object.freeze({
            table: TELEMETRY_TABLE, subject: 'subject', file: 'telemetry.json', columns: TELEMETRY_COLUMNS,
            order: 'at', erase: Object.freeze({ anonymize: Object.freeze({}) }), value: (s) => s, kind: TELEMETRY_TABLE,
        }));
    }
    /**
     * The table's columns in schema order, or null when the table does not exist (yet): a table a migration has not made
     * is skipped. Read afresh for every export and erase, never cached: an additive migration while the service runs
     * must reach the next export (the columns list still caps what is sent), and a dropped column must not be selected.
     * `sortable` holds the columns PostgreSQL can ORDER BY (json, xml, geometry, arrays and user-defined types are left
     * out, since ORDER BY on json fails with 42883), `key` the primary-key columns in key order.
     */
    async function columnsOf(q, table) {
        const rows = await q.many(`SELECT c.column_name, c.data_type,
                (SELECT k.ordinal_position FROM information_schema.table_constraints tc
                    JOIN information_schema.key_column_usage k ON k.constraint_schema = tc.constraint_schema AND k.constraint_name = tc.constraint_name
                    WHERE tc.table_schema = c.table_schema AND tc.table_name = c.table_name AND tc.constraint_type = 'PRIMARY KEY'
                        AND k.table_schema = c.table_schema AND k.table_name = c.table_name AND k.column_name = c.column_name) AS key_position
            FROM information_schema.columns c WHERE c.table_schema = current_schema() AND c.table_name = $1 ORDER BY c.ordinal_position`, [table]);
        if (!rows.length) return null;
        const cols = rows.map((r) => r.column_name);
        cols.sortable = new Set(rows.filter((r) => SORTABLE_TYPES.has(r.data_type)).map((r) => r.column_name));
        cols.key = rows.filter((r) => r.key_position != null).sort((a, b) => Number(a.key_position) - Number(b.key_position)).map((r) => r.column_name);
        return cols;
    }

    /**
     * The export order: the configured column, else created_at, else the primary key, else the first exported column
     * that can be sorted, else the subject column; each only when the installed schema has it with a type ORDER BY accepts.
     * Sortable primary-key columns follow as tie-breakers, so the cut at rowLimit is the same on every read. Null when
     * nothing in the table can be sorted.
     */
    function orderOf(e, cols, list) {
        const ok = (c) => c && cols.sortable.has(c);
        // The last-resort column comes from the exported ones only: ordering (and cutting at rowLimit) by a column the
        // list leaves out would tell the person how their rows rank on a field they may not read.
        const first = [e.order, 'created_at', ...cols.key, ...list.filter((c) => c !== e.subject), e.subject].find(ok);
        if (!first) return null;
        return [first, ...cols.key.filter((c) => ok(c) && c !== first)];
    }

    /** The export file names the table map (and the SDK's telemetry entry) owns; extraExport may not reuse one. */
    const reserved = new Set(handled.map((e) => e.file).filter((f) => f !== null));

    const formsOf = (entry, subjects) => [...new Set(subjects.flatMap((s) => [].concat(entry.value(s))).filter((v) => v != null).map(String))];

    /**
     * The one owner rule export and erase share: the table's current columns, the WHERE clause on its subject column and
     * the forms it matches; null when the table is not there (yet), so both skip it alike. A table that exists without
     * its subject column (renamed or dropped by a migration) cannot be scoped to the person: it comes back
     * `unscoped` (the export leaves its file out as 'incompatible' and names it truncated; the erase skips it only
     * while it holds no rows and otherwise throws, so a deletion is never confirmed with rows it could not reach), and
     * with requireColumns it throws, so the event is retried rather than an export or an erase that silently
     * misses the person's rows being reported as done.
     */
    async function ownerOf(q, e, subjects) {
        const cols = await columnsOf(q, e.table);
        if (!cols) return null;
        if (!cols.includes(e.subject)) {
            const why = `the installed ${e.table} has no subject column ${e.subject}`;
            if (strict) throw new Error(`openvibe-sdk/account-data: ${service}: ${why}; the person's rows there cannot be found`);
            return { cols, unscoped: why };
        }
        return { cols, where: `"${e.subject}" = ANY($1::text[])`, forms: formsOf(e, subjects) };
    }

    async function ensureSchema() { await db.exec(ACCOUNT_DATA_SCHEMA); }

    /** The person's part and a status per export file: one file per table that has rows for them, newest first, cut at rowLimit. */
    async function exportReport(subject) {
        const files = [];
        const truncated = [];
        const tables = {};
        for (const e of handled) {
            if (e.file === null) continue;
            const own = await ownerOf(db, e, [subject]);
            if (!own) { tables[e.file] = 'absent'; continue; }
            const { cols } = own;
            // The allowlist is a ceiling: what survives the installed schema is exported, and nothing more, ever.
            // 'all' or no list: every column.
            const listed = Array.isArray(e.columns);
            const list = listed ? e.columns.filter((c) => cols.includes(c)) : cols;
            // A file left out as incompatible is a dataset this part does not carry: when the table holds rows of the
            // person (or cannot say, having no subject column) its name joins the truncated list, so the README says the
            // part is incomplete there instead of `truncated: []` reporting it whole (network.account-export-part@1).
            const leaveOut = async (why) => {
                tables[e.file] = 'incompatible';
                log.warn(`[AccountData] ${service}: ${e.file} left out of the export: the installed ${e.table} ${why}`);
                const held = own.unscoped || await db.maybe(`SELECT 1 AS held FROM "${e.table}" WHERE ${own.where} LIMIT 1`, [own.forms]);
                if (held) truncated.push(e.file);
            };
            if (own.unscoped || !list.length) {
                await leaveOut(`lacks ${own.unscoped ? 'the subject column' : 'every listed column'}`);
                continue;
            }
            // A configured order column the installed schema lacks or cannot sort (an older or newer schema) falls back to
            // created_at, the key or another sortable column, so the approved fields still go out instead of the whole export
            // failing on the SELECT; a table with nothing sortable is left out as incompatible and the other files still go.
            const order = orderOf(e, cols, list);
            if (!order) {
                await leaveOut('has no column it can be ordered by');
                continue;
            }
            if (e.order && order[0] !== e.order) log.warn(`[AccountData] ${service}: ${e.file} ordered by ${order[0]}: the installed ${e.table} ${cols.includes(e.order) ? 'cannot sort' : 'lacks'} the order column ${e.order}`);
            const select = listed ? list.map((c) => `"${c}"`).join(', ') : '*';   // 'all' or no list: the whole row
            const rows = await db.many(`SELECT ${select} FROM "${e.table}" WHERE ${own.where} ORDER BY ${order.map((c) => `"${c}" DESC`).join(', ')} LIMIT ${Number(rowLimit) + 1}`, [own.forms]);
            tables[e.file] = rows.length ? 'exported' : 'empty';
            if (!rows.length) continue;
            if (rows.length > rowLimit) truncated.push(e.file);
            files.push({ name: e.file, content: rows.slice(0, rowLimit) });
        }
        if (extraExport) {
            const { list, cut } = readExtra(await extraExport(db, subject, { rowLimit: Number(rowLimit) }));
            // Every file name the table map owns is reserved, whether or not this export sent it: a reader's file named
            // like a table left out as 'incompatible' or 'absent' would otherwise go out under that name while the ledger
            // records the name as not sent. A collision, or one name twice, throws before anything is sent.
            const names = new Set();
            for (const f of list) {
                if (reserved.has(f.name)) throw new Error(`openvibe-sdk/account-data: extraExport file "${f.name}" is a table map export file; give it its own name`);
                if (names.has(f.name)) throw new Error(`openvibe-sdk/account-data: extraExport returned "${f.name}" twice`);
                names.add(f.name);
            }
            for (const f of list) {
                files.push({ name: f.name, content: f.content });
                if (f.truncated === true) cut.push(f.name);
            }
            // A name says which dataset is incomplete, not that a file of that name is in the part
            // (network.account-export-part@1): a dataset left out at a size budget, or carried inside another file,
            // has no file of its own and is still named.
            for (const name of cut) {
                if (!FILE_RE.test(name) || name.length > MAX_NAME) throw new TypeError(`openvibe-sdk/account-data: extraExport truncated "${name}" must be a flat <dataset>.json name of at most ${MAX_NAME} characters`);
                if (!truncated.includes(name)) truncated.push(name);
            }
        }
        if (files.length > MAX_FILES) throw new Error(`openvibe-sdk/account-data: ${files.length} export files; at most ${MAX_FILES}`);
        if (truncated.length > MAX_FILES) throw new Error(`openvibe-sdk/account-data: ${truncated.length} truncated names; at most ${MAX_FILES}`);
        const part = { subject, files, truncated };
        if (note) part.note = String(note).slice(0, 500);
        return { part, tables };
    }

    /** The person's part, network.account-export-part@1. */
    async function exportPart(subject) { return (await exportReport(subject)).part; }

    /** Erase everything the subjects (the account and the accounts merged into it) left here, in one transaction. */
    async function erase(subjects) {
        const erased = {};
        const retained = {};
        const add = (o, k, n) => { if (n) o[k] = (o[k] || 0) + n; };
        await db.tx(async (t) => {
            for (const e of handled) {
                const own = await ownerOf(t, e, subjects);
                if (!own) continue;
                if (own.unscoped) {
                    // No subject column, so the person's rows there cannot be told apart. An empty table has nothing to
                    // miss; any row at all may be theirs, so the erase throws and the deletion is retried, never confirmed.
                    if (await t.maybe(`SELECT 1 AS held FROM "${e.table}" LIMIT 1`)) throw new Error(`openvibe-sdk/account-data: ${service}: ${own.unscoped} and it holds rows; the person's rows there cannot be erased`);
                    log.warn(`[AccountData] ${service}: ${e.table} skipped: ${own.unscoped}, and it holds no rows`);
                    continue;
                }
                const { cols, where, forms } = own;
                if (e.erase === 'delete') {
                    add(erased, e.kind, await t.exec(`DELETE FROM "${e.table}" WHERE ${where}`, [forms]));
                } else if (e.erase.anonymize) {
                    const sets = [`"${e.subject}" = NULL`];
                    const values = [forms];
                    for (const [c, v] of Object.entries(e.erase.anonymize)) {
                        if (!cols.includes(c)) continue;
                        values.push(v);
                        sets.push(`"${c}" = $${values.length}`);
                    }
                    add(retained, 'tombstones', await t.exec(`UPDATE "${e.table}" SET ${sets.join(', ')} WHERE ${where}`, values));
                } else {
                    add(retained, e.kind, Number(await t.value(`SELECT COUNT(*)::int FROM "${e.table}" WHERE ${where}`, [forms])) || 0);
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
            const { part, tables: statuses } = await exportReport(p.subject);
            const res = await send(`/internal/account-exports/${p.export_id}/parts`, part);
            // 404/409: the export was built at its deadline or no longer exists; a late part has nowhere to go.
            const outcome = res.ok ? 'exported' : (res.status === 409 || res.status === 404 ? 'closed' : null);
            if (!outcome) throw new Error(`openvibe-sdk/account-data: export part refused (${res.status})`);
            await db.exec(`INSERT INTO account_data_events (id, kind, subject, outcome, sent_at) VALUES ($1, 'export', $2, $3, now())
                ON CONFLICT (id) DO UPDATE SET outcome = excluded.outcome, sent_at = excluded.sent_at`,
            [p.export_id, p.subject, JSON.stringify({ result: outcome, files: part.files.length, tables: statuses })]);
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

    // The map as made, read-only: the frozen columns and erase policy themselves, so nothing outside can change them.
    const view = Object.freeze(entries.map((e) => Object.freeze({ table: e.table, subject: e.subject, file: e.file, columns: e.columns, erase: e.erase })));
    return { apply, exportPart, exportReport, erase, ensureSchema, consumer, TOPICS, tables: view };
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
 *   - a table the service's own code exports and erases (extraExport/extraErase) is { table, handles: ['owner',
 *     'created_by'] } in `tables`: the owner columns that code finds a person's rows by. It covers those columns, and
 *     only when the table has each of them (a misspelt, renamed or dropped column reports the table); a person column
 *     it does not name (one added later) is reported until the code handles it and the entry names it, a table map
 *     entry covers it or it is exempted. A column outside PERSON_COLUMNS (buyer_id) is accepted once the table has it.
 *     A bare name ('t' or { table: 't' } with neither subject nor handles) throws: it said nothing about which columns
 *     anyone handles (up to 0.248.0 it covered the whole table by its name alone), and so does an empty or malformed
 *     `handles` or an entry with both subject and handles;
 *   - a task child { table, key, parent } covers its `key` column (a task's key, not a person) only when the schema has
 *     a foreign key from table(key) to `parent` declared ON DELETE CASCADE, and `parent` is owned: a table map entry
 *     with its subject column, a handled table with every column it names, or a task child that is verified the same
 *     way, and no table map entry of `parent` anonymizes or keeps its rows (a parent row that stays never cascades, so
 *     a child of one, or of telemetry_samples the SDK anonymizes, is reported; pass accountData.tables, whose entries
 *     carry their erase, or give `erase` on each entry). The cascade is what proves the child's rows go when the parent's are erased: with NO ACTION or RESTRICT the
 *     erase fails on them, with SET NULL or SET DEFAULT they stay behind, detached. A child whose rows the service's
 *     own erase removes is a handled table in `tables` instead, { table, handles: [<the columns its erase goes by>] }.
 *     A declared link that does not hold reports the table.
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

    const whole = new Set([TELEMETRY_TABLE]); // covered as a whole: telemetry, exempt tables
    const owners = []; // { table, subject }: a table map entry
    const handled = new Map(); // table → Set of the owner columns the service's own code handles
    for (const entry of tables) {
        const isObject = !!entry && typeof entry === 'object';
        const table = ident(isObject ? entry.table : entry, 'tables entry');
        if (isObject && entry.handles === undefined && entry.subject != null) {
            // The erase policy as createAccountData reads it (left out is 'delete'): only a delete removes the row.
            owners.push({ table, subject: ident(entry.subject, `${table}: subject column`), deletes: !entry.erase || entry.erase === 'delete' });
            continue;
        }
        if (!isObject || entry.handles === undefined) {
            throw new TypeError(`openvibe-sdk/account-data: uncovered: tables entry "${table}" is a bare name; say which owner columns the service's own code handles, { table: '${table}', handles: ['owner'] }, or exempt it with the reason`);
        }
        if (entry.subject != null) throw new TypeError(`openvibe-sdk/account-data: uncovered: tables entry "${table}" has both subject and handles; a table map entry or the service's own code, not both`);
        if (!Array.isArray(entry.handles) || !entry.handles.length) throw new TypeError(`openvibe-sdk/account-data: uncovered: ${table}: handles must list the owner columns the service's own code handles`);
        const says = handled.get(table) || new Set();
        for (const c of entry.handles) says.add(ident(c, `${table}: handles column`));
        handled.set(table, says);
    }
    const links = taskKeyed.map((entry) => {
        if (!entry || typeof entry !== 'object') {
            throw new TypeError(`openvibe-sdk/account-data: uncovered: taskKeyed "${entry}" needs { table, key, parent }: the task-key column and the owned table it references. A table the service's own export and erase handle moves to tables: [{ table: '${entry}', handles: ['owner'] }] (the columns it goes by); one left out on purpose moves to exempt with the reason`);
        }
        const table = ident(entry.table, 'taskKeyed table');
        return { table, key: ident(entry.key, `taskKeyed ${table}: key column`), parent: ident(entry.parent, `taskKeyed ${table}: parent table`) };
    });
    const exemptColumns = new Map(); // table → Set of columns
    for (const [name, reason] of Object.entries(exempt)) {
        const [table, column, extra] = name.split('.');
        ident(table, 'exempt table');
        if (column !== undefined) ident(column, `exempt ${table}: column`);
        if (extra !== undefined) throw new TypeError(`openvibe-sdk/account-data: uncovered: exempt "${name}" is 'table' or 'table.column'`);
        if (typeof reason !== 'string' || !reason.trim()) throw new TypeError(`openvibe-sdk/account-data: uncovered: exempt "${name}" needs a reason`);
        if (column === undefined) whole.add(table); else exemptColumns.set(table, (exemptColumns.get(table) || new Set()).add(column));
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
    // A handled table: the code goes by columns the table must still have; each one it has is covered.
    const handledOk = (table) => handled.has(table) && schema.has(table) && [...handled.get(table)].every((c) => has(table, c));
    for (const [table, says] of handled) {
        if (!schema.has(table)) continue; // not made yet
        if (handledOk(table)) for (const c of says) cover(table, c);
        else reported.add(table); // the code handles a column the table no longer has (or never had)
    }
    // A task child holds when its foreign key is real and cascades, and its parent's rows are deleted by the erase; a chain
    // resolves the parent first. A parent that any entry anonymizes or keeps stays, so its cascade never fires: its children
    // do not hold. An exempt table owns nothing, and the SDK's own telemetry is anonymized, so a child of either never holds.
    const owned = (table) => !owners.some((o) => o.table === table && !o.deletes)
        && (owners.some((o) => o.table === table && has(table, o.subject)) || handledOk(table));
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

/** The path as nginx matches it: percent-decoded, repeated slashes merged, any case. */
function isInternalPath(pathname) {
    let p = String(pathname || '');
    try { p = decodeURIComponent(p); } catch { /* a broken escape: match the raw path */ }
    return /^\/internal(\/|$)/i.test(p.replace(/\/{2,}/g, '/'));
}

/**
 * Why `endpoint` can never receive a delivery, or null. The host allow-list is Events' own to apply. The reasons are
 * fixed text: none of them repeats any part of the endpoint.
 */
function endpointProblem(endpoint) {
    let u;
    try { u = new URL(String(endpoint)); } catch { return 'is not a URL'; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'is not http or https';
    if (u.username || u.password) return 'carries credentials, which Events refuses';
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const loopback = host === 'localhost' || host === '::1' || /^127\./.test(host);
    if (!loopback && isInternalPath(u.pathname)) return 'has an /internal/ path on a public address (nginx answers 404 there); use the service\'s loopback address, e.g. http://127.0.0.1:<port>/internal/events';
    return null;
}

/**
 * An endpoint as a log line names it: its origin only. The user, password, path, query and fragment may carry a token,
 * so none of them is ever written, and a value that is not an http(s) URL is not echoed at all.
 */
function endpointForLog(endpoint) {
    try {
        const u = new URL(String(endpoint));
        if (u.protocol === 'http:' || u.protocol === 'https:') return `${u.protocol}//${u.host}`;
    } catch { /* not a URL */ }
    return '[endpoint withheld]';
}

/** The URL as Events stores it (URL.toString()), so a row matches however the setting was written. */
function sameEndpoint(a, b) {
    try { return new URL(String(a)).toString() === new URL(String(b)).toString(); } catch { return a === b; }
}

/** Thrown inside an attempt once stop() was called, so no further request is made. */
class SubscriptionsStopped extends Error {}

/** The problem codes Events answers a subscription call with: only these are ever written to a log. */
const EVENTS_CODES = new Set([
    'events.subscription_exists', 'events.subscription_limit', 'events.quota_exceeded', 'events.endpoint_not_allowed',
    'events.bad_topic', 'events.topic_not_allowed', 'events.bad_request', 'events.not_found', 'capability.denied',
    'rate_limited',
]);

/** A subscription id as a success or pause line names it: Events' own id shape (sub_ and letters/digits), or withheld. */
function idForLog(id) {
    return typeof id === 'string' && /^sub_[A-Za-z0-9]{1,40}$/.test(id) ? id : '[id withheld]';
}

/**
 * A failed step, described by trusted parts only: the step (fixed text and the configured topic), the HTTP status when
 * there was one, and Events' problem code when it is one of its known codes. Nothing else from an answer (no id, no
 * detail), a thrown error, a URL or a token endpoint is kept.
 */
class SubscriptionProblem extends Error {
    constructor(scope, { status, code, why } = {}) {
        const st = Number.isInteger(status) && status >= 100 && status <= 599 ? ` ${status}` : '';
        const cd = typeof code === 'string' && EVENTS_CODES.has(code) ? ` ${code}` : '';
        super(`${scope}:${st || (why ? '' : ' no answer')}${cd}${why ? ` ${why}` : ''}`);
    }
}

/** The text a failure is logged with: a SubscriptionProblem's own, never another error's message. */
function problemText(err) {
    return err instanceof SubscriptionProblem ? err.message : 'unexpected error';
}

/**
 * The boot-time half: make sure every topic in `topics` (default the two account topics) has an enabled Events
 * subscription at this service's loopback `endpoint`, retried with backoff in the background. Off (null) when the
 * Events URL, the delivery secret or the client secret is unset, and refused (null, with a warning) when the endpoint
 * could never be delivered to. The token is this service's own, audience openvibe.events, scope
 * events.subscription.manage; Events lists and changes only the calling service's own rows.
 *
 * A topic counts only on a receipt from Events: a row with an id, that topic, this endpoint (as Events stores it) and
 * `enabled: true`, from the listing, the create's answer, or the row a 409 names. Per topic:
 * - an enabled row at the endpoint is left alone (a restart creates nothing);
 * - a disabled row at the endpoint was disabled on purpose (Events disables a service's subscription only when asked):
 *   it stays paused, nothing is created next to it, and the topic is reported and not retried;
 * - otherwise one is created. A create Events accepted without a receipt (an empty or other success) is never sent
 *   again in this run: the rows are listed again, now and on every retry, until it shows; until then the topic is not
 *   done and its prior rows are kept. A create that was refused or got no answer is sent again on a retry (Events
 *   answers a second one for the same topic and endpoint with a 409 naming the first, which is then read).
 * Each topic is worked on its own: one that fails does not stop the others, and a topic once settled (enabled or
 * paused) is not worked again on a retry. Only once a topic is confirmed are this service's other enabled rows for it
 * at an address that can never be delivered to (a public /internal/ path) disabled. Every change is logged with the
 * subscription id; an endpoint is logged as its origin only; a failure is logged as its step, the HTTP status and a
 * known Events problem code, nothing else. stop() ends the work before its next request.
 *
 *   const subs = startSubscriptions({ eventsUrl, endpoint: `http://127.0.0.1:${port}/internal/events`, secret,
 *       networkInternalUrl, clientId, clientSecret });
 *   // graceful stop: subs && subs.stop()
 *
 * `done` resolves true once every topic is subscribed, false when a topic's row is paused, the retries ran out or
 * stop() came first.
 */
function startSubscriptions({
    eventsUrl, endpoint, secret, topics = TOPICS, networkInternalUrl, clientId, clientSecret,
    fetch: fetchImpl = globalThis.fetch, log = console, delays = [0, 10_000, 60_000, 5 * 60_000, 15 * 60_000],
} = {}) {
    if (!eventsUrl || !endpoint || !secret || !clientId || !clientSecret || !networkInternalUrl) return null;
    // 12-10: Bench and Cam pointed at https://<site>/internal/events and missed every account export since October.
    const problem = endpointProblem(endpoint);
    if (problem) {
        log.warn(`[Events] not subscribing ${endpointForLog(endpoint)}: the endpoint ${problem}`);
        return null;
    }
    const wanted = [...new Set(topics)];
    const at = endpointForLog(endpoint);
    let stopped = false;
    const base = String(eventsUrl).replace(/\/+$/, '');
    const tokens = createServiceTokenClient({ tokenUrl: `${String(networkInternalUrl).replace(/\/+$/, '')}/oauth/token`, clientId, clientSecret, audience: 'openvibe.events', scope: 'events.subscription.manage', fetch: fetchImpl });
    const halt = () => { if (stopped) throw new SubscriptionsStopped('stopped'); };
    /** One request; `scope` names the step in a failure. A token or transport failure becomes a SubscriptionProblem. */
    const call = async (scope, method, path, body) => {
        halt();
        let auth;
        try { auth = await tokens.authHeaders(); } catch (err) {
            halt();
            throw new SubscriptionProblem(`${scope}: getting the events token`, { status: err && err.status });
        }
        halt();
        let res;
        try {
            res = await fetchImpl(`${base}${path}`, {
                method, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000),
                headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...auth },
            });
        } catch {
            halt();
            throw new SubscriptionProblem(scope);
        }
        if (res.status === 401) tokens.invalidate();
        const parsed = await res.json().catch(() => null);
        halt();
        return { status: res.status, ok: res.ok, body: parsed && typeof parsed === 'object' ? parsed : {} };
    };
    const subPath = (id) => `/api/v1/subscriptions/${encodeURIComponent(id)}`;
    const list = async () => {
        const listed = await call('listing subscriptions', 'GET', '/api/v1/subscriptions');
        if (!listed.ok || !Array.isArray(listed.body.subscriptions)) throw new SubscriptionProblem('listing subscriptions', { status: listed.status, why: listed.ok ? 'no list in the answer' : '' });
        return listed.body.subscriptions.filter((s) => s && typeof s === 'object');
    };
    const isRow = (s, topic) => typeof s.id === 'string' && s.id !== '' && s.topic_pattern === topic && sameEndpoint(s.endpoint, endpoint);
    /** 'live' (a receipt: enabled), 'paused' (disabled on purpose), 'unknown' (a row that says neither), or 'missing'. */
    const state = (topic, rows) => {
        const here = rows.filter((s) => isRow(s, topic));
        if (here.some((s) => s.enabled === true)) return { is: 'live', row: here.find((s) => s.enabled === true) };
        if (here.some((s) => s.enabled === false)) return { is: 'paused', row: here.find((s) => s.enabled === false) };
        return { is: here.length ? 'unknown' : 'missing', row: here[0] };
    };
    const paused = (topic, row) => {
        log.warn(`[Events] subscription ${idForLog(row.id)} (${topic} → ${at}) is disabled; left paused, nothing created next to it. Enable it in Events to resume deliveries.`);
        return 'paused';
    };
    /** The topics whose create Events accepted without a receipt: listed again on a retry, never created again. */
    const accepted = new Set();
    /** 'live' or 'paused' when settled from what Events showed; throws when it is still open. */
    const settled = (topic, now) => {
        if (now.is === 'live') {
            if (accepted.has(topic)) log.log(`[Events] subscription created: ${idForLog(now.row.id)} (${topic} → ${at})`);
            return 'live';
        }
        if (now.is === 'paused') return paused(topic, now.row);
        if (now.is === 'unknown') throw new SubscriptionProblem(topic, { why: 'Events listed a subscription without saying whether it is enabled' });
        return null;
    };
    const ensure = async (topic, rows) => {
        const known = settled(topic, state(topic, rows));
        if (known) return known;
        if (accepted.has(topic)) {
            throw new SubscriptionProblem(`subscribing to ${topic}`, { why: 'Events accepted the create but shows no enabled subscription for it; not sent again' });
        }
        const r = await call(`subscribing to ${topic}`, 'POST', '/api/v1/subscriptions', { topic_pattern: topic, endpoint, secret });
        if (r.ok && isRow(r.body, topic) && r.body.enabled === true) {
            log.log(`[Events] subscription created: ${idForLog(r.body.id)} (${topic} → ${at})`);
            return 'live';
        }
        if (r.ok) {
            // A success without a receipt: whatever it made is found by listing, never by creating a second row.
            accepted.add(topic);
            const again = settled(topic, state(topic, await list()));
            if (again) return again;
            throw new SubscriptionProblem(`subscribing to ${topic}`, { status: r.status, why: 'accepted with no enabled subscription to show for it; not sent again' });
        }
        // A racing duplicate is done only when the row it names is ours and enabled; a full quota is not done.
        const named = r.body.subscription_id;
        if (r.status !== 409 || r.body.code !== 'events.subscription_exists' || typeof named !== 'string' || !named) {
            throw new SubscriptionProblem(`subscribing to ${topic}`, { status: r.status, code: r.body.code });
        }
        const got = await call(`reading the subscription Events named for ${topic}`, 'GET', subPath(named));
        if (got.ok && got.body.id === named && isRow(got.body, topic)) {
            if (got.body.enabled === true) return 'live';
            if (got.body.enabled === false) return paused(topic, got.body);
        }
        throw new SubscriptionProblem(`reading the subscription Events named for ${topic}`, { status: got.status, why: 'not confirmed enabled' });
    };
    const retireStale = async (topic, rows) => {
        for (const s of rows) {
            if (s.topic_pattern !== topic || sameEndpoint(s.endpoint, endpoint) || s.enabled !== true || typeof s.id !== 'string') continue;
            const why = endpointProblem(s.endpoint);
            if (!why) continue; // another address of this service's that can deliver is its owner's choice
            const scope = `disabling a stale ${topic} subscription at ${endpointForLog(s.endpoint)}`;
            let r;
            try { r = await call(scope, 'POST', `${subPath(s.id)}/disable`); } catch (err) {
                if (err instanceof SubscriptionsStopped) throw err;
                log.warn(`[Events] could not disable: ${problemText(err)}`);
                continue;
            }
            if (r.ok && r.body.id === s.id && r.body.enabled === false) log.warn(`[Events] subscription ${idForLog(s.id)} disabled: its endpoint at ${endpointForLog(s.endpoint)} ${why} (${topic} now → ${at})`);
            else log.warn(`[Events] could not disable: ${new SubscriptionProblem(scope, { status: r.status, code: r.body.code }).message}`);
        }
    };
    /** Each topic once settled: 'live' or 'paused' (neither is worked again). */
    const outcome = new Map();
    /**
     * Works every topic not yet settled, each on its own. Resolves true when every topic is live, false when all are
     * settled and one is paused; throws (to be retried) when any is still open, after the others were worked.
     */
    const attempt = async () => {
        const rows = await list();
        const open = [];
        for (const topic of wanted) {
            if (outcome.has(topic)) continue;
            try {
                const got = await ensure(topic, rows);
                outcome.set(topic, got);
                if (got === 'live') await retireStale(topic, rows);
            } catch (err) {
                if (err instanceof SubscriptionsStopped) throw err;
                open.push(problemText(err));
            }
        }
        if (open.length) throw new SubscriptionProblem('not every topic is subscribed', { why: `(${open.join('; ')})` });
        return wanted.every((t) => outcome.get(t) === 'live');
    };
    let i = 0;
    let timer = null;
    let settle;
    const done = new Promise((resolve) => { settle = resolve; });
    const schedule = (ms) => { timer = setTimeout(run, ms); if (timer.unref) timer.unref(); };
    function run() {
        timer = null;
        if (stopped) return;
        attempt().then((all) => settle(all), (err) => {
            if (stopped) return;
            if (++i < delays.length) schedule(delays[i]);
            else { log.warn(`[Events] subscriptions not created: ${problemText(err)}`); settle(false); }
        });
    }
    schedule(delays[0] || 0);
    return { topics: wanted, endpoint, done, stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; settle(false); } };
}

module.exports = { createAccountData, createNetworkSender, startSubscriptions, uncovered, ACCOUNT_DATA_SCHEMA, TOPICS };
