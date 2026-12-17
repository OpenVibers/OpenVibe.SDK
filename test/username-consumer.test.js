'use strict';
const assert = require('node:assert/strict');
const { createDb } = require('../src/db');
const { signDeliveryHeaders } = require('../src/events');
const { createUsernameConsumer } = require('../src/identity');
const { newEventId } = require('../src/core/ids');

const subject_id = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const other = subject_id.slice(0, -1) + 'X';
const secret = 'whsec_' + 'cd'.repeat(32);
function event(version, display_name, kind = 'rename') {
    return { event_type: 'network.username.changed', event_id: newEventId(), visibility: 'internal', source: 'network', version: 1,
        actor: { type: 'service', id: 'network' }, timestamp: new Date().toISOString(),
        subject: { type: 'user', id: subject_id, revision: version },
        payload: { subject_id, username: display_name.toLowerCase(), display_name, identity_version: version, kind } };
}

(async () => {
    const db = createDb({ pglite: true });
    try {
        let faulty = false, count = 0;
        const consumer = createUsernameConsumer({
            db, consumer: 'profile.names',
            readForUpdate: (t, id) => t.maybe('SELECT subject_id, identity_version FROM people WHERE subject_id = $1 AND NOT deleted FOR UPDATE', [id]),
            async save(t, p) {
                count++;
                const n = await t.exec('UPDATE people SET username=$1, display_name=$2, identity_version=$3 WHERE subject_id=$4',
                    [p.username, p.display_name, p.identity_version, p.subject_id]);
                if (faulty) throw new Error('index outbox unavailable');
                await t.exec('INSERT INTO index_work VALUES ($1, $2)', [p.subject_id, p.identity_version]);
                return n;
            },
        });
        await db.query(consumer.schema() +
            ' CREATE TABLE people (subject_id text PRIMARY KEY, identity_version int NOT NULL, username text NOT NULL, display_name text NOT NULL, deleted boolean NOT NULL DEFAULT false);' +
            ' CREATE TABLE index_work (subject_id text, generation int, PRIMARY KEY(subject_id,generation));');
        const deliver = (e, key = secret) => {
            const raw = Buffer.from(JSON.stringify({ event: e }));
            return consumer.deliver(raw, signDeliveryHeaders(raw, key), secret);
        };
        const inserted = await deliver(event(2, 'River'));
        assert.equal(inserted, 'absent', 'never insert missing people');
        await db.exec('INSERT INTO people (subject_id,identity_version,username,display_name) VALUES ($1,1,$2,$3), ($4,4,$2,$3)',
            [subject_id, 'brook', 'Brook', other]);
        const s = event(3, 'River');
        assert.equal(await deliver(s), 'applied');
        assert.equal(await deliver(s), 'duplicate');
        assert.equal(await deliver(event(2, 'Brook')), 'stale');
        assert.equal(await deliver(event(3, 'Bogus')), 'stale');
        assert.equal(count, 1);
        const invalid = [
            { ...s, source: 'chat' }, { ...s, visibility: 'public' }, { ...s, subject: { ...s.subject, id: other } },
            { ...s, subject: { ...s.subject, revision: 4 } }, { ...s, payload: { ...s.payload, history: [] } },
            { ...s, payload: { ...s.payload, display_name: 'NotRiver' } }, { ...s, version: 2 },
        ];
        for (const e of invalid) await assert.rejects(deliver(e), TypeError);
        await assert.rejects(deliver(s, 'wrong-signature-key'), TypeError);
        const change = event(4, 'RIVER', 'capitalization');
        const name = id => db.value('SELECT display_name FROM people WHERE subject_id=$1', [id]);
        faulty = true;
        await assert.rejects(deliver(change), /index outbox unavailable/);
        assert.equal(await name(subject_id), 'River');
        faulty = false;
        assert.equal(await deliver(change), 'applied', 'a failed write must not keep its inbox receipt');
        assert.equal(await name(subject_id), 'RIVER');
        assert.equal(await name(other), 'Brook', 'a reused handle on a different subject is untouched');

        const rows = { [subject_id]: { ...event(7, 'Stream').payload, subject: { type: 'user', id: subject_id } }, [other]: null };
        const identity = { resolveBatch: async ({ subjectIds }) => { assert.deepEqual(subjectIds, [subject_id, other]); return rows; } };
        assert.deepEqual(await consumer.reconcile(identity, [subject_id, subject_id, other]), { [subject_id]: 'applied', [other]: 'absent' });
        assert.deepEqual(await consumer.reconcile(identity, [subject_id, other]), { [subject_id]: 'stale', [other]: 'absent' });
        assert.equal(await deliver(event(6, 'River')), 'stale');
        assert.equal(await name(subject_id), 'Stream');
        await assert.rejects(consumer.reconcile(identity, new Array(501).fill(subject_id)), TypeError);
        rows[subject_id].subject.id = other;
        await assert.rejects(consumer.reconcile(identity, [subject_id, other]), /mismatch/);
        await db.exec('UPDATE people SET deleted=true WHERE subject_id=$1', [subject_id]);
        assert.equal(await deliver(event(8, 'Water')), 'absent');
        assert.equal(await name(subject_id), 'Stream');
        assert.deepEqual((await db.many('SELECT generation FROM index_work ORDER BY generation')).map(r => r.generation), [3, 4, 7]);
        console.log('username consumer: authenticated v2, rollback/retry, dedupe, subject guards, monotonic projection + index work, reconciliation and tombstone handling passed');
    } finally { await db.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
