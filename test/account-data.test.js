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
            tables: ['plans'],
            taskKeyed: [scan],
            exempt: { account_data_events: 'the ledger of requests itself' },
        }), ['members', 'mixed', 'notes', 'orders', 'posts'], 'telemetry_samples covered, author is a person column, one entry per table');
        assert.deepEqual(await uncovered(db, {
            tables: ['plans', { table: 'notes' }, 'orders', 'members', 'mixed', 'posts'],
            taskKeyed: [scan],
            exempt: { account_data_events: 'the ledger of requests itself' },
        }), [], 'every person table covered');
        await assert.rejects(uncovered(db, { tables: ['plans'], exempt: { notes: '' } }), /needs a reason/);
        await assert.rejects(uncovered(db, { tables: ['plans'], exempt: { 'notes.created_by': ' ' } }), /needs a reason/);
        await assert.rejects(uncovered(db, { tables: ['plans'], exempt: { 'a.b.c': 'why' } }), /'table' or 'table.column'/);
        await assert.rejects(uncovered(db, { tables: 'plans' }), /must be an array/);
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
            /taskKeyed "handled_here" needs \{ table, key, parent \}.*moves to tables: \['handled_here'\].*exempt with the reason/);
        assert.deepEqual(await uncovered(db, { tables: [...accountData.tables, 'handled_here'] }), [], 'the migrated caller');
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
