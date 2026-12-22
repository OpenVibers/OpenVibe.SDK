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
                if (shape === 'stray') return { files, truncated: ['missing.json'] };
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
        shape = 'stray';
        await assert.rejects(accountData.exportPart(A), /truncated "missing.json" is not an export file/);

        shape = 'flag';
        const { stub, calls, send } = await network();
        assert.equal(await accountData.apply(exportEvent, { send }), 'exported');
        assert.deepEqual(calls[0].body.truncated, ['notes.json'], 'Network receives the name for the README');
        assert.deepEqual(Object.keys(calls[0].body.files[0]).sort(), ['content', 'name'], 'the part stays network.account-export-part@1');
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
            [{ files: [file], truncated: ['missing.json'] }, /truncated "missing.json" is not an export file/],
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
        assert.throws(() => make(toy({ columns: 'everything' })), /columns is a list of column names or 'all'/);
        assert.throws(() => make(toy({ columns: '*' }), { requireColumns: true }), /columns is a list of column names or 'all'/);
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
        let part = await listed.exportPart(A);
        assert.deepEqual(part.files, [], 'no approved field installed: the file is left out, not the whole row');
        assert.ok(!JSON.stringify(part).includes('staff only'));
        assert.match(warned.join('\n'), /toys\.json left out of the export: the installed toys has none of its listed columns/);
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
        assert.deepEqual((await accountData.exportPart(A)).files, []);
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
        await db.exec(`CREATE TABLE plans (id TEXT, owner TEXT);
            CREATE TABLE notes (id TEXT, created_by TEXT);
            CREATE TABLE orders (id TEXT, user_id TEXT);
            CREATE TABLE members (id TEXT, person TEXT);
            CREATE TABLE mixed (id TEXT, owner TEXT, subject TEXT);
            CREATE TABLE scan_tasks (id TEXT, subject TEXT);
            CREATE TABLE account_data_events (id TEXT, subject TEXT);
            CREATE TABLE posts (id TEXT, author TEXT);
            CREATE TABLE plain (id TEXT)`);
        await db.exec(telemetrySchema());
        assert.deepEqual(await uncovered(db, {
            tables: ['plans'],
            taskKeyed: ['scan_tasks'],
            exempt: { account_data_events: 'the ledger of requests itself' },
        }), ['members', 'mixed', 'notes', 'orders'], 'telemetry_samples covered, author not person-shaped, one entry per table');
        assert.deepEqual(await uncovered(db, {
            tables: ['plans', { table: 'notes' }, 'orders', 'members', 'mixed'],
            taskKeyed: ['scan_tasks'],
            exempt: { account_data_events: 'the ledger of requests itself' },
        }), [], 'every person table covered');
        await assert.rejects(uncovered(db, { tables: ['plans'], exempt: { notes: '' } }), /needs a reason/);
        await assert.rejects(uncovered(db, { tables: 'plans' }), /must be an array/);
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
            const sub = { id: `sub_${subs.length + 1}`, topic_pattern: b.topic_pattern, endpoint: b.endpoint };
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
            // 12-10: a disabled subscription delivers nothing, so its topic is subscribed again.
            subs[0].enabled = false;
            const revived = startSubscriptions(opts);
            assert.equal(await revived.done, true);
            assert.equal(subs.length, 3, 'the disabled topic is created again, the live one is not');
            assert.equal(subs[2].topic_pattern, subs[0].topic_pattern);
            // 12-10: an /internal/ path on a public address never receives anything (nginx answers 404 there).
            const warned = [];
            const publicInternal = startSubscriptions({ ...opts, endpoint: 'https://openvibe.cam/internal/events', log: { log() {}, warn: (m) => warned.push(m) } });
            assert.equal(publicInternal, null, 'refused: a public /internal/ address');
            assert.match(warned[0], /is an \/internal\/ path on a public address/);
            assert.ok(startSubscriptions({ ...opts, endpoint: 'http://localhost:4970/internal/events', delays: [60_000] }).stop() === undefined, 'localhost is loopback');
            assert.notEqual(startSubscriptions({ ...opts, endpoint: 'https://hooks.example.test/openvibe', delays: [60_000] }), null, 'a public address that is not /internal/ is the owner\'s choice');
        } finally {
            await stub.close();
        }
    }],
]);
