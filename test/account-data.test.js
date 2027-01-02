'use strict';
/**
 * openvibe-sdk/account-data against real PostgreSQL (PGlite) and a stand-in Network: the export part, the erase
 * (delete, anonymize, keep, aliases), idempotency per export/deletion id, retries, the signed consumer, the telemetry
 * the SDK covers by itself and the guard that finds a table with a person column nobody covers.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const { run, stubServer } = require('./helpers');
const { createDb } = require('../src/db');
const { signDeliveryHeaders } = require('../src/events');
const { telemetrySchema } = require('../src/telemetry');
const { validate } = require('openvibe-contracts');
const { createAccountData, createNetworkSender, startSubscriptions, uncovered, ACCOUNT_DATA_SCHEMA, TOPICS } = require('../src/account-data');

const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const OLD = 'usr_01JZ0000000000000000000MRG';
const EXP = 'exp_01JZ0000000000000000000EXP';
const DEL = 'del_01JZ0000000000000000000DEX';
// Fixture secrets, built so they never look like a real key to a scanner.
const SECRET = `whsec_${'fixture'.repeat(6)}`;
const WRONG = `whsec_${'mismatch'.repeat(5)}`;
const quiet = { log() {}, warn() {} };

async function setup() {
    const db = createDb({ pglite: true });
    await db.exec(`CREATE TABLE plans (id TEXT PRIMARY KEY, owner TEXT, title TEXT, created_at TIMESTAMPTZ DEFAULT now());
        CREATE TABLE posts (id TEXT PRIMARY KEY, author TEXT, body TEXT, created_at TIMESTAMPTZ DEFAULT now());
        CREATE TABLE ledger (id TEXT PRIMARY KEY, subject TEXT, amount INT, secret_note TEXT)`);
    await db.exec(`INSERT INTO plans (id, owner, title, created_at) VALUES
        ('p1', 'user:${A}', 'week one', '2026-10-01T00:00:00Z'), ('p2', 'user:${A}', 'week two', '2026-10-02T00:00:00Z'),
        ('p3', 'user:${B}', 'not yours', '2026-10-02T00:00:00Z'), ('p4', 'user:${OLD}', 'from the merged account', '2026-09-01T00:00:00Z');
        INSERT INTO posts (id, author, body) VALUES ('s1', '${A}', 'hello'), ('s2', '${B}', 'reply');
        INSERT INTO ledger (id, subject, amount, secret_note) VALUES ('l1', '${A}', 5, 'staff only')`);
    const accountData = createAccountData({
        db, service: 'food', log: quiet, rowLimit: 1,
        tables: [
            { table: 'plans', subject: 'owner', value: (s) => `user:${s}`, file: 'plans.json' },
            { table: 'posts', subject: 'author', erase: { anonymize: { body: '[deleted]' } } },
            { table: 'ledger', subject: 'subject', columns: ['id', 'amount'], erase: { keep: 'a ledger' } },
            { table: 'not_created_yet', subject: 'owner' },
        ],
    });
    await accountData.ensureSchema();
    return { db, accountData };
}

async function network({ partStatus = 201, confirmStatus = 201 } = {}) {
    const calls = [];
    const stub = await stubServer(async (req, res, body) => {
        if (req.url === '/oauth/token') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ access_token: 'tok', expires_in: 300 })); }
        calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body.toString() || 'null') });
        res.statusCode = req.url.includes('/parts') ? (typeof partStatus === 'function' ? partStatus() : partStatus) : (typeof confirmStatus === 'function' ? confirmStatus() : confirmStatus);
        res.end('{}');
    });
    const send = createNetworkSender({ networkInternalUrl: stub.url, clientId: 'food', clientSecret: 'secret' });
    return { stub, calls, send };
}

const exportEvent = { event_id: 'evt_1', event_type: 'network.account.export_requested', source: 'network', payload: { export_id: EXP, subject: A } };
const deleteEvent = { event_id: 'evt_2', event_type: 'network.account.deleted', source: 'network', payload: { deletion_id: DEL, subject: A, aliases: [OLD] } };

run([
    ['a table map that could inject SQL or write a bad file name is refused when it is made', async () => {
        const db = createDb({ pglite: true });
        assert.throws(() => createAccountData({ db, service: 'x', tables: [{ table: 'plans; DROP TABLE x', subject: 'owner' }] }), /plain identifier/);
        assert.throws(() => createAccountData({ db, service: 'x', tables: [{ table: 'plans', subject: 'owner', file: '../plans.json' }] }), /flat name/);
        assert.throws(() => createAccountData({ db, service: 'x', tables: [{ table: 'a', subject: 's', file: 'f.json' }, { table: 'b', subject: 's', file: 'f.json' }] }), /two tables/);
        assert.throws(() => createAccountData({ db, service: 'x', tables: [{ table: 'a', subject: 's', erase: 'shred' }] }), /erase is/);
        assert.deepEqual(TOPICS, ['network.account.export_requested', 'network.account.deleted']);
        assert.match(ACCOUNT_DATA_SCHEMA, /account_data_events/);
        await db.close();
    }],

    ['the export part: the person\'s rows in their stored form, listed columns only, cut at the row limit, missing tables skipped', async () => {
        const { db, accountData } = await setup();
        const part = await accountData.exportPart(A);
        assert.equal(part.subject, A);
        assert.deepEqual(part.files.map((f) => f.name), ['plans.json', 'posts.json', 'ledger.json']);
        const plans = part.files.find((f) => f.name === 'plans.json').content;
        assert.equal(plans.length, 1, 'cut at rowLimit 1');
        assert.equal(plans[0].id, 'p2', 'newest first');
        assert.deepEqual(part.truncated, ['plans.json']);
        assert.deepEqual(Object.keys(part.files.find((f) => f.name === 'ledger.json').content[0]).sort(), ['amount', 'id'], 'only the listed columns');
        assert.ok(!JSON.stringify(part).includes('not yours'), 'nobody else\'s rows');
        await db.close();
    }],

    ['a columns list is a hard ceiling at latest and N−1: a partial schema exports only approved fields, an empty one never widens', async () => {
        // A toy, wallet-free fixture: two approved fields and one internal-only field, under three installed schemas.
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE toys_latest (id TEXT, owner TEXT, label TEXT, colour TEXT, internal_note TEXT);
            CREATE TABLE toys_prev (id TEXT, owner TEXT, label TEXT, internal_note TEXT);
            CREATE TABLE toys_other (id TEXT, owner TEXT, internal_note TEXT);
            CREATE TABLE toys_none (id TEXT, owner TEXT, label TEXT);
            CREATE TABLE telemetry_samples (subject TEXT, internal_note TEXT)`);
        for (const t of ['toys_latest', 'toys_prev', 'toys_other']) await db.exec(`INSERT INTO ${t} (id, owner, internal_note) VALUES ('t1', '${A}', 'staff only')`);
        await db.exec(`UPDATE toys_latest SET label = 'red ball', colour = 'red'; UPDATE toys_prev SET label = 'red ball';
            INSERT INTO telemetry_samples VALUES ('${A}', 'staff only')`);
        const approved = ['label', 'colour'];
        const warned = [];
        const accountData = createAccountData({
            db, service: 'toys', log: { log() {}, warn: (m) => warned.push(m) },
            tables: ['toys_latest', 'toys_prev', 'toys_other', 'toys_none', 'toys_unshipped'].map((table) => ({ table, subject: 'owner', columns: approved })),
        });
        const { part, tables } = await accountData.exportReport(A);
        const file = (name) => part.files.find((f) => f.name === name);
        assert.deepEqual(file('toys_latest.json').content, [{ label: 'red ball', colour: 'red' }], 'latest: the approved fields');
        assert.deepEqual(file('toys_prev.json').content, [{ label: 'red ball' }], 'N−1: only the approved fields that exist');
        assert.equal(file('toys_other.json'), undefined, 'no approved field installed: left out, not the whole row');
        assert.equal(file('telemetry.json'), undefined, 'the SDK\'s own telemetry list never widens either');
        assert.ok(!JSON.stringify(part).includes('staff only'), 'no internal-only field anywhere');
        assert.deepEqual(tables, {
            'toys_latest.json': 'exported', 'toys_prev.json': 'exported', 'toys_other.json': 'incompatible',
            'toys_none.json': 'empty', 'toys_unshipped.json': 'absent', 'telemetry.json': 'incompatible',
        });
        assert.deepEqual(await accountData.exportPart(A), part, 'exportPart sends the same part, contract-shaped');
        assert.deepEqual(Object.keys(part).sort(), ['files', 'subject', 'truncated']);
        assert.ok(warned.some((m) => /toys_other\.json left out/.test(m)));
        assert.throws(() => createAccountData({ db, service: 'toys', tables: [{ table: 'toys_latest', subject: 'owner', columns: [] }] }), /at least one column/);
        // Only leaving the key out opts into the whole row: an explicit null (or undefined, or a bare string) is refused.
        for (const columns of [null, undefined, 'label']) {
            assert.throws(() => createAccountData({ db, service: 'toys', tables: [{ table: 'toys_other', subject: 'owner', columns }] }), /at least one column/, `columns: ${columns}`);
        }

        // apply() keeps the statuses with the export, and a duplicate request stays idempotent.
        await accountData.ensureSchema();
        const { stub, calls, send } = await network();
        assert.equal(await accountData.apply(exportEvent, { send }), 'exported');
        assert.equal(await accountData.apply(exportEvent, { send }), 'unchanged');
        assert.equal(calls.length, 1);
        assert.ok(!JSON.stringify(calls[0].body).includes('staff only'));
        const outcome = await db.value('SELECT outcome FROM account_data_events WHERE id = $1', [EXP]);
        assert.equal(outcome.tables['toys_other.json'], 'incompatible');
        await stub.close();
        await db.close();
    }],

    ['a configured order column the installed schema lacks falls back to the default order; the export still goes out', async () => {
        // Approved-only fixture: an older schema without the configured sort column, and telemetry without `at`.
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE toys_old (id TEXT, owner TEXT, label TEXT, internal_note TEXT, created_at TIMESTAMPTZ);
            CREATE TABLE telemetry_samples (subject TEXT, service TEXT, operation TEXT, internal_note TEXT)`);
        await db.exec(`INSERT INTO toys_old VALUES ('t1', '${A}', 'old ball', 'staff only', '2026-10-01T00:00:00Z'), ('t2', '${A}', 'new ball', 'staff only', '2026-10-02T00:00:00Z');
            INSERT INTO telemetry_samples VALUES ('${A}', 'toys', 'list', 'staff only')`);
        const warned = [];
        const accountData = createAccountData({
            db, service: 'toys', log: { log() {}, warn: (m) => warned.push(m) },
            tables: [{ table: 'toys_old', subject: 'owner', columns: ['label'], order: 'sorted_at' }],
        });
        const { part, tables } = await accountData.exportReport(A);
        assert.deepEqual(part.files.find((f) => f.name === 'toys_old.json').content, [{ label: 'new ball' }, { label: 'old ball' }], 'approved fields, created_at order');
        assert.deepEqual(part.files.find((f) => f.name === 'telemetry.json').content, [{ service: 'toys', operation: 'list' }], 'telemetry without `at` still exports its approved fields');
        assert.deepEqual(tables, { 'toys_old.json': 'exported', 'telemetry.json': 'exported' });
        assert.ok(!JSON.stringify(part).includes('staff only'), 'the ceiling holds under the fallback order');
        assert.ok(warned.some((m) => /toys_old\.json ordered by created_at/.test(m)));
        await db.close();
    }],

    ['with no usable order or created_at the export orders by a sortable column (never json), the key breaks ties, and an unsortable table alone is left out', async () => {
        // An older schema: the approved details JSON comes first and label TEXT second, no created_at and no order configured.
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE toys_legacy (details JSON, label TEXT, owner TEXT, internal_note TEXT);
            CREATE TABLE toys_sorted (details JSON, owner TEXT, label TEXT, internal_note TEXT);
            CREATE TABLE toys_keyed (id TEXT PRIMARY KEY, details JSON, owner TEXT, label TEXT, created_at TIMESTAMPTZ);
            CREATE TABLE toys_opaque (details JSON, owner TEXT, internal_note TEXT)`);
        await db.exec(`INSERT INTO toys_legacy VALUES ('{"size": 1}', 'a ball', '${A}', 'staff only'), ('{"size": 2}', 'b ball', '${A}', 'staff only');
            INSERT INTO toys_sorted VALUES ('{"size": 1}', '${A}', 'a ball', 'staff only'), ('{"size": 2}', '${A}', 'b ball', 'staff only');
            INSERT INTO toys_keyed VALUES ('k1', '{"size": 1}', '${A}', 'first', '2026-10-01T00:00:00Z'), ('k2', '{"size": 2}', '${A}', 'second', '2026-10-01T00:00:00Z'),
                ('k0', '{"size": 0}', '${A}', 'older', '2026-09-01T00:00:00Z');
            INSERT INTO toys_opaque VALUES ('{"size": 3}', '${A}', 'staff only')`);
        // toys_opaque's columns are all reported unsortable, as an owner column of a type ORDER BY cannot use would be.
        const opaque = {
            ...db,
            many: async (sql, params) => {
                const rows = await db.many(sql, params);
                return /information_schema\.columns/.test(sql) && params && params[0] === 'toys_opaque' ? rows.map((r) => ({ ...r, data_type: 'json' })) : rows;
            },
        };
        const warned = [];
        const accountData = createAccountData({
            db: opaque, service: 'toys', log: { log() {}, warn: (m) => warned.push(m) }, rowLimit: 1,
            tables: [
                { table: 'toys_legacy', subject: 'owner', columns: ['details', 'label'] },
                { table: 'toys_sorted', subject: 'owner', columns: ['details', 'label'], order: 'details' },
                { table: 'toys_keyed', subject: 'owner', columns: ['id', 'label'] },
                { table: 'toys_opaque', subject: 'owner', columns: ['details'] },
            ],
        });
        const { part, tables } = await accountData.exportReport(A);
        const file = (name) => (part.files.find((f) => f.name === name) || {}).content;
        assert.deepEqual(file('toys_legacy.json'), [{ details: { size: 2 }, label: 'b ball' }], 'ordered by label, never by the json column');
        assert.deepEqual(file('toys_sorted.json'), [{ details: { size: 2 }, label: 'b ball' }], 'a configured json order falls back too');
        assert.deepEqual(file('toys_keyed.json'), [{ id: 'k2', label: 'second' }], 'equal created_at: the key breaks the tie');
        assert.equal(file('toys_opaque.json'), undefined, 'nothing sortable: left out, not the whole export failing');
        assert.deepEqual(tables, {
            'toys_legacy.json': 'exported', 'toys_sorted.json': 'exported', 'toys_keyed.json': 'exported', 'toys_opaque.json': 'incompatible',
            'telemetry.json': 'absent',
        });
        assert.deepEqual(part.truncated, ['toys_legacy.json', 'toys_sorted.json', 'toys_keyed.json', 'toys_opaque.json'], 'the left-out file holding the person\'s rows is named');
        assert.ok(!JSON.stringify(part).includes('staff only'), 'the ceiling holds under the fallback order');
        assert.ok(warned.some((m) => /toys_sorted\.json ordered by label: the installed toys_sorted cannot sort the order column details/.test(m)));
        assert.ok(warned.some((m) => /toys_opaque\.json left out of the export: .*no column it can be ordered by/.test(m)));

        // The same through apply(): the part goes out with the approved data and the statuses are kept.
        await db.exec(ACCOUNT_DATA_SCHEMA);
        const { stub, calls, send } = await network();
        assert.equal(await accountData.apply(exportEvent, { send }), 'exported');
        assert.deepEqual(calls[0].body.files.map((f) => f.name), ['toys_legacy.json', 'toys_sorted.json', 'toys_keyed.json']);
        assert.equal((await db.value('SELECT outcome FROM account_data_events WHERE id = $1', [EXP])).tables['toys_opaque.json'], 'incompatible');
        await stub.close();
        await db.close();
    }],

    ['the fallback order never uses a column the list leaves out, and a left-out file holding the person\'s rows is named incomplete', async () => {
        // No created_at, no key, no order configured: the hidden risk_score comes first, the approved label second.
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE toys (owner TEXT, risk_score INT, label TEXT);
            CREATE TABLE toys_gone (owner TEXT, internal_note TEXT);
            CREATE TABLE toys_moved (id TEXT, internal_note TEXT);
            CREATE TABLE toys_none (owner TEXT, internal_note TEXT)`);
        await db.exec(`INSERT INTO toys VALUES ('${A}', 1, 'a'), ('${A}', 9, 'b'), ('${A}', 5, 'c'), ('${B}', 7, 'theirs');
            INSERT INTO toys_gone VALUES ('${A}', 'staff only'); INSERT INTO toys_moved VALUES ('m1', 'staff only');
            INSERT INTO toys_none VALUES ('${B}', 'staff only')`);
        const accountData = createAccountData({
            db, service: 'toys', log: quiet, rowLimit: 2,
            tables: ['toys', 'toys_gone', 'toys_moved', 'toys_none'].map((table) => ({ table, subject: 'owner', columns: ['label'] })),
        });
        const { part, tables } = await accountData.exportReport(A);
        assert.deepEqual(part.files, [{ name: 'toys.json', content: [{ label: 'c' }, { label: 'b' }] }],
            'ordered and cut by the exported label, never by the hidden risk_score (which would give b, c)');
        assert.deepEqual(tables, { 'toys.json': 'exported', 'toys_gone.json': 'incompatible', 'toys_moved.json': 'incompatible', 'toys_none.json': 'incompatible', 'telemetry.json': 'absent' });
        assert.deepEqual(part.truncated, ['toys.json', 'toys_gone.json', 'toys_moved.json'],
            'the person\'s rows left out are named; a table that cannot tell is named; one with none of theirs is not');
        assert.ok(!JSON.stringify(part).includes('staff only') && !JSON.stringify(part).includes('theirs'));

        await accountData.ensureSchema();
        const { stub, calls, send } = await network();
        assert.equal(await accountData.apply(exportEvent, { send }), 'exported');
        assert.deepEqual(calls[0].body, part, 'the part sent is the one reported');
        assert.equal(validate('network.account-export-part@1', calls[0].body).valid, true, 'still network.account-export-part@1');
        await stub.close();
        await db.close();
    }],

    ['the columns ceiling, the file statuses and a custom reader\'s truncation and validation work together', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE toys (id TEXT PRIMARY KEY, owner TEXT, label TEXT, internal_note TEXT, created_at TIMESTAMPTZ);
            CREATE TABLE toys_other (id TEXT, owner TEXT, internal_note TEXT)`);
        await db.exec(`INSERT INTO toys VALUES ('t1', '${A}', 'old ball', 'staff only', '2026-10-01T00:00:00Z'), ('t2', '${A}', 'new ball', 'staff only', '2026-10-02T00:00:00Z');
            INSERT INTO toys_other VALUES ('o1', '${A}', 'staff only')`);
        let shape = 'flag';
        const seen = [];
        const accountData = createAccountData({
            db, service: 'toys', log: quiet, rowLimit: 1,
            tables: [
                { table: 'toys', subject: 'owner', columns: ['label'] },
                { table: 'toys_other', subject: 'owner', columns: ['label'] },
            ],
            extraExport: async (q, subject, opts) => {
                seen.push(opts && opts.rowLimit);
                if (shape === 'bad') return { file: [] };
                // A dataset with no file (export-part@1), and the table map file left out as incompatible, named again.
                if (shape === 'named') return { files: [{ name: 'boxes.json', content: [{ box: 1 }] }], truncated: ['attachments.json', 'toys_other.json'] };
                return [{ name: 'boxes.json', content: [{ box: 1 }], truncated: true }];
            },
        });
        await accountData.ensureSchema();
        const { part, tables } = await accountData.exportReport(A);
        assert.deepEqual(seen, [1], 'the reader gets the row limit');
        assert.deepEqual(part.files, [{ name: 'toys.json', content: [{ label: 'new ball' }] }, { name: 'boxes.json', content: [{ box: 1 }] }], 'flag stripped, approved fields only');
        assert.deepEqual(part.truncated, ['toys.json', 'toys_other.json', 'boxes.json'], 'both cuts and the left-out file named');
        assert.deepEqual(tables, { 'toys.json': 'exported', 'toys_other.json': 'incompatible', 'telemetry.json': 'absent' }, 'statuses cover the table map');
        assert.ok(!JSON.stringify(part).includes('staff only'));
        shape = 'named';
        const named = await accountData.exportReport(A);
        assert.deepEqual(named.part.truncated, ['toys.json', 'toys_other.json', 'attachments.json'], 'a dataset with no file is named once beside the left-out table');
        assert.deepEqual(named.part.files.map((f) => f.name), ['toys.json', 'boxes.json']);
        assert.deepEqual(named.tables, tables, 'the reader\'s names do not change the table statuses');
        assert.equal(validate('network.account-export-part@1', named.part).valid, true, 'still network.account-export-part@1');

        const { stub, calls, send } = await network();
        shape = 'bad';
        await assert.rejects(accountData.apply(exportEvent, { send }), /extraExport returned unknown key "file"/);
        assert.equal(calls.length, 0, 'a malformed reader result sends nothing');
        assert.equal(await db.maybe('SELECT id FROM account_data_events WHERE id = $1', [EXP]), null, 'and records nothing, so Events redelivers');
        shape = 'flag';
        assert.equal(await accountData.apply(exportEvent, { send }), 'exported');
        assert.deepEqual(calls[0].body.truncated, ['toys.json', 'toys_other.json', 'boxes.json']);
        const outcome = await db.value('SELECT outcome FROM account_data_events WHERE id = $1', [EXP]);
        assert.deepEqual(outcome, { result: 'exported', files: 2, tables: { 'toys.json': 'exported', 'toys_other.json': 'incompatible', 'telemetry.json': 'absent' } });
        await stub.close();
        await db.close();
    }],

    ['a custom reader cannot reuse a table map file name, even one left out as incompatible or absent, nor repeat a name', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE toys (id TEXT PRIMARY KEY, owner TEXT, label TEXT, internal_note TEXT, created_at TIMESTAMPTZ);
            CREATE TABLE toys_other (id TEXT, owner TEXT, internal_note TEXT)`);
        await db.exec(`INSERT INTO toys VALUES ('t1', '${A}', 'red ball', 'staff only', '2026-10-01T00:00:00Z');
            INSERT INTO toys_other VALUES ('o1', '${A}', 'staff only')`);
        let files = [];
        const accountData = createAccountData({
            db, service: 'toys', log: quiet,
            tables: [
                { table: 'toys', subject: 'owner', columns: ['label'] },
                { table: 'toys_other', subject: 'owner', columns: ['label'] },
                { table: 'toys_unshipped', subject: 'owner', columns: ['label'] },
            ],
            // The reader's rows hold the internal-only field: under a reserved name they would reach Network unchecked.
            extraExport: async (q, subject) => {
                const rows = await q.many('SELECT internal_note FROM toys_other WHERE owner = $1', [subject]);
                return files.map((name) => ({ name, content: rows }));
            },
        });
        await accountData.ensureSchema();
        const { stub, calls, send } = await network();
        for (const name of ['toys_other.json', 'toys_unshipped.json', 'telemetry.json', 'toys.json']) {
            files = [name];
            await assert.rejects(accountData.exportReport(A), new RegExp(`extraExport file "${name.replace('.', '\\.')}" is a table map export file`), name);
            await assert.rejects(accountData.apply(exportEvent, { send }), /is a table map export file/, `${name} through apply`);
        }
        files = ['boxes.json', 'boxes.json'];
        await assert.rejects(accountData.apply(exportEvent, { send }), /extraExport returned "boxes\.json" twice/);
        assert.equal(calls.length, 0, 'a colliding reader file sends nothing');
        assert.equal(await db.maybe('SELECT id FROM account_data_events WHERE id = $1', [EXP]), null, 'and records nothing, so Events redelivers');

        // Its own name goes out beside the table map's files, and the incompatible table still sends nothing.
        files = ['boxes.json'];
        assert.equal(await accountData.apply(exportEvent, { send }), 'exported');
        assert.deepEqual(calls[0].body.files.map((f) => f.name), ['toys.json', 'boxes.json']);
        assert.ok(!calls[0].body.files.some((f) => f.name === 'toys_other.json'), 'the incompatible file is not sent under any author');
        assert.equal((await db.value('SELECT outcome FROM account_data_events WHERE id = $1', [EXP])).tables['toys_other.json'], 'incompatible');
        await stub.close();
        await db.close();
    }],

    ['schema information is read afresh: an additive migration reaches the next export, still under the columns ceiling', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE toys (id TEXT, owner TEXT, label TEXT);
            INSERT INTO toys VALUES ('t1', '${A}', 'red ball')`);
        const accountData = createAccountData({ db, service: 'toys', log: quiet, tables: [{ table: 'toys', subject: 'owner', columns: ['label', 'colour'] }] });
        const before = await accountData.exportPart(A);
        assert.deepEqual(before.files[0].content, [{ label: 'red ball' }]);
        // The migration adds one approved field and one internal-only field while the service runs.
        await db.exec(`ALTER TABLE toys ADD COLUMN colour TEXT; ALTER TABLE toys ADD COLUMN internal_note TEXT;
            UPDATE toys SET colour = 'red', internal_note = 'staff only'`);
        const after = await accountData.exportPart(A);
        assert.deepEqual(after.files[0].content, [{ label: 'red ball', colour: 'red' }], 'the new approved field, nothing else');
        // A column dropped by a later migration is not selected from a stale list either.
        await db.exec('ALTER TABLE toys DROP COLUMN colour');
        assert.deepEqual((await accountData.exportPart(A)).files[0].content, [{ label: 'red ball' }]);
        await db.close();
    }],

    ['an export is pushed once with the service token; a redelivery is unchanged; a closed export is closed; a refusal is retried', async () => {
        const { db, accountData } = await setup();
        const { stub, calls, send } = await network();
        assert.equal(await accountData.apply(exportEvent, { send }), 'exported');
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, `/internal/account-exports/${EXP}/parts`);
        assert.equal(calls[0].auth, 'Bearer tok');
        assert.equal(calls[0].body.subject, A);
        assert.equal(await accountData.apply(exportEvent, { send }), 'unchanged');
        assert.equal(calls.length, 1, 'not sent twice');
        await stub.close();

        const late = await network({ partStatus: 409 });
        const other = { ...exportEvent, payload: { export_id: 'exp_01JZ0000000000000000000TAR', subject: A } };
        assert.equal(await accountData.apply(other, { send: late.send }), 'closed');
        await late.stub.close();

        const down = await network({ partStatus: 500 });
        const third = { ...exportEvent, payload: { export_id: 'exp_01JZ0000000000000000000RTY', subject: A } };
        await assert.rejects(accountData.apply(third, { send: down.send }), /refused \(500\)/);
        await down.stub.close();
        await db.close();
    }],

    ['a custom reader cut at the row limit names its file in truncated; exactly the limit, an empty section and an old array callback do not', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT, body TEXT, at TIMESTAMPTZ)`);
        const at = '2026-10-01T00:00:00Z';
        // Equal timestamps: the id breaks the tie, so the cut is stable. B's rows are never read or counted.
        await db.exec(`INSERT INTO notes VALUES ('n1', '${A}', 'one', '${at}'), ('n2', '${A}', 'two', '${at}'), ('n3', '${A}', 'three', '${at}'),
            ('m1', '${B}', 'not yours', '${at}'), ('m2', '${B}', 'not yours', '${at}'), ('k1', '${OLD}', 'only one', '${at}'),
            ('k2', '${OLD}', 'second', '2026-09-01T00:00:00Z')`);
        const read = (q, subject, limit) => q.many('SELECT id, body FROM notes WHERE owner = $1 ORDER BY at DESC, id DESC LIMIT $2', [subject, limit + 1]);
        const seen = [];
        let shape = 'flag';
        const accountData = createAccountData({
            db, service: 'food', log: quiet, rowLimit: 2, tables: [],
            extraExport: async (q, subject, { rowLimit }) => {
                seen.push(rowLimit);
                const rows = await read(q, subject, rowLimit);
                const cut = rows.length > rowLimit;
                const files = rows.length ? [{ name: 'notes.json', content: rows.slice(0, rowLimit), truncated: cut }] : [];
                if (shape === 'object') return { files: files.map(({ name, content }) => ({ name, content })), truncated: cut ? ['notes.json'] : [] };
                if (shape === 'array') return files.map(({ name, content }) => ({ name, content }));
                // A dataset left out at the reader's size budget has no file, and is still named (export-part@1).
                if (shape === 'left-out') return { files, truncated: ['attachments.json'] };
                return files;
            },
        });
        await accountData.ensureSchema();

        let part = await accountData.exportPart(A);
        assert.deepEqual(seen, [2], 'the reader gets the service row limit');
        assert.deepEqual(part.truncated, ['notes.json'], 'one above the limit: named');
        assert.deepEqual(part.files, [{ name: 'notes.json', content: [{ id: 'n3', body: 'three' }, { id: 'n2', body: 'two' }] }], 'flag stripped, stable order');
        assert.ok(!JSON.stringify(part).includes('not yours'));

        part = await accountData.exportPart(OLD);
        assert.deepEqual(part.truncated, [], 'exactly the limit is complete');
        assert.equal(part.files[0].content.length, 2);

        part = await accountData.exportPart('usr_01JZ0000000000000000000NON');
        assert.deepEqual(part, { subject: 'usr_01JZ0000000000000000000NON', files: [], truncated: [] }, 'an empty section adds nothing');

        shape = 'object';
        assert.deepEqual((await accountData.exportPart(A)).truncated, ['notes.json'], 'the { files, truncated } form');
        shape = 'array';
        assert.deepEqual((await accountData.exportPart(A)).truncated, [], 'an old array callback still works and claims nothing');
        shape = 'left-out';
        part = await accountData.exportPart(A);
        assert.deepEqual(part.truncated, ['attachments.json', 'notes.json'], 'a left-out dataset is named, not refused');
        assert.deepEqual(part.files.map((f) => f.name), ['notes.json']);

        shape = 'flag';
        const { stub, calls, send } = await network();
        assert.equal(await accountData.apply(exportEvent, { send }), 'exported');
        assert.deepEqual(calls[0].body.truncated, ['notes.json'], 'Network receives the name for the README');
        assert.deepEqual(Object.keys(calls[0].body.files[0]).sort(), ['content', 'name'], 'the part stays network.account-export-part@1');
        shape = 'left-out';
        const again = { ...exportEvent, payload: { ...exportEvent.payload, export_id: 'exp_01JZ0000000000000000000XFT' } };
        assert.equal(await accountData.apply(again, { send }), 'exported', 'the part is sent, so the export is not retried forever');
        assert.deepEqual(calls[1].body.truncated, ['attachments.json', 'notes.json']);
        await stub.close();
        await db.close();
    }],

    ['a custom reader result of the wrong shape fails before anything is sent and is retried; the corrected retry exports; valid shapes still pass', async () => {
        const db = createDb({ pglite: true });
        const file = { name: 'notes.json', content: [{ id: 'n1' }] };
        let result;
        const accountData = createAccountData({ db, service: 'food', log: quiet, rowLimit: 2, tables: [], extraExport: async () => result });
        await accountData.ensureSchema();
        const invalid = [
            [{}, /without a files array/],
            [{ files: 'notes.json' }, /without a files array/],
            [{ file: [file] }, /unknown key "file"/],
            [{ files: [file], cut: ['notes.json'] }, /unknown key "cut"/],
            [{ files: [file], truncated: 'notes.json' }, /truncated must be a list of file names/],
            [{ files: [file], truncated: [1] }, /truncated must be a list of file names/],
            ['notes.json', /must return nothing/],
            [42, /must return nothing/],
            [true, /must return nothing/],
            [[null], /file 0 is not an object/],
            [[[file]], /file 0 is not an object/],
            [[{ name: 'notes.json', rows: [] }], /unknown key "rows"/],
            [[{ ...file, trunc: true }], /unknown key "trunc"/],
            [[{ ...file, truncated: 'yes' }], /truncated must be true or false/],
            [[{ ...file, truncated: 1 }], /truncated must be true or false/],
            [[{ name: 'notes.json' }], /has no content/],
            [[{ name: '../notes.json', content: [] }], /flat name ending in .json/],
            [[{ content: [] }], /flat name ending in .json/],
            [{ files: [file], truncated: ['../notes.json'] }, /truncated "\.\.\/notes\.json" must be a flat <dataset>\.json name/],
            [{ files: [file], truncated: [`${'a'.repeat(60)}.json`] }, /at most 64 characters/],
        ];
        const { stub, calls, send } = await network();
        for (const [shape, error] of invalid) {
            result = shape;
            await assert.rejects(accountData.exportPart(A), error, JSON.stringify(shape));
            await assert.rejects(accountData.apply(exportEvent, { send }), error, `apply: ${JSON.stringify(shape)}`);
        }
        assert.equal(calls.length, 0, 'nothing was sent for a bad shape');
        assert.equal(await db.maybe('SELECT id FROM account_data_events WHERE id = $1', [EXP]), null, 'nor marked delivered');

        // The consumer answers 503 for the bad shape, so Events redelivers.
        const consumer = accountData.consumer({ secrets: [SECRET], send });
        const body = Buffer.from(JSON.stringify({ event: exportEvent }));
        const deliver = () => new Promise((resolve) => {
            const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { resolve({ status: this.statusCode, body: JSON.parse(b) }); } };
            consumer({ method: 'POST', headers: signDeliveryHeaders(body, SECRET), body }, res);
        });
        result = {};
        assert.equal((await deliver()).status, 503, 'a bad shape is not acknowledged');
        assert.equal(calls.length, 0);

        // The corrected reader on the redelivery: the files arrive and only now is the export marked sent.
        result = { files: [file], truncated: ['notes.json'] };
        const ok = await deliver();
        assert.equal(ok.status, 200);
        assert.equal(ok.body.outcome, 'exported');
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0].body.files, [file]);
        assert.deepEqual(calls[0].body.truncated, ['notes.json']);
        assert.equal(await accountData.apply(exportEvent, { send }), 'unchanged');
        await stub.close();

        const valid = [
            [undefined, [], []],
            [null, [], []],
            [[], [], []],
            [{ files: [] }, [], []],
            [{ files: [], truncated: [] }, [], []],
            [[file], [file], []],
            [[{ ...file, truncated: false }], [file], []],
            [[{ ...file, truncated: true }], [file], ['notes.json']],
            [{ files: [file] }, [file], []],
            [{ files: [file], truncated: ['notes.json'] }, [file], ['notes.json']],
            [{ files: [{ ...file, truncated: true }], truncated: ['notes.json'] }, [file], ['notes.json']],
            [{ files: [file], truncated: ['other-rows.json'] }, [file], ['other-rows.json']],
            [{ files: [], truncated: ['attachments.json'] }, [], ['attachments.json']],
            [[{ name: 'empty.json', content: null }], [{ name: 'empty.json', content: null }], []],
        ];
        for (const [shape, files, truncated] of valid) {
            result = shape;
            const part = await accountData.exportPart(A);
            assert.deepEqual(part.files, files, JSON.stringify(shape));
            assert.deepEqual(part.truncated, truncated, JSON.stringify(shape));
        }
        await db.close();
    }],

    ['a whole-row export is asked for by name: columns: \'all\' or a list, and requireColumns refuses a table that says neither', async () => {
        const db = createDb({ pglite: true });
        // A toy table: two fields the person may read and one internal-only field.
        await db.exec(`CREATE TABLE toys (id TEXT PRIMARY KEY, owner TEXT, label TEXT, internal_note TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
        await db.exec(`INSERT INTO toys (id, owner, label, internal_note) VALUES ('t1', '${A}', 'blue kite', 'staff only'), ('t2', '${B}', 'not yours', 'staff only')`);
        const toy = (extra) => ({ table: 'toys', subject: 'owner', ...extra });
        const make = (entry, opts = {}) => createAccountData({ db, service: 'toy', log: quiet, tables: [entry], ...opts });

        // Off by default: a table that says nothing still exports the whole row, and the map shows it did not say.
        assert.deepEqual(make(toy()).tables[0].columns, null);
        // On: an exported table must list its columns or say 'all'.
        assert.throws(() => make(toy(), { requireColumns: true }), /toys: list the columns a person may read, or say columns: 'all'/);
        // Any other value is refused (main's #401 rule): only the key left out, 'all' or a non-empty list.
        for (const columns of ['everything', '*', null, undefined]) {
            assert.throws(() => make(toy({ columns })), /toys: columns lists at least one column, or says 'all'/, `columns: ${columns}`);
            assert.throws(() => make(toy({ columns }), { requireColumns: true }), /toys: columns lists at least one column, or says 'all'/, `columns: ${columns}`);
        }
        // A table left out of the export (file: null) sends no columns, so it needs none; the SDK's telemetry entry lists its own.
        assert.doesNotThrow(() => make(toy({ file: null }), { requireColumns: true }));

        const listed = make(toy({ columns: ['id', 'label'] }), { requireColumns: true });
        let part = await listed.exportPart(A);
        assert.deepEqual(part.files[0].content, [{ id: 't1', label: 'blue kite' }], 'only the listed fields');

        const whole = make(toy({ columns: 'all' }), { requireColumns: true });
        assert.equal(whole.tables[0].columns, 'all');
        part = await whole.exportPart(A);
        assert.deepEqual(Object.keys(part.files[0].content[0]).sort(), ['created_at', 'id', 'internal_note', 'label', 'owner'], 'the whole row, because it was asked for');
        assert.ok(!JSON.stringify(part).includes('not yours'), 'nobody else\'s rows');
        assert.deepEqual(Object.keys(part).sort(), ['files', 'subject', 'truncated'], 'the part keeps its account-export-part@1 shape');
        await db.close();
    }],

    ['export and erase find the same rows: what the export shows is what the erase removes, anonymizes or keeps', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT, body TEXT, created_at TIMESTAMPTZ DEFAULT now());
            CREATE TABLE replies (id TEXT PRIMARY KEY, author TEXT, body TEXT, created_at TIMESTAMPTZ DEFAULT now());
            CREATE TABLE receipts (id TEXT PRIMARY KEY, subject TEXT, amount INT, created_at TIMESTAMPTZ DEFAULT now())`);
        // notes stores the person two ways (a prefixed and a bare id); a third, unknown form belongs to nobody's owner rule.
        await db.exec(`INSERT INTO notes (id, owner, body) VALUES ('n1', 'user:${A}', 'one'), ('n2', '${A}', 'two'), ('n3', 'member:${A}', 'other form'), ('n4', 'user:${B}', 'not yours');
            INSERT INTO replies (id, author, body) VALUES ('r1', '${A}', 'hi'), ('r2', '${A}', 'again'), ('r3', '${B}', 'not yours');
            INSERT INTO receipts (id, subject, amount) VALUES ('c1', '${A}', 5), ('c2', '${B}', 7)`);
        const accountData = createAccountData({
            db, service: 'toy', log: quiet, requireColumns: true,
            tables: [
                { table: 'notes', subject: 'owner', value: (s) => [`user:${s}`, s], columns: ['id', 'body'] },
                { table: 'replies', subject: 'author', columns: 'all', erase: { anonymize: { body: '[deleted]' } } },
                { table: 'receipts', subject: 'subject', columns: ['id', 'amount'], erase: { keep: 'a ledger' } },
            ],
        });
        await accountData.ensureSchema();

        const shown = Object.fromEntries((await accountData.exportPart(A)).files.map((f) => [f.name, f.content.map((r) => r.id).sort()]));
        assert.deepEqual(shown, { 'notes.json': ['n1', 'n2'], 'replies.json': ['r1', 'r2'], 'receipts.json': ['c1'] });

        // The same request twice is sent once.
        const { stub, calls, send } = await network();
        const ev = { ...exportEvent, payload: { export_id: EXP, subject: A } };
        assert.equal(await accountData.apply(ev, { send }), 'exported');
        assert.equal(await accountData.apply(ev, { send }), 'unchanged');
        assert.equal(calls.length, 1);
        await stub.close();

        const counts = await accountData.erase([A]);
        assert.deepEqual(counts, { erased: { notes: shown['notes.json'].length }, retained: { tombstones: shown['replies.json'].length, receipts: shown['receipts.json'].length } });
        assert.deepEqual((await db.many('SELECT id FROM notes ORDER BY id')).map((r) => r.id), ['n3', 'n4'], 'exactly the exported notes are gone');
        assert.deepEqual(await db.many(`SELECT id, author, body FROM replies WHERE id IN ('r1', 'r2') ORDER BY id`),
            [{ id: 'r1', author: null, body: '[deleted]' }, { id: 'r2', author: null, body: '[deleted]' }]);
        assert.equal(await db.value(`SELECT author FROM replies WHERE id = 'r3'`), B, 'other people\'s rows are untouched');
        // After the erase the export shows only what was kept.
        assert.deepEqual((await accountData.exportPart(A)).files.map((f) => f.name), ['receipts.json']);
        await db.close();
    }],

    ['a declared column list stays a ceiling across schema changes: never widened to the whole row, an empty list refused', async () => {
        const db = createDb({ pglite: true });
        // The installed toy table (an older schema) has none of the approved fields yet, only an internal-only one.
        await db.exec(`CREATE TABLE toys (id TEXT PRIMARY KEY, owner TEXT, internal_note TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
        await db.exec(`INSERT INTO toys (id, owner, internal_note) VALUES ('t1', '${A}', 'staff only')`);
        const warned = [];
        const make = (entry, opts = {}) => createAccountData({ db, service: 'toy', log: { log() {}, warn: (m) => warned.push(m) }, tables: [{ table: 'toys', subject: 'owner', ...entry }], ...opts });
        // An empty list would select every column; it is refused, with or without requireColumns.
        assert.throws(() => make({ columns: [] }), /toys: columns lists at least one column, or says 'all'/);
        assert.throws(() => make({ columns: [] }, { requireColumns: true }), /toys: columns lists at least one column/);

        const listed = make({ columns: ['label', 'colour'] }, { requireColumns: true });
        let { part, tables } = await listed.exportReport(A);
        assert.deepEqual(part.files, [], 'no approved field installed: the file is left out, not the whole row');
        assert.ok(!JSON.stringify(part).includes('staff only'));
        assert.equal(tables['toys.json'], 'incompatible');
        assert.deepEqual(part.truncated, ['toys.json'], 'the left-out file holding the person\'s rows is named');
        assert.match(warned.join('\n'), /toys\.json left out of the export: the installed toys lacks every listed column/);
        // A migration while the service runs adds one approved field: the next export has it, and still nothing more.
        await db.exec(`ALTER TABLE toys ADD COLUMN label TEXT; UPDATE toys SET label = 'blue kite'`);
        part = await listed.exportPart(A);
        assert.deepEqual(part.files, [{ name: 'toys.json', content: [{ label: 'blue kite' }] }]);
        // The listed field is dropped again (a rollback): left out again, never widened.
        await db.exec('ALTER TABLE toys DROP COLUMN label');
        assert.deepEqual((await listed.exportPart(A)).files, []);
        await db.close();
    }],

    ['the policy a table map declares cannot be changed after it is made: not through accountData.tables, not through the caller\'s map', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE toys (id TEXT PRIMARY KEY, owner TEXT, label TEXT, internal_note TEXT, created_at TIMESTAMPTZ DEFAULT now());
            CREATE TABLE receipts (id TEXT PRIMARY KEY, subject TEXT, amount INT, created_at TIMESTAMPTZ DEFAULT now())`);
        await db.exec(`INSERT INTO toys (id, owner, label, internal_note) VALUES ('t1', '${A}', 'blue kite', 'staff only');
            INSERT INTO receipts (id, subject, amount) VALUES ('c1', '${A}', 5)`);
        const map = [
            { table: 'toys', subject: 'owner', columns: ['id', 'label'] },
            { table: 'receipts', subject: 'subject', columns: ['id', 'amount'], erase: { keep: 'a ledger' } },
        ];
        const accountData = createAccountData({ db, service: 'toy', log: quiet, requireColumns: true, tables: map });
        const [toys, receipts] = accountData.tables;
        assert.ok(Object.isFrozen(accountData.tables) && Object.isFrozen(toys) && Object.isFrozen(toys.columns) && Object.isFrozen(receipts.erase));
        // Through the published map: widening the ceiling or turning the ledger into a delete is refused.
        assert.throws(() => toys.columns.push('internal_note'), TypeError);
        assert.throws(() => { toys.columns = 'all'; }, TypeError);
        assert.throws(() => { receipts.erase.anonymize = {}; }, TypeError);
        assert.throws(() => { accountData.tables[1] = { ...receipts, erase: 'delete' }; }, TypeError);
        // Through the caller's own map, changed after the fact: ignored.
        map[0].columns.push('internal_note');
        delete map[1].erase.keep;
        map[1].erase.anonymize = { amount: 0 };
        assert.deepEqual(accountData.tables.map((t) => [t.columns, t.erase]), [[['id', 'label'], 'delete'], [['id', 'amount'], { keep: 'a ledger' }]]);

        const part = await accountData.exportPart(A);
        assert.deepEqual(part.files.find((f) => f.name === 'toys.json').content, [{ id: 't1', label: 'blue kite' }]);
        assert.ok(!JSON.stringify(part).includes('staff only'));
        const counts = await accountData.erase([A]);
        assert.deepEqual(counts, { erased: { toys: 1 }, retained: { receipts: 1 } });
        assert.deepEqual(await db.maybe(`SELECT subject, amount FROM receipts WHERE id = 'c1'`), { subject: A, amount: 5 }, 'the ledger is kept as declared');
        await db.close();
    }],

    ['the owner scope is checked against the current schema for every export and erase, and requireColumns never confirms an unscoped table', async () => {
        const db = createDb({ pglite: true });
        // An older schema: the table is there, its owner column is not yet.
        await db.exec(`CREATE TABLE toys (id TEXT PRIMARY KEY, label TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
        const warned = [];
        const accountData = createAccountData({ db, service: 'toy', log: { log() {}, warn: (m) => warned.push(m) }, tables: [{ table: 'toys', subject: 'owner', columns: ['id', 'label'] }] });
        const early = await accountData.exportReport(A);
        assert.deepEqual(early.part.files, []);
        assert.equal(early.tables['toys.json'], 'incompatible');
        assert.deepEqual(early.part.truncated, ['toys.json'], 'an unscoped table cannot say it holds nothing of the person');
        assert.match(warned.join('\n'), /toys\.json left out of the export: the installed toys lacks the subject column/);
        // A custom reader may name a dataset with no file beside the unscoped table (export-part@1); each name once.
        const named = createAccountData({ db, service: 'toy', log: quiet, tables: [{ table: 'toys', subject: 'owner', columns: ['id', 'label'] }],
            extraExport: async () => ({ files: [], truncated: ['toys.json', 'attachments.json'] }) });
        const both = await named.exportReport(A);
        assert.deepEqual(both.part.truncated, ['toys.json', 'attachments.json']);
        assert.deepEqual(both.part.files, []);
        assert.equal(both.tables['toys.json'], 'incompatible');
        assert.equal(validate('network.account-export-part@1', both.part).valid, true);
        // The erase cannot find the person there either: an empty table has nothing to miss, so it is skipped with a warning.
        assert.deepEqual(await accountData.erase([A]), { erased: {}, retained: {} });
        assert.match(warned.join('\n'), /toys skipped: the installed toys has no subject column owner/);
        // The migration adds the owner column while the service runs: the next export and erase find the person's rows.
        await db.exec(`ALTER TABLE toys ADD COLUMN owner TEXT;
            INSERT INTO toys (id, owner, label) VALUES ('t1', '${A}', 'blue kite'), ('t2', '${B}', 'not yours')`);
        assert.deepEqual((await accountData.exportPart(A)).files, [{ name: 'toys.json', content: [{ id: 't1', label: 'blue kite' }] }]);
        assert.deepEqual(await accountData.erase([A]), { erased: { toys: 1 }, retained: {} });
        assert.deepEqual((await db.many('SELECT id FROM toys')).map((r) => r.id), ['t2']);

        // With requireColumns, a table whose owner column a migration renamed cannot be scoped: export and erase throw,
        // so the deletion is retried and never confirmed with the person's rows still there.
        await db.exec(`INSERT INTO toys (id, owner, label) VALUES ('t3', '${A}', 'red kite')`);
        const strict = createAccountData({ db, service: 'toy', log: quiet, requireColumns: true, tables: [{ table: 'toys', subject: 'owner', columns: ['id', 'label'] }] });
        await strict.ensureSchema();
        assert.equal((await strict.exportPart(A)).files.length, 1);
        await db.exec('ALTER TABLE toys RENAME COLUMN owner TO holder');
        await assert.rejects(strict.exportPart(A), /the installed toys has no subject column owner/);
        const { stub, calls, send } = await network();
        await assert.rejects(strict.apply({ ...deleteEvent, payload: { deletion_id: DEL, subject: A } }, { send }), /no subject column owner/);
        assert.equal(calls.length, 0, 'nothing confirmed');
        assert.equal(await db.value(`SELECT COUNT(*)::int FROM account_data_events WHERE id = '${DEL}'`), 0, 'not recorded as done');
        assert.equal(await db.value(`SELECT COUNT(*)::int FROM toys WHERE holder = '${A}'`), 1);
        await stub.close();
        await db.close();
    }],

    ['a deletion erases the account and its merged aliases once, keeps what it must, confirms with counts, and retries only the confirmation', async () => {
        const { db, accountData } = await setup();
        let fail = true;
        const { stub, calls, send } = await network({ confirmStatus: () => (fail ? 503 : 201) });
        await assert.rejects(accountData.apply(deleteEvent, { send }), /confirmation refused \(503\)/);
        assert.equal(await db.value(`SELECT COUNT(*)::int FROM plans WHERE owner IN ('user:${A}', 'user:${OLD}')`), 0, 'both forms erased');
        assert.equal(await db.value(`SELECT COUNT(*)::int FROM plans WHERE owner = 'user:${B}'`), 1, 'someone else\'s plan stays');
        const post = await db.maybe("SELECT author, body FROM posts WHERE id = 's1'");
        assert.deepEqual(post, { author: null, body: '[deleted]' }, 'anonymized, not deleted');
        assert.equal(await db.value("SELECT COUNT(*)::int FROM ledger"), 1, 'the ledger is kept');

        // Someone writes a new plan under the same id form before the redelivery: the redelivery must not erase again.
        await db.exec(`INSERT INTO plans (id, owner, title) VALUES ('p9', 'user:${A}', 'written later')`);
        fail = false;
        assert.equal(await accountData.apply(deleteEvent, { send }), 'confirmed');
        assert.equal(await db.value("SELECT COUNT(*)::int FROM plans WHERE id = 'p9'"), 1, 'not erased twice');
        const confirmation = calls[calls.length - 1];
        assert.equal(confirmation.url, `/internal/account-deletions/${DEL}/confirmations`);
        assert.deepEqual(confirmation.body.erased, { plans: 3 });
        assert.deepEqual(confirmation.body.retained, { tombstones: 1, ledger: 1 });
        assert.ok(!Number.isNaN(Date.parse(confirmation.body.completed_at)));
        assert.equal(await accountData.apply(deleteEvent, { send }), 'unchanged');
        await stub.close();
        await db.close();
    }],

    ['events that are not Network\'s account events, or carry a bad payload, are ignored', async () => {
        const { db, accountData } = await setup();
        const send = async () => { throw new Error('must not send'); };
        assert.equal(await accountData.apply({ event_type: 'live.stream.started', source: 'live' }, { send }), 'ignored:type');
        assert.equal(await accountData.apply({ ...exportEvent, source: 'chat' }, { send }), 'ignored:source');
        assert.equal(await accountData.apply({ ...exportEvent, payload: { export_id: 'nope', subject: A } }, { send }), 'ignored:payload');
        assert.equal(await accountData.apply({ ...deleteEvent, payload: { deletion_id: DEL, subject: 'user:1' } }, { send }), 'ignored:payload');
        await db.close();
    }],

    ['telemetry is covered once: the six readable fields as telemetry.json, anonymized on deletion', async () => {
        const db = createDb({ pglite: true });
        await db.exec(telemetrySchema());
        await db.exec(`INSERT INTO telemetry_samples (at, service, operation, subject, resource, status, latency_ms) VALUES
            ('2026-10-01T00:00:00Z', 'codes', 'run.start', '${A}', 'run_1', 'ok', 12),
            ('2026-10-02T00:00:00Z', 'codes', 'run.finish', '${A}', 'run_1', 'ok', 34),
            ('2026-10-02T00:00:00Z', 'codes', 'run.finish', '${B}', 'run_2', 'error', 56)`);
        const accountData = createAccountData({ db, service: 'codes', log: quiet, tables: [] });
        assert.throws(() => createAccountData({ db, service: 'codes', tables: [{ table: 'plans', subject: 'owner', file: 'telemetry.json' }] }), /already exports to telemetry\.json/);
        const part = await accountData.exportPart(A);
        assert.deepEqual(part.files.map((f) => f.name), ['telemetry.json']);
        const rows = part.files[0].content;
        assert.equal(rows.length, 2, 'only this person\'s samples');
        assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'latency_ms', 'operation', 'resource', 'service', 'status']);
        assert.equal(rows[0].operation, 'run.finish', 'newest first');
        assert.ok(!JSON.stringify(part.files).includes(A), 'the subject is not in the file');
        assert.deepEqual(await accountData.erase([A]), { erased: {}, retained: { tombstones: 2 } });
        assert.equal(await db.value('SELECT COUNT(*)::int FROM telemetry_samples'), 3, 'the samples are kept');
        assert.equal(await db.value('SELECT COUNT(*)::int FROM telemetry_samples WHERE subject IS NULL'), 2);
        assert.equal(await db.value(`SELECT COUNT(*)::int FROM telemetry_samples WHERE subject = '${B}'`), 1);
        await db.close();
    }],

    ['a service that lists telemetry_samples itself keeps its own entry', async () => {
        const db = createDb({ pglite: true });
        await db.exec(telemetrySchema());
        await db.exec(`INSERT INTO telemetry_samples (at, service, operation, subject) VALUES
            ('2026-10-01T00:00:00Z', 'codes', 'run.start', '${A}'), ('2026-10-02T00:00:00Z', 'codes', 'run.finish', '${A}')`);
        const accountData = createAccountData({
            db, service: 'codes', log: quiet,
            tables: [{ table: 'telemetry_samples', subject: 'subject', file: 'mine.json', erase: 'delete' }],
        });
        const part = await accountData.exportPart(A);
        assert.deepEqual(part.files.map((f) => f.name), ['mine.json']);
        assert.ok('service' in part.files[0].content[0], 'its own columns');
        assert.deepEqual(await accountData.erase([A]), { erased: { telemetry_samples: 2 }, retained: {} });
        assert.equal(await db.value('SELECT COUNT(*)::int FROM telemetry_samples'), 0);
        await db.close();
    }],

    ['uncovered() names every table with a person column that nothing covers; telemetry is covered by itself', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE plans (id TEXT PRIMARY KEY, owner TEXT);
            CREATE TABLE notes (id TEXT, created_by TEXT);
            CREATE TABLE orders (id TEXT, user_id TEXT);
            CREATE TABLE members (id TEXT, person TEXT);
            CREATE TABLE mixed (id TEXT, owner TEXT, subject TEXT);
            CREATE TABLE scan_tasks (id TEXT, subject TEXT REFERENCES plans(id) ON DELETE CASCADE);
            CREATE TABLE account_data_events (id TEXT, subject TEXT);
            CREATE TABLE posts (id TEXT, author TEXT);
            CREATE TABLE plain (id TEXT)`);
        await db.exec(telemetrySchema());
        const scan = { table: 'scan_tasks', key: 'subject', parent: 'plans' };
        assert.deepEqual(await uncovered(db, {
            tables: [{ table: 'plans', subject: 'owner' }],
            taskKeyed: [scan],
            exempt: { account_data_events: 'the ledger of requests itself' },
        }), ['members', 'mixed', 'notes', 'orders', 'posts'], 'telemetry_samples covered, author is a person column, one entry per table');
        assert.deepEqual(await uncovered(db, {
            tables: [{ table: 'plans', subject: 'owner' }, { table: 'notes', handles: ['created_by'] }, { table: 'orders', subject: 'user_id' },
                { table: 'members', subject: 'person' }, { table: 'mixed', handles: ['owner', 'subject'] }, { table: 'posts', subject: 'author' }],
            taskKeyed: [scan],
            exempt: { account_data_events: 'the ledger of requests itself' },
        }), [], 'every person table covered');
        const plans = [{ table: 'plans', subject: 'owner' }];
        await assert.rejects(uncovered(db, { tables: plans, exempt: { notes: '' } }), /needs a reason/);
        await assert.rejects(uncovered(db, { tables: plans, exempt: { 'notes.created_by': ' ' } }), /needs a reason/);
        await assert.rejects(uncovered(db, { tables: plans, exempt: { 'a.b.c': 'why' } }), /'table' or 'table.column'/);
        await assert.rejects(uncovered(db, { tables: 'plans' }), /must be an array/);
        await db.close();
    }],

    ['uncovered(): a table the service\'s own code handles names its owner columns, and a bare name covers nothing', async () => {
        const db = createDb({ pglite: true });
        // Toy tables only: a two-role table, a role outside the common names, one with no person column at all, and a
        // task child of a handled table.
        await db.exec(`CREATE TABLE swaps (id TEXT PRIMARY KEY, owner TEXT, created_by TEXT, note TEXT);
            CREATE TABLE trades (id TEXT, buyer_id TEXT, amount INT);
            CREATE TABLE notes (id TEXT, owner TEXT, body TEXT);
            CREATE TABLE plain (id TEXT, body TEXT);
            CREATE TABLE swap_legs (id TEXT, subject TEXT REFERENCES swaps(id) ON DELETE CASCADE)`);
        const leg = { table: 'swap_legs', key: 'subject', parent: 'swaps' };
        const check = (tables, more = {}) => uncovered(db, { tables, taskKeyed: [leg], ...more });
        const notes = { table: 'notes', subject: 'owner' };
        // A bare name proved nothing about which columns anyone handles: refused, with the fix in the message.
        await assert.rejects(check(['swaps']), /tables entry "swaps" is a bare name; say which owner columns .* handles: \['owner'\]/);
        await assert.rejects(check([{ table: 'swaps' }]), /bare name/);
        await assert.rejects(check([{ table: 'swaps', handles: [] }]), /handles must list the owner columns/);
        await assert.rejects(check([{ table: 'swaps', handles: 'owner' }]), /handles must list the owner columns/);
        await assert.rejects(check([{ table: 'swaps', handles: ['Owner'] }]), /not a plain identifier/);
        await assert.rejects(check([{ table: 'swaps', subject: 'owner', handles: ['owner'] }]), /both subject and handles/);
        // Both person roles named: covered, and the handled table owns its cascading task child. One role left unsaid:
        // the table is reported, not covered by its name; the other role may be set aside by column with a reason.
        assert.deepEqual(await check([{ table: 'swaps', handles: ['owner', 'created_by'] }, notes]), []);
        assert.deepEqual(await check([{ table: 'swaps', handles: ['owner'] }, notes]), ['swaps']);
        assert.deepEqual(await check([{ table: 'swaps', handles: ['owner'] }, notes], { exempt: { 'swaps.created_by': 'the clerk on duty, kept for the audit' } }), []);
        // Two entries for one table add up, and a table map entry's subject covers its column too.
        assert.deepEqual(await check([{ table: 'swaps', handles: ['owner'] }, { table: 'swaps', handles: ['created_by'] }, notes]), []);
        assert.deepEqual(await check([{ table: 'swaps', subject: 'owner' }, { table: 'swaps', handles: ['created_by'] }, notes]), []);
        // A column the table does not have (misspelt, or dropped by a migration) is reported, even on a table with no
        // common person column, and its task child no longer has an owned parent; a role outside the common names is
        // fine once the table has it.
        assert.deepEqual(await check([{ table: 'swaps', handles: ['owner', 'created_by', 'creator'] }, notes]), ['swap_legs', 'swaps']);
        assert.deepEqual(await check([{ table: 'trades', handles: ['seller_id'] }, { table: 'swaps', handles: ['owner', 'created_by'] }, notes]), ['trades']);
        assert.deepEqual(await check([{ table: 'trades', handles: ['buyer_id'] }, { table: 'swaps', handles: ['owner', 'created_by'] }, notes]), []);
        // A table not made yet is benign; one with no person column is never reported.
        assert.deepEqual(await check([{ table: 'not_shipped', handles: ['owner'] }, { table: 'swaps', handles: ['owner', 'created_by'] }, notes]), []);
        // A person column added later turns a handled table red until the code handles it and says so; a table map
        // table is red too until an entry or a handled column covers it.
        await db.exec('ALTER TABLE notes ADD COLUMN updated_by TEXT; ALTER TABLE swaps ADD COLUMN user_id TEXT');
        assert.deepEqual(await check([{ table: 'swaps', handles: ['owner', 'created_by'] }, notes]), ['notes', 'swaps']);
        assert.deepEqual(await check([{ table: 'swaps', handles: ['owner', 'created_by', 'user_id'] }, notes, { table: 'notes', handles: ['updated_by'] }]), []);
        await db.close();
    }],

    ['uncovered() checks how a table is owned: owner column, two roles, subject_id, a proven task child, no person', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE plans (id TEXT PRIMARY KEY, owner TEXT, title TEXT);
            CREATE TABLE links (id TEXT, created_by TEXT, updated_by TEXT, note TEXT);
            CREATE TABLE consents (id TEXT, subject_id TEXT, scope TEXT);
            CREATE TABLE scan_tasks (id TEXT PRIMARY KEY, owner TEXT);
            CREATE TABLE scan_results (id TEXT PRIMARY KEY, subject TEXT REFERENCES scan_tasks(id) ON DELETE CASCADE, score INT);
            CREATE TABLE scan_notes (id TEXT, subject TEXT REFERENCES scan_results(id) ON DELETE CASCADE);
            CREATE TABLE orphans (id TEXT, subject TEXT);
            CREATE TABLE jobs (id TEXT PRIMARY KEY, kind TEXT);
            CREATE TABLE job_runs (id TEXT, subject TEXT REFERENCES jobs(id) ON DELETE CASCADE);
            CREATE TABLE settings (id TEXT, title TEXT, colour TEXT)`);
        const owned = [
            { table: 'plans', subject: 'owner' },
            { table: 'links', subject: 'created_by' },
            { table: 'links', subject: 'updated_by' },
            { table: 'consents', subject: 'subject_id' },
            { table: 'scan_tasks', subject: 'owner' },
            { table: 'not_made_yet', subject: 'owner' },
        ];
        const children = [
            { table: 'scan_results', key: 'subject', parent: 'scan_tasks' },
            { table: 'scan_notes', key: 'subject', parent: 'scan_results' },
            { table: 'not_made_yet_either', key: 'task_id', parent: 'scan_tasks' },
        ];
        const reason = { jobs: 'a queue of service jobs; no person in it' };
        // orphans and job_runs are the negative task children below; here their subject column is set aside by column.
        const asideBy = { 'orphans.subject': 'not claimed in this case', 'job_runs.subject': 'not claimed in this case' };
        assert.deepEqual(await uncovered(db, { tables: owned, taskKeyed: children, exempt: { ...reason, ...asideBy } }), [],
            'a direct owner, both roles, subject_id, a task child and its child, a table with no person, tables not made yet');

        // A table registered under an owner column it does not have is not covered (its export would find nothing).
        assert.deepEqual(await uncovered(db, { tables: [...owned.slice(1), { table: 'plans', subject: 'owner_id' }], taskKeyed: children, exempt: { ...reason, ...asideBy } }),
            ['plans']);
        // Two person roles: one entry covers one; the other is a person's too unless it is exempted by column.
        const oneRole = owned.filter((o) => !(o.table === 'links' && o.subject === 'updated_by'));
        assert.deepEqual(await uncovered(db, { tables: oneRole, taskKeyed: children, exempt: { ...reason, ...asideBy } }), ['links']);
        assert.deepEqual(await uncovered(db, { tables: oneRole, taskKeyed: children, exempt: { ...reason, ...asideBy, 'links.updated_by': 'the editor on duty, kept for the audit' } }), []);
        // subject_id names a person: a table holding it and nothing else is found.
        assert.deepEqual(await uncovered(db, { tables: owned.filter((o) => o.table !== 'consents'), taskKeyed: children, exempt: { ...reason, ...asideBy } }), ['consents']);

        // A task child counts only when the schema's foreign key leads to an owned table; setting its column aside by
        // column does not make a false link claim pass.
        assert.deepEqual(await uncovered(db, { tables: owned, taskKeyed: [...children, { table: 'orphans', key: 'subject', parent: 'scan_tasks' }], exempt: { ...reason, ...asideBy } }),
            ['orphans'], 'declared without a foreign key');
        assert.deepEqual(await uncovered(db, { tables: owned, taskKeyed: [...children, { table: 'job_runs', key: 'subject', parent: 'jobs' }], exempt: { ...reason, ...asideBy } }),
            ['job_runs'], 'a real foreign key, but to a table nobody owns');
        assert.deepEqual(await uncovered(db, { tables: owned, taskKeyed: [{ table: 'scan_notes', key: 'subject', parent: 'scan_results' }], exempt: { ...reason, ...asideBy } }),
            ['scan_notes', 'scan_results'], 'the chain breaks when its middle link is missing');
        assert.deepEqual(await uncovered(db, { tables: owned, taskKeyed: [...children.slice(1), { table: 'scan_results', key: 'subject', parent: 'plans' }], exempt: { ...reason, ...asideBy } }),
            ['scan_notes', 'scan_results'], 'a link declared to the wrong parent');
        await assert.rejects(uncovered(db, { tables: owned, taskKeyed: ['scan_results'], exempt: { ...reason, ...asideBy } }), /needs \{ table, key, parent \}/,
            'a bare task-keyed name proves nothing');

        // The non-person control: a table with no person column is never reported, even with nothing declared.
        assert.ok(!(await uncovered(db)).includes('settings'));
        assert.ok(!(await uncovered(db)).includes('jobs'));
        await db.close();
    }],

    ['two-role descriptors and migration: an entry per person role is accepted, exported and erased per role; a bare taskKeyed name says where it moves', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE trades (id TEXT PRIMARY KEY, buyer_id TEXT, seller_id TEXT, price INT, created_at TIMESTAMPTZ DEFAULT now());
            CREATE TABLE links (id TEXT PRIMARY KEY, created_by TEXT, updated_by TEXT, created_at TIMESTAMPTZ DEFAULT now());
            CREATE TABLE plans (id TEXT PRIMARY KEY, owner TEXT);
            CREATE TABLE handled_here (id TEXT, user_id TEXT, owner TEXT)`);
        await db.exec(`INSERT INTO trades (id, buyer_id, seller_id, price) VALUES ('t1', '${A}', '${B}', 5), ('t2', '${B}', '${A}', 7), ('t3', '${B}', '${B}', 9);
            INSERT INTO links (id, created_by, updated_by) VALUES ('k1', '${A}', '${B}'), ('k2', '${B}', '${A}')`);
        // The normal descriptor uncovered() asks for: one entry per role, no file named. Up to this version the
        // constructor refused it (both took trades.json).
        const accountData = createAccountData({
            db, service: 'trade', log: quiet,
            tables: [
                { table: 'trades', subject: 'buyer_id' },
                { table: 'trades', subject: 'seller_id' },
                { table: 'links', subject: 'created_by' },
                { table: 'links', subject: 'updated_by', erase: { anonymize: {} } },
                { table: 'plans', subject: 'owner' },
            ],
        });
        assert.deepEqual(accountData.tables.map((t) => t.file), ['trades.buyer_id.json', 'trades.seller_id.json', 'links.created_by.json', 'links.updated_by.json', 'plans.json'],
            'unique, compatible names: a table listed once keeps <table>.json');
        assert.deepEqual(await uncovered(db, { tables: accountData.tables, exempt: { handled_here: 'not this case' } }), [], 'both roles of both tables covered');
        assert.deepEqual(await uncovered(db, { tables: accountData.tables.filter((t) => t.subject !== 'updated_by'), exempt: { handled_here: 'not this case' } }), ['links'],
            'dropping one role reports the table');

        const part = await accountData.exportPart(A);
        const byName = Object.fromEntries(part.files.map((f) => [f.name, f.content.map((r) => r.id).sort()]));
        assert.deepEqual(byName, { 'trades.buyer_id.json': ['t1'], 'trades.seller_id.json': ['t2'], 'links.created_by.json': ['k1'], 'links.updated_by.json': ['k2'] });
        assert.deepEqual(part.truncated, []);

        const counts = await accountData.erase([A]);
        assert.deepEqual(counts, { erased: { trades: 2, links: 1 }, retained: { tombstones: 1 } });
        assert.deepEqual((await db.many('SELECT id FROM trades ORDER BY id')).map((r) => r.id), ['t3'], 'rows in either role go; others stay');
        assert.deepEqual(await db.many('SELECT id, created_by, updated_by FROM links ORDER BY id'), [{ id: 'k2', created_by: B, updated_by: null }]);

        // Explicit names still win, and a real clash names both entries.
        assert.deepEqual(createAccountData({ db, service: 'trade', log: quiet, tables: [
            { table: 'trades', subject: 'buyer_id', file: 'bought.json' }, { table: 'trades', subject: 'seller_id', file: 'sold.json' },
        ] }).tables.map((t) => t.file), ['bought.json', 'sold.json']);
        assert.throws(() => createAccountData({ db, service: 'trade', log: quiet, tables: [
            { table: 'trades', subject: 'buyer_id', file: 'trades.json' }, { table: 'trades', subject: 'seller_id', file: 'trades.json' },
        ] }), /two tables export to trades\.json \(trades\.buyer_id and trades\.seller_id\); give each its own file/);
        assert.throws(() => createAccountData({ db, service: 'trade', log: quiet, tables: [
            { table: 'plans', subject: 'owner' }, { table: 'notes', subject: 'owner', file: 'plans.json' },
        ] }), /two tables export to plans\.json \(plans\.owner and notes\.owner\)/);

        // The caller migration: the old shape (bare names in taskKeyed for tables the service's own code handles) is
        // refused with where each name moves; the migrated shape passes.
        await assert.rejects(uncovered(db, { tables: accountData.tables, taskKeyed: ['handled_here'] }),
            /taskKeyed "handled_here" needs \{ table, key, parent \}.*moves to tables: \[\{ table: 'handled_here', handles: \['owner'\] \}\].*exempt with the reason/);
        assert.deepEqual(await uncovered(db, { tables: [...accountData.tables, { table: 'handled_here', handles: ['user_id', 'owner'] }] }), [], 'the migrated caller');
        // Moved as a bare name, it is refused too: a bare name says nothing about which columns the code handles.
        await assert.rejects(uncovered(db, { tables: [...accountData.tables, 'handled_here'] }), /tables entry "handled_here" is a bare name/);
        await db.close();
    }],

    ['two-role descriptors backward-compatible names: an entry with its own file or file: null keeps the other on <table>.json, in both orders', async () => {
        const db = createDb({ pglite: true });
        const names = (tables) => createAccountData({ db, service: 'trade', log: quiet, tables }).tables.map((t) => `${t.subject}:${t.file}`);
        const both = (tables, expected, why) => {
            assert.deepEqual(names(tables), expected, `${why} (as written)`);
            assert.deepEqual(names(tables.slice().reverse()), expected.slice().reverse(), `${why} (reversed)`);
        };
        const buyer = { table: 'trades', subject: 'buyer_id' };
        // Accepted before, with the default entry exporting to trades.json: it still does, whatever the order.
        both([buyer, { table: 'trades', subject: 'seller_id', file: null }], ['buyer_id:trades.json', 'seller_id:null'],
            'one default and one left out of the export');
        both([buyer, { table: 'trades', subject: 'seller_id', file: 'sold.json' }], ['buyer_id:trades.json', 'seller_id:sold.json'],
            'one default and one named file');
        both([{ ...buyer, file: '' }, { table: 'trades', subject: 'seller_id', file: null }], ['buyer_id:trades.json', 'seller_id:null'],
            'an empty file is the default, as before');
        both([buyer, { table: 'trades', subject: 'seller_id', file: null }, { table: 'trades', subject: 'broker_id', file: 'brokered.json' }],
            ['buyer_id:trades.json', 'seller_id:null', 'broker_id:brokered.json'], 'one default among three entries');
        // Two or more defaults (refused before) take a file per role; the named and left-out entries keep theirs.
        both([buyer, { table: 'trades', subject: 'seller_id' }, { table: 'trades', subject: 'broker_id', file: null }],
            ['buyer_id:trades.buyer_id.json', 'seller_id:trades.seller_id.json', 'broker_id:null'], 'two defaults and one left out');
        both([buyer, { table: 'trades', subject: 'seller_id' }, { table: 'trades', subject: 'broker_id', file: 'brokered.json' }],
            ['buyer_id:trades.buyer_id.json', 'seller_id:trades.seller_id.json', 'broker_id:brokered.json'], 'two defaults and one named');
        // Refused before, refused now, in both orders: a named file that is the default of another entry.
        for (const tables of [[buyer, { table: 'trades', subject: 'seller_id', file: 'trades.json' }], [{ table: 'trades', subject: 'seller_id', file: 'trades.json' }, buyer]]) {
            assert.throws(() => names(tables), /two tables export to trades\.json/);
        }
        await db.close();
    }],

    ['two-role descriptors: a per-role default name too long for the truncated list is refused when the map is made', async () => {
        const db = createDb({ pglite: true });
        const T = 'marketplace_counterparty_trade';
        const buyer = 'buyer_counterparty_account_x';
        const seller = 'seller_counterparty_account_x'; // T.seller.json is 65 characters, T.buyer.json 64
        await db.exec(`CREATE TABLE ${T} (id TEXT PRIMARY KEY, ${buyer} TEXT, ${seller} TEXT, created_at TIMESTAMPTZ DEFAULT now());
            INSERT INTO ${T} (id, ${buyer}, ${seller}) VALUES ('t1', '${B}', '${A}'), ('t2', '${B}', '${A}')`);
        const make = (tables) => createAccountData({ db, service: 'trade', log: quiet, rowLimit: 1, tables });
        // Left as it was, the seller's rows are cut at rowLimit, its 65-character name joins truncated and the Network
        // refuses every part of this export: the person never gets this service's data.
        assert.throws(() => make([{ table: T, subject: buyer }, { table: T, subject: seller }]),
            /the default file "marketplace_counterparty_trade\.seller_counterparty_account_x\.json" is longer than 64 characters.*give the entry a file/);
        // A name of its own clears it, and the part, cut and all, is a valid network.account-export-part@1.
        const named = make([{ table: T, subject: buyer }, { table: T, subject: seller, file: 'trades_sold.json' }]);
        assert.deepEqual(named.tables.map((t) => t.file), [`${T}.json`, 'trades_sold.json']);
        const part = await named.exportPart(A);
        assert.deepEqual(part.truncated, ['trades_sold.json']);
        assert.equal(validate('network.account-export-part@1', part).valid, true);
        // A 64-character per-role default still fits.
        const fits = make([{ table: T, subject: buyer }, { table: T, subject: 'seller_counterparty_account' }]);
        assert.equal(fits.tables[0].file.length, 64);
        await db.close();
    }],

    ['uncovered() proves a task child goes with its parent: only an ON DELETE CASCADE link holds, and the erase removes the children', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE scan_tasks (id TEXT PRIMARY KEY, owner TEXT, created_at TIMESTAMPTZ DEFAULT now());
            CREATE TABLE scan_results (id TEXT PRIMARY KEY, subject TEXT REFERENCES scan_tasks(id) ON DELETE CASCADE, score INT);
            CREATE TABLE scan_notes (id TEXT, subject TEXT REFERENCES scan_results(id) ON DELETE CASCADE);
            CREATE TABLE kept_results (id TEXT, subject TEXT REFERENCES scan_tasks(id));
            CREATE TABLE restricted_results (id TEXT, subject TEXT REFERENCES scan_tasks(id) ON DELETE RESTRICT);
            CREATE TABLE detached_results (id TEXT, subject TEXT REFERENCES scan_tasks(id) ON DELETE SET NULL)`);
        const tables = [{ table: 'scan_tasks', subject: 'owner' }];
        const cascade = [
            { table: 'scan_results', key: 'subject', parent: 'scan_tasks' },
            { table: 'scan_notes', key: 'subject', parent: 'scan_results' },
        ];
        const others = { kept_results: 'not claimed here', restricted_results: 'not claimed here', detached_results: 'not claimed here' };
        assert.deepEqual(await uncovered(db, { tables, taskKeyed: cascade, exempt: others }), [], 'a cascading child and its cascading child');
        const without = (name) => Object.fromEntries(Object.entries(others).filter(([k]) => k !== name));
        for (const [table, why] of [['kept_results', 'NO ACTION: the erase fails on its rows'], ['restricted_results', 'RESTRICT: the erase fails on its rows'],
            ['detached_results', 'SET NULL: its rows stay behind, detached']]) {
            assert.deepEqual(await uncovered(db, { tables, taskKeyed: [...cascade, { table, key: 'subject', parent: 'scan_tasks' }], exempt: without(table) }), [table], why);
        }
        // What the cascade proves, against the real erase: the person's task goes and its results and notes with it.
        await db.exec(`INSERT INTO scan_tasks (id, owner) VALUES ('t1', '${A}'), ('t2', '${B}');
            INSERT INTO scan_results (id, subject, score) VALUES ('r1', 't1', 1), ('r2', 't2', 2);
            INSERT INTO scan_notes (id, subject) VALUES ('n1', 'r1'), ('n2', 'r2')`);
        const accountData = createAccountData({ db, service: 'scan', log: quiet, tables });
        assert.deepEqual(await accountData.erase([A]), { erased: { scan_tasks: 1 }, retained: {} });
        assert.deepEqual((await db.many('SELECT id FROM scan_results ORDER BY id')).map((r) => r.id), ['r2']);
        assert.deepEqual((await db.many('SELECT id FROM scan_notes ORDER BY id')).map((r) => r.id), ['n2']);
        await db.close();
    }],

    ['uncovered(): a task child of a parent the erase anonymizes or keeps does not hold, since the parent row stays and the cascade never fires', async () => {
        const db = createDb({ pglite: true });
        await db.exec(`CREATE TABLE scan_tasks (id TEXT PRIMARY KEY, owner TEXT, label TEXT);
            CREATE TABLE scan_results (id TEXT PRIMARY KEY, subject TEXT REFERENCES scan_tasks(id) ON DELETE CASCADE, score INT);
            CREATE TABLE scan_notes (id TEXT, subject TEXT REFERENCES scan_results(id) ON DELETE CASCADE);
            CREATE TABLE telemetry_samples (id TEXT PRIMARY KEY, subject TEXT, at TIMESTAMPTZ DEFAULT now());
            CREATE TABLE sample_tags (id TEXT, subject TEXT REFERENCES telemetry_samples(id) ON DELETE CASCADE)`);
        const children = [
            { table: 'scan_results', key: 'subject', parent: 'scan_tasks' },
            { table: 'scan_notes', key: 'subject', parent: 'scan_results' },
        ];
        const tagged = { sample_tags: 'not claimed in this case' };
        const erases = [['delete', undefined], ['delete', 'delete'], ['anonymize', { anonymize: { label: null } }], ['keep', { keep: 'a ledger the law makes us keep' }]];
        for (const [mode, erase] of erases) {
            // The map as a service passes it: accountData.tables, with the erase policy frozen in.
            const accountData = createAccountData({ db, service: 'scan', log: quiet, tables: [{ table: 'scan_tasks', subject: 'owner', ...(erase ? { erase } : {}) }] });
            assert.deepEqual(await uncovered(db, { tables: accountData.tables, taskKeyed: children, exempt: tagged }), mode === 'delete' ? [] : ['scan_notes', 'scan_results'],
                `${mode}: ${mode === 'delete' ? 'the parent row goes, and its children with it' : 'the parent row stays, so nothing proves its children go'}`);
            // What the report stands for, against the real erase.
            await db.exec(`DELETE FROM scan_tasks; INSERT INTO scan_tasks (id, owner) VALUES ('t1', '${A}');
                INSERT INTO scan_results (id, subject) VALUES ('r1', 't1'); INSERT INTO scan_notes (id, subject) VALUES ('n1', 'r1')`);
            await accountData.erase([A]);
            assert.equal(await db.value('SELECT COUNT(*)::int FROM scan_results'), mode === 'delete' ? 0 : 1, `${mode}: the child rows after the erase`);
        }
        // Telemetry the SDK covers by itself is anonymized, never deleted: a child of it does not hold either, unless the
        // service lists telemetry_samples with erase 'delete' itself.
        const scanOwned = [{ table: 'scan_tasks', subject: 'owner' }];
        const tags = [...children, { table: 'sample_tags', key: 'subject', parent: 'telemetry_samples' }];
        assert.deepEqual(await uncovered(db, { tables: scanOwned, taskKeyed: tags }), ['sample_tags'], 'a child of the SDK\'s anonymized telemetry');
        assert.deepEqual(await uncovered(db, { tables: [...scanOwned, { table: 'telemetry_samples', subject: 'subject', erase: 'delete' }], taskKeyed: tags }), [],
            'a service that deletes its own telemetry');
        // A parent with a second role the erase keeps: that person's erase leaves the row, and the children with it.
        assert.deepEqual(await uncovered(db, { tables: [...scanOwned, { table: 'scan_tasks', subject: 'label', erase: { keep: 'the audit' } }], taskKeyed: children, exempt: tagged }),
            ['scan_notes', 'scan_results'], 'one entry of the parent keeps its rows');
        await db.close();
    }],

    ['the three rules hold together: per-role files keep the columns ceiling and their status, export and erase share the owner rule, strict mode never confirms an unscoped role', async () => {
        const db = createDb({ pglite: true });
        // A toy, wallet-free fixture: a two-role table (two guarded person columns) with approved fields (id, label) and an internal-only one, a
        // table exported whole on purpose, and a table with no person column (the control).
        await db.exec(`CREATE TABLE swaps (id TEXT PRIMARY KEY, author_id TEXT, owner_id TEXT, label TEXT, internal_note TEXT, created_at TIMESTAMPTZ DEFAULT now());
            CREATE TABLE notes (id TEXT PRIMARY KEY, owner TEXT, body TEXT, created_at TIMESTAMPTZ DEFAULT now());
            CREATE TABLE colours (id TEXT PRIMARY KEY, name TEXT)`);
        await db.exec(`INSERT INTO swaps (id, author_id, owner_id, label, internal_note) VALUES
                ('w1', '${A}', '${B}', 'red ball', 'staff only'), ('w2', '${B}', '${A}', 'blue kite', 'staff only'), ('w3', '${B}', '${B}', 'not yours', 'staff only');
            INSERT INTO notes (id, owner, body) VALUES ('n1', '${A}', 'mine'), ('n2', '${B}', 'not yours');
            INSERT INTO colours (id, name) VALUES ('c1', 'teal')`);
        const map = [
            { table: 'swaps', subject: 'author_id', columns: ['id', 'label', 'gone_field'] },
            // N−1: this role's only approved field is not in the installed schema.
            { table: 'swaps', subject: 'owner_id', columns: ['gone_field'] },
            { table: 'notes', subject: 'owner', columns: 'all' },
            { table: 'later', subject: 'owner', columns: ['id'] },
        ];
        const make = (opts = {}) => createAccountData({ db, service: 'toy', log: quiet, requireColumns: true, tables: map, ...opts });
        const accountData = make();
        await accountData.ensureSchema();

        // The map: per-role default names, frozen; an explicit null or a missing list is refused even next to 'all'.
        assert.deepEqual(accountData.tables.map((t) => [t.file, t.columns]),
            [['swaps.author_id.json', ['id', 'label', 'gone_field']], ['swaps.owner_id.json', ['gone_field']], ['notes.json', 'all'], ['later.json', ['id']]]);
        assert.ok(Object.isFrozen(accountData.tables[0].columns));
        assert.throws(() => make({ tables: [...map.slice(0, 3), { table: 'later', subject: 'owner', columns: null }] }), /later: columns lists at least one column, or says 'all'/);
        assert.throws(() => make({ tables: [...map.slice(0, 3), { table: 'later', subject: 'owner' }] }), /later: list the columns a person may read/);
        // Coverage: both roles and the whole-row table are covered by the frozen map; the control is never reported.
        const exempt = { account_data_events: 'the ledger of requests itself' };
        assert.deepEqual(await uncovered(db, { tables: accountData.tables, exempt }), []);
        assert.deepEqual(await uncovered(db, { tables: accountData.tables.filter((t) => t.subject !== 'owner_id'), exempt }), ['swaps'], 'one role left out reports the table');

        // The export: each role its own file, each under its own ceiling; the role with no approved field installed is
        // left out (never the whole row) and named incomplete because it holds the person's row.
        const { part, tables } = await accountData.exportReport(A);
        assert.deepEqual(part.files.map((f) => [f.name, f.content]), [
            ['swaps.author_id.json', [{ id: 'w1', label: 'red ball' }]],
            ['notes.json', [{ id: 'n1', owner: A, body: 'mine', created_at: part.files[1].content[0].created_at }]],
        ]);
        assert.deepEqual(tables, { 'swaps.author_id.json': 'exported', 'swaps.owner_id.json': 'incompatible', 'notes.json': 'exported', 'later.json': 'absent', 'telemetry.json': 'absent' });
        assert.deepEqual(part.truncated, ['swaps.owner_id.json']);
        const text = JSON.stringify(part);
        for (const hidden of ['staff only', 'not yours', 'blue kite']) assert.ok(!text.includes(hidden), hidden);
        // A custom reader cannot carry the left-out role's rows under its per-role name.
        await assert.rejects(make({ extraExport: async () => [{ name: 'swaps.owner_id.json', content: [{ internal_note: 'staff only' }] }] }).exportPart(A),
            /extraExport file "swaps.owner_id.json" is a table map export file/);

        // Through apply(): the part is the contract shape, a redelivery sends nothing more.
        const { stub, calls, send } = await network();
        assert.equal(await accountData.apply(exportEvent, { send }), 'exported');
        assert.equal(await accountData.apply(exportEvent, { send }), 'unchanged');
        assert.equal(calls.length, 1);
        assert.equal(validate('network.account-export-part@1', calls[0].body).valid, true);
        assert.ok(!JSON.stringify(calls[0].body).includes('staff only'));

        // A migration renames one role's column: strict mode throws for the export and the deletion alike, so nothing
        // is confirmed and the deletion is retried; the default mode marks that role incompatible in the export, and its
        // erase throws too while the table holds rows, so no mode confirms a deletion that left the person's rows there.
        await db.exec('ALTER TABLE swaps RENAME COLUMN owner_id TO holder_id');
        await assert.rejects(accountData.exportReport(A), /the installed swaps has no subject column owner_id/);
        await assert.rejects(accountData.apply({ ...deleteEvent, payload: { deletion_id: DEL, subject: A } }, { send }), /no subject column owner_id/);
        assert.equal(calls.length, 1, 'no confirmation');
        assert.equal(await db.value(`SELECT COUNT(*)::int FROM account_data_events WHERE id = '${DEL}'`), 0);
        const lenient = make({ requireColumns: false });
        assert.equal((await lenient.exportReport(A)).tables['swaps.owner_id.json'], 'incompatible');
        await assert.rejects(lenient.erase([A]), /the installed swaps has no subject column owner_id and it holds rows/);
        await assert.rejects(lenient.apply({ ...deleteEvent, payload: { deletion_id: DEL, subject: A } }, { send }), /no subject column owner_id and it holds rows/);
        assert.equal(calls.length, 1, 'the default mode confirms nothing either');
        assert.equal(await db.value(`SELECT COUNT(*)::int FROM account_data_events WHERE id = '${DEL}'`), 0, 'not recorded as done');
        assert.deepEqual((await db.many('SELECT id FROM swaps ORDER BY id')).map((r) => r.id), ['w1', 'w2', 'w3'], 'the erase rolled back whole: the author role too');
        assert.deepEqual((await db.many('SELECT id FROM notes ORDER BY id')).map((r) => r.id), ['n1', 'n2'], 'and every other table');
        // The migration's follow-up points the map at the new column: the same deletion, redelivered, erases and confirms.
        const fixed = make({ requireColumns: false, tables: [map[0], { ...map[1], subject: 'holder_id' }, map[2], map[3]] });
        assert.equal(await fixed.apply({ ...deleteEvent, payload: { deletion_id: DEL, subject: A } }, { send }), 'erased');
        assert.equal(calls.length, 2);
        assert.deepEqual(calls[1].body.erased, { swaps: 2, notes: 1 });
        assert.deepEqual((await db.many('SELECT id FROM swaps ORDER BY id')).map((r) => r.id), ['w3'], 'both roles erased');
        assert.deepEqual((await db.many('SELECT id FROM colours')).map((r) => r.id), ['c1'], 'the control is never touched');
        await stub.close();
        await db.close();
    }],

    ['the consumer: v2 signature only, loopback only, 503 without a secret, other topics to onEvent, a failure asks for a retry', async () => {
        const { db, accountData } = await setup();
        const { stub, send } = await network();
        const seen = [];
        const handler = accountData.consumer({ secrets: [SECRET], send, onEvent: (ev) => { seen.push(ev.event_type); return 'noted'; } });
        const bare = accountData.consumer({ secrets: [], send });
        const server = http.createServer((req, res) => (req.url === '/bare' ? bare(req, res) : handler(req, res)));
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        const post = async (ev, { secret = SECRET, headers = {}, path = '/' } = {}) => {
            const body = JSON.stringify({ event: ev, seq: 1 });
            const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, secret), ...headers }, body });
            return { status: res.status, json: await res.json() };
        };
        try {
            assert.equal((await post(exportEvent)).json.outcome, 'exported');
            assert.equal((await post(exportEvent, { secret: WRONG })).status, 401);
            assert.equal((await post(exportEvent, { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status, 403);
            assert.equal((await post(exportEvent, { path: '/bare' })).status, 503);
            const other = await post({ event_id: 'evt_9', event_type: 'live.stream.started', source: 'live', payload: {} });
            assert.deepEqual([other.status, other.json.outcome, seen], [200, 'noted', ['live.stream.started']]);
            await stub.close();   // Network down: the delivery must be retried, not acknowledged
            const retry = await post({ ...exportEvent, payload: { export_id: 'exp_01JZ0000000000000000000DWN', subject: A } });
            assert.equal(retry.status, 503);
        } finally {
            await new Promise((r) => server.close(r));
            await db.close();
        }
    }],
    ['startSubscriptions: the missing topics are created once with the events token, a failure is retried, a restart creates nothing', async () => {
        const subs = [];
        let failListing = 1;
        const tokenAsks = [];
        const stub = await stubServer(async (req, res, body) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') { tokenAsks.push(Object.fromEntries(new URLSearchParams(body.toString()))); return res.end(JSON.stringify({ access_token: 'evtok', expires_in: 300 })); }
            assert.equal(req.headers.authorization, 'Bearer evtok');
            if (req.method === 'GET') {
                if (failListing-- > 0) { res.statusCode = 502; return res.end('{}'); }
                return res.end(JSON.stringify({ subscriptions: subs }));
            }
            const b = JSON.parse(body.toString());
            const sub = { id: `sub_${subs.length + 1}`, topic_pattern: b.topic_pattern, endpoint: b.endpoint, enabled: true };
            subs.push(sub);
            res.statusCode = 201;
            return res.end(JSON.stringify(sub));
        });
        const opts = { eventsUrl: `${stub.url}/`, networkInternalUrl: stub.url, endpoint: 'http://127.0.0.1:4970/internal/events', secret: SECRET, clientId: 'food', clientSecret: 'secret', log: quiet, delays: [0, 5] };
        try {
            assert.equal(startSubscriptions({ ...opts, secret: '' }), null, 'off without the delivery secret');
            assert.equal(startSubscriptions({ ...opts, eventsUrl: '' }), null, 'off without the Events URL');
            const first = startSubscriptions(opts);
            assert.equal(await first.done, true);
            assert.deepEqual(subs.map((x) => [x.topic_pattern, x.endpoint]), TOPICS.map((t) => [t, opts.endpoint]));
            assert.deepEqual([tokenAsks[0].audience, tokenAsks[0].scope, tokenAsks[0].client_id], ['openvibe.events', 'events.subscription.manage', 'food']);
            const again = startSubscriptions(opts);
            assert.equal(await again.done, true);
            assert.equal(subs.length, 2, 'a restart creates nothing');
            const stopped = startSubscriptions({ ...opts, delays: [60_000] });
            stopped.stop();
            assert.equal(await stopped.done, false, 'stop() before the first attempt');
            // 12-10: an /internal/ path on a public address never receives anything (nginx answers 404 there).
            const warned = [];
            const publicInternal = startSubscriptions({ ...opts, endpoint: 'https://openvibe.cam/internal/events', log: { log() {}, warn: (m) => warned.push(m) } });
            assert.equal(publicInternal, null, 'refused: a public /internal/ address');
            assert.match(warned[0], /has an \/internal\/ path on a public address/);
            for (const bad of ['https://openvibe.cam/Internal/events', 'https://openvibe.cam//internal/events', 'https://openvibe.cam/%69nternal/events', 'ftp://127.0.0.1/events', 'http://a:b@127.0.0.1:4970/events', 'not a url']) {
                assert.equal(startSubscriptions({ ...opts, endpoint: bad }), null, `refused before calling Events: ${bad}`);
            }
            assert.ok(startSubscriptions({ ...opts, endpoint: 'http://localhost:4970/internal/events', delays: [60_000] }).stop() === undefined, 'localhost is loopback');
            assert.notEqual(startSubscriptions({ ...opts, endpoint: 'https://hooks.example.test/openvibe', delays: [60_000] }), null, 'a public address that is not /internal/ is the owner\'s choice');
        } finally {
            await stub.close();
        }
    }],
    ['startSubscriptions: a topic counts only on an enabled receipt, a paused own row stays paused, nothing is duplicated, a stale row is retired only after', async () => {
        // A stand-in Events that behaves like OpenVibe.Events: rows stored at URL.toString(), 409 for a second row with
        // the same topic and endpoint (enabled or not), a quota, enable/disable, and only the caller's own rows.
        // `create` 'empty' answers a create 200 with no body and makes nothing (a proxy in the way); 'empty-made' makes
        // the row but still answers with no body.
        const ENDPOINT = 'http://127.0.0.1:4970/internal/events';
        let rows = [];
        let quota = 10;
        let hideFromList = false;
        let create = 'normal';
        const stub = await stubServer(async (req, res, body) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'evtok', expires_in: 300 }));
            const send = (status, obj) => { res.statusCode = status; res.end(obj === undefined ? '' : JSON.stringify(obj)); };
            if (req.method === 'GET' && req.url === '/api/v1/subscriptions') return send(200, { subscriptions: hideFromList ? [] : rows });
            const m = req.url.match(/^\/api\/v1\/subscriptions\/([^/]+)(?:\/(enable|disable))?$/);
            if (m) {
                const sub = rows.find((r) => r.id === m[1]);
                if (!sub) return send(404, { code: 'events.not_found' });
                if (m[2]) sub.enabled = m[2] === 'enable';
                return send(200, sub);
            }
            const b = JSON.parse(body.toString());
            if (create === 'empty') return send(200);
            const endpoint = new URL(b.endpoint).toString();
            const dup = rows.find((r) => r.topic_pattern === b.topic_pattern && r.endpoint === endpoint);
            if (dup) return send(409, { code: 'events.subscription_exists', subscription_id: dup.id });
            if (rows.length >= quota) return send(409, { code: 'events.subscription_limit' });
            const sub = { id: `sub_${rows.length + 1}`, topic_pattern: b.topic_pattern, endpoint, enabled: true };
            rows.push(sub);
            return create === 'empty-made' ? send(201) : send(201, sub);
        });
        const said = [];
        const log = { log: (m) => said.push(m), warn: (m) => said.push(m) };
        const opts = { eventsUrl: stub.url, networkInternalUrl: stub.url, endpoint: ENDPOINT, secret: SECRET, clientId: 'bench', clientSecret: 'secret', log, delays: [0] };
        const posts = () => stub.requests.filter((r) => r.method === 'POST' && r.url === '/api/v1/subscriptions').length;
        const toggles = (what) => stub.requests.filter((r) => r.method === 'POST' && r.url.endsWith(`/${what}`)).map((r) => r.url.split('/')[4]);
        const stale = () => [
            { id: 'sub_old1', topic_pattern: TOPICS[0], endpoint: 'https://bench.openvibe.services/internal/events', enabled: true },
            { id: 'sub_old2', topic_pattern: TOPICS[1], endpoint: 'https://bench.openvibe.services/INTERNAL/events', enabled: true },
        ];
        try {
            // A disabled row at this endpoint was disabled on purpose: it stays paused, nothing is created next to it,
            // the topic is reported and done is false.
            rows = [
                { id: 'sub_a', topic_pattern: TOPICS[0], endpoint: ENDPOINT, enabled: false },
                { id: 'sub_b', topic_pattern: TOPICS[1], endpoint: ENDPOINT, enabled: true },
            ];
            assert.equal(await startSubscriptions(opts).done, false, 'a paused topic is not subscribed');
            assert.equal(rows[0].enabled, false, 'the paused row stays paused');
            assert.deepEqual(toggles('enable'), [], 'nothing is enabled');
            assert.equal(posts(), 0, 'nothing is created next to it');
            assert.ok(said.some((m) => /sub_a .*is disabled; left paused/.test(m)), 'the pause is reported with its id');

            // A 409 for a row the listing did not show (a race): it counts when that row is read and enabled, and a
            // disabled one is left paused there too.
            rows = [{ id: 'sub_c', topic_pattern: TOPICS[0], endpoint: ENDPOINT, enabled: false }, { id: 'sub_d', topic_pattern: TOPICS[1], endpoint: ENDPOINT, enabled: true }];
            hideFromList = true;
            assert.equal(await startSubscriptions(opts).done, false);
            assert.equal(rows[0].enabled, false, 'the paused row the 409 named stays paused');
            assert.deepEqual(toggles('enable'), [], 'nothing is enabled');
            rows[0].enabled = true;
            assert.equal(await startSubscriptions(opts).done, true, 'a 409 naming an enabled row of ours counts');
            hideFromList = false;

            // The quota's 409 is not a subscription: not done.
            rows = [];
            quota = 0;
            said.length = 0;
            assert.equal(await startSubscriptions(opts).done, false, 'a full quota is reported, not counted as done');
            assert.ok(said.some((m) => /events\.subscription_limit/.test(m)));
            quota = 10;

            // An empty success is no receipt: the stale rows are not retired and the topic is not done.
            rows = stale();
            create = 'empty';
            assert.equal(await startSubscriptions(opts).done, false, 'an empty success is not counted');
            assert.deepEqual(rows.map((r) => r.enabled), [true, true], 'the prior subscriptions are not retired');
            assert.deepEqual(toggles('disable'), []);

            // An empty success that did make the row: found by listing again, never created twice, and only then the
            // stale rows are retired.
            rows = stale();
            create = 'empty-made';
            let before = posts();
            assert.equal(await startSubscriptions(opts).done, true);
            assert.equal(posts() - before, TOPICS.length, 'one create per topic');
            assert.equal(rows.filter((r) => r.endpoint === ENDPOINT).length, TOPICS.length, 'no duplicate row');
            assert.deepEqual(rows.filter((r) => r.id.startsWith('sub_old')).map((r) => r.enabled), [false, false]);
            create = 'normal';

            // A listed row that does not say it is enabled is no receipt, and no second row is made next to it.
            rows = [{ id: 'sub_e', topic_pattern: TOPICS[0], endpoint: ENDPOINT, state: 'active' }, { id: 'sub_f', topic_pattern: TOPICS[1], endpoint: ENDPOINT, enabled: true }];
            before = posts();
            said.length = 0;
            assert.equal(await startSubscriptions(opts).done, false, 'a row without enabled: true does not count');
            assert.equal(posts(), before, 'nothing created next to it');
            assert.ok(said.some((m) => /network\.account\.export_requested: Events listed a subscription without saying whether it is enabled/.test(m)));

            // A topic named twice is subscribed once.
            rows = [];
            before = posts();
            assert.equal(await startSubscriptions({ ...opts, topics: [TOPICS[0], TOPICS[0], TOPICS[1]] }).done, true);
            assert.equal(posts() - before, 2, 'one create per distinct topic');

            // The 12-10 case: own enabled rows at the public /internal/ address. The loopback rows are made, then the
            // stale ones are disabled; a row at another address that can deliver is left alone.
            rows = [...stale(), { id: 'sub_other', topic_pattern: TOPICS[1], endpoint: 'https://bench.openvibe.services/hooks/events', enabled: true }];
            said.length = 0;
            assert.equal(await startSubscriptions(opts).done, true);
            const by = Object.fromEntries(rows.map((r) => [r.id, r]));
            assert.equal(by.sub_old1.enabled, false, 'stale public /internal/ row disabled');
            assert.equal(by.sub_old2.enabled, false, 'matched the way nginx matches it');
            assert.equal(by.sub_other.enabled, true, 'an address that can deliver is the owner\'s choice');
            assert.deepEqual(rows.filter((r) => r.endpoint === ENDPOINT && r.enabled).map((r) => r.topic_pattern).sort(), [...TOPICS].sort());
            assert.ok(said.some((m) => /sub_old1 disabled: .*nginx answers 404/.test(m)), 'the disable says why');

            // The setting written differently from how Events stores it still matches: a restart creates nothing.
            before = posts();
            assert.equal(await startSubscriptions({ ...opts, endpoint: 'HTTP://127.0.0.1:4970/internal/./events' }).done, true);
            assert.equal(posts(), before, 'no POST for a row already there under its stored form');
        } finally {
            await stub.close();
        }
    }],
    ['startSubscriptions: uncertain-success-and-independent-topics: an accepted create without a receipt is reconciled, never sent twice, and the other topic is worked', async () => {
        // A stand-in Events as in the test above, except that a create for TOPICS[0] is answered 200 with no body.
        // `made` says whether that create still made the row, and `visibleAfter` how many more listings pass before
        // the row shows (Events' own listing shows it at once; a slower store may not).
        const ENDPOINT = 'http://127.0.0.1:4970/internal/events';
        let rows = [];
        let made = false;
        let visibleAfter = 0;
        let pending = null;
        const stub = await stubServer(async (req, res, body) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'evtok', expires_in: 300 }));
            const send = (status, obj) => { res.statusCode = status; res.end(obj === undefined ? '' : JSON.stringify(obj)); };
            if (req.method === 'GET' && req.url === '/api/v1/subscriptions') {
                if (pending && visibleAfter-- <= 0) { rows.push(pending); pending = null; }
                return send(200, { subscriptions: rows });
            }
            const m = req.url.match(/^\/api\/v1\/subscriptions\/([^/]+)\/(enable|disable)$/);
            if (m) {
                const sub = rows.find((r) => r.id === m[1]);
                if (!sub) return send(404, { code: 'events.not_found' });
                sub.enabled = m[2] === 'enable';
                return send(200, sub);
            }
            const b = JSON.parse(body.toString());
            const endpoint = new URL(b.endpoint).toString();
            const dup = [...rows, ...(pending ? [pending] : [])].find((r) => r.topic_pattern === b.topic_pattern && r.endpoint === endpoint);
            if (dup) return send(409, { code: 'events.subscription_exists', subscription_id: dup.id });
            const sub = { id: `sub_${b.topic_pattern === TOPICS[0] ? 'x' : 'y'}${rows.length + 1}`, topic_pattern: b.topic_pattern, endpoint, enabled: true };
            if (b.topic_pattern !== TOPICS[0]) { rows.push(sub); return send(201, sub); }
            if (made) pending = sub;
            return send(200);
        });
        const said = [];
        const log = { log: (m) => said.push(m), warn: (m) => said.push(m) };
        const opts = { eventsUrl: stub.url, networkInternalUrl: stub.url, endpoint: ENDPOINT, secret: SECRET, clientId: 'bench', clientSecret: 'secret', log, delays: [0, 0, 0, 0] };
        const creates = (topic) => stub.requests.filter((r) => r.method === 'POST' && r.url === '/api/v1/subscriptions' && JSON.parse(r.body.toString()).topic_pattern === topic).length;
        const listings = () => stub.requests.filter((r) => r.method === 'GET' && r.url === '/api/v1/subscriptions').length;
        const stale = () => [
            { id: 'sub_old1', topic_pattern: TOPICS[0], endpoint: 'https://bench.openvibe.services/internal/events', enabled: true },
            { id: 'sub_old2', topic_pattern: TOPICS[1], endpoint: 'https://bench.openvibe.services/internal/events', enabled: true },
        ];
        try {
            // Accepted, nothing ever shows: one create in all four attempts, the prior row kept, the sibling done.
            rows = stale();
            assert.equal(await startSubscriptions(opts).done, false, 'the uncertain topic is not counted');
            assert.equal(creates(TOPICS[0]), 1, 'the accepted create is never sent again');
            assert.equal(listings(), 1 + 1 + 3, 'listed again after the empty success and on each retry');
            assert.equal(creates(TOPICS[1]), 1, 'the other topic is worked although the first failed');
            const by = Object.fromEntries(rows.map((r) => [r.id, r]));
            assert.equal(by.sub_old1.enabled, true, 'the prior subscription of the uncertain topic is kept');
            assert.equal(by.sub_old2.enabled, false, 'the confirmed topic\'s stale row is retired');
            assert.deepEqual(rows.filter((r) => r.endpoint === ENDPOINT).map((r) => r.topic_pattern), [TOPICS[1]], 'no duplicate row');
            assert.equal(stub.requests.filter((r) => r.url.endsWith('/sub_old2/disable')).length, 1, 'a settled topic is not worked again');
            assert.match(said.at(-1), /subscriptions not created: .*subscribing to network\.account\.export_requested: Events accepted the create but shows no enabled subscription for it; not sent again/);

            // Accepted and made, shown only from the third listing on: reconciled on a retry, still one create.
            stub.requests.length = 0;
            said.length = 0;
            rows = stale();
            made = true;
            visibleAfter = 1;
            assert.equal(await startSubscriptions(opts).done, true, 'the row shown on a retry counts');
            assert.equal(creates(TOPICS[0]), 1, 'one create for the uncertain topic');
            assert.equal(creates(TOPICS[1]), 1);
            assert.equal(rows.filter((r) => r.endpoint === ENDPOINT).length, TOPICS.length, 'one row per topic');
            assert.deepEqual(rows.filter((r) => r.id.startsWith('sub_old')).map((r) => r.enabled), [false, false], 'both stale rows retired once confirmed');
            assert.ok(said.some((m) => /subscription created: sub_x\d+ \(network\.account\.export_requested → http:\/\/127\.0\.0\.1:4970\)$/.test(m)));
        } finally {
            await stub.close();
        }
    }],
    ['startSubscriptions: a failure is logged as its step, status and a known code only', async () => {
        const TOKEN = 'tok-must-not-be-logged';
        let mode = 'code';
        const said = [];
        const log = { log: (m) => said.push(m), warn: (m) => said.push(m) };
        const answer = (status, obj) => ({ status, ok: status >= 200 && status < 300, json: async () => obj });
        const fetch = async (url, init = {}) => {
            const method = init.method || 'GET';
            if (url.endsWith('/oauth/token')) {
                if (mode === 'token') return answer(400, { error: 'invalid_client', error_description: `client ${TOKEN} unknown` });
                return answer(200, { access_token: 'evtok', expires_in: 300 });
            }
            if (mode === 'network') throw new Error(`connect ECONNREFUSED ${TOKEN}`);
            if (method === 'GET' && url.endsWith('/api/v1/subscriptions')) {
                return answer(200, { subscriptions: [
                    { id: `sub_${TOKEN}\nforged line`, topic_pattern: TOPICS[1], endpoint: 'http://127.0.0.1:4970/internal/events' },
                    { id: 'sub_old', topic_pattern: TOPICS[0], endpoint: 'https://bench.openvibe.services/internal/events', enabled: true },
                ] });
            }
            if (url.endsWith('/disable')) return answer(500, { code: `boom ${TOKEN}`, detail: TOKEN });
            if (mode === 'quota') return answer(409, { code: 'events.subscription_limit', detail: TOKEN });
            if (mode === 'named') return answer(409, { code: 'events.subscription_exists', subscription_id: `sub_${TOKEN}` });
            if (mode === 'disable') return answer(201, { id: 'sub_new', topic_pattern: TOPICS[0], endpoint: 'http://127.0.0.1:4970/internal/events', enabled: true });
            return answer(422, { code: `events.${TOKEN}`, detail: TOKEN });
        };
        const keepOpen = setInterval(() => {}, 60_000);
        const opts = { eventsUrl: 'http://events.test', networkInternalUrl: 'http://network.test', endpoint: 'http://127.0.0.1:4970/internal/events', secret: SECRET, clientId: 'bench', clientSecret: 'secret', fetch, log, delays: [0] };
        try {
            for (mode of ['code', 'quota', 'named', 'token', 'network', 'disable']) {
                assert.equal(await startSubscriptions(opts).done, false, mode);
            }
            const last = said.filter((m) => /subscriptions not created/.test(m));
            assert.match(last[0], /subscribing to network\.account\.export_requested: 422[;)]/, 'an unknown code is dropped, the status kept');
            assert.match(last[0], /network\.account\.deleted: Events listed a subscription without saying whether it is enabled/, 'no id from the answer');
            assert.match(last[1], /subscribing to network\.account\.export_requested: 409 events\.subscription_limit/, 'a known code is kept');
            assert.match(last[2], /reading the subscription Events named for network\.account\.export_requested: 409 not confirmed enabled/);
            assert.match(last[3], /listing subscriptions: getting the events token: 400/);
            assert.match(last[4], /listing subscriptions: no answer$/);
            assert.ok(said.includes('[Events] could not disable: disabling a stale network.account.export_requested subscription at https://bench.openvibe.services: 500'), 'a failed disable: its step and status');
            for (const m of said) assert.ok(!m.includes(TOKEN) && !m.includes('forged'), `nothing from an answer or an error in: ${m}`);
        } finally {
            clearInterval(keepOpen);
        }
    }],
    ['startSubscriptions: stop() during an attempt makes no further request', async () => {
        const calls = [];
        let release;
        const gate = new Promise((r) => { release = r; });
        let listed;
        const listing = new Promise((r) => { listed = r; });
        const answer = (status, obj) => ({ status, ok: status < 300, json: async () => obj });
        const fetch = async (url, init = {}) => {
            calls.push(`${init.method || 'GET'} ${new URL(url).pathname}`);
            if (url.endsWith('/oauth/token')) return answer(200, { access_token: 'evtok', expires_in: 300 });
            if ((init.method || 'GET') === 'GET') {
                listed();
                await gate;
                return answer(200, { subscriptions: [{ id: 'sub_old', topic_pattern: TOPICS[0], endpoint: 'https://bench.openvibe.services/internal/events', enabled: true }] });
            }
            return answer(201, { id: 'sub_new', topic_pattern: TOPICS[0], endpoint: 'http://127.0.0.1:4970/internal/events', enabled: true });
        };
        // Nothing here holds the event loop open (the client's timer is unref'd): keep it open until the end.
        const keepOpen = setInterval(() => {}, 60_000);
        try {
            const subs = startSubscriptions({ eventsUrl: 'http://events.test', networkInternalUrl: 'http://network.test', endpoint: 'http://127.0.0.1:4970/internal/events', secret: SECRET, clientId: 'bench', clientSecret: 'secret', fetch, log: quiet, delays: [0, 0] });
            await listing;
            subs.stop();
            release();
            assert.equal(await subs.done, false);
            await new Promise((r) => setImmediate(r)); // the attempt's remaining promise steps run before this
            assert.deepEqual(calls.filter((c) => !c.endsWith('/oauth/token')), ['GET /api/v1/subscriptions'], 'no create, enable or disable after stop()');
        } finally {
            clearInterval(keepOpen);
        }
    }],
    ['startSubscriptions: a log line names an endpoint by its origin only', async () => {
        const TOKEN = 'tok-must-not-be-logged';
        const said = [];
        const log = { log: (m) => said.push(m), warn: (m) => said.push(m) };
        const rows = [{ id: 'sub_old', topic_pattern: TOPICS[0], endpoint: `https://bench.openvibe.services/internal/${TOKEN}?key=${TOKEN}`, enabled: true }];
        const stub = await stubServer(async (req, res, body) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'evtok', expires_in: 300 }));
            if (req.method === 'GET') return res.end(JSON.stringify({ subscriptions: rows }));
            const m = req.url.match(/^\/api\/v1\/subscriptions\/([^/]+)\/disable$/);
            if (m) { const s = rows.find((r) => r.id === m[1]); s.enabled = false; return res.end(JSON.stringify(s)); }
            const b = JSON.parse(body.toString());
            const sub = { id: `sub_${rows.length + 1}`, topic_pattern: b.topic_pattern, endpoint: new URL(b.endpoint).toString(), enabled: true };
            rows.push(sub);
            res.statusCode = 201;
            return res.end(JSON.stringify(sub));
        });
        const opts = { eventsUrl: stub.url, networkInternalUrl: stub.url, secret: SECRET, clientId: 'bench', clientSecret: 'secret', log, delays: [0] };
        try {
            for (const bad of [`http://svc:${TOKEN}@127.0.0.1:4970/internal/events`, `https://openvibe.cam/internal/events?key=${TOKEN}`, `${TOKEN} is not a url`, `ftp://127.0.0.1/${TOKEN}`]) {
                assert.equal(startSubscriptions({ ...opts, endpoint: bad }), null);
            }
            assert.equal(await startSubscriptions({ ...opts, endpoint: `http://127.0.0.1:4970/internal/events?key=${TOKEN}`, topics: [TOPICS[0]] }).done, true);
            assert.equal(rows[0].enabled, false, 'the stale row was retired');
            assert.ok(said.length >= 6, 'the refusals, the create and the retirement were logged');
            for (const m of said) assert.ok(!m.includes(TOKEN) && !m.includes('svc:'), `no user, password, path or query in: ${m}`);
            assert.ok(said.some((m) => /subscription created: sub_2 \(.* → http:\/\/127\.0\.0\.1:4970\)$/.test(m)));
            assert.ok(said.some((m) => /sub_old disabled: its endpoint at https:\/\/bench\.openvibe\.services has an \/internal\//.test(m)));
        } finally {
            await stub.close();
        }
    }],
]);
