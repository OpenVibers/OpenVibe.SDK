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
