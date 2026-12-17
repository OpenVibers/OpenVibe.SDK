'use strict';
const assert = require('node:assert/strict');
const { createClient } = require('../src/core');
const { createUsernameClient, profilePath, normalizeUsername, displayUsername } = require('../src/usernames');
const { createIdentityClient } = require('../src/identity');
const { claimsToUser } = require('../src/sso');
const { createUserCardClient } = require('../src/user-card');
const { createChatClient } = require('../src/chat');
const { delegatedClaims } = require('../src/auth/delegated');
const { run } = require('./helpers');
const subject_id = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const other = subject_id.slice(0, -1) + 'W';
const guard = { subject_id, identity_version: 8, idempotency_key: 'u:confirm_8' };
const policy = { min_length: 3, max_length: 24, cooldown_days: 30, reservation_days: 90, recovery_days: 14 };
const status = { username: 'river', display_name: 'River', subject_id, identity_version: 9, next_change_at: null,
    policy, enabled: true, can_change: true, server_now: '2026-12-17T00:00:00.000Z', recovery: null,
    reservations: [{ username: 'brook', expires_at: null }] };
const resolution = { current: 'river', display_name: 'River', subject_id, identity_version: 9, network_id: 17, renamed: true };

function stub(data, code = 200) {
    const calls = [];
    const client = createClient({ network: 'https://network.example', token: 'test-only', credentials: 'include', autoDiscover: false,
        fetch: async (url, options) => {
            calls.push({ url, ...options, headers: new Headers(options.headers) });
            return new Response(JSON.stringify(data), { status: code, headers: { 'Content-Type': 'application/json' } });
        } });
    return { calls, api: createUsernameClient(client) };
}

run([
    ['shared spelling, bounded syntax and stable URLs', async () => {
        const names = ['New_NAME', 'two words', 'Kevin', 'x'.repeat(25), 'TEST ', 'Joe\n', '\u200BMike', 'a.b', 'abc_', 'AB', ['Foo'], null];
        const expected = ['new_name', null, null, null, null, null, null, null, 'abc_', null, null, null];
        assert.deepEqual(names.map(n => normalizeUsername(n)), expected);
        assert.equal(normalizeUsername('Joe', { ...policy, min_length: 4 }), null);
        assert.equal(normalizeUsername('Jo', { ...policy, min_length: 2 }), null);
        const installed = require('openvibe-contracts').usernames;
        if (installed) assert.deepEqual(names.map(n => installed.normalizeUsername(n)), expected);
        assert.equal(displayUsername('kevin', 'Kevin'), 'kevin');
        assert.equal(displayUsername('river', 'NewName'), 'river');
        assert.equal(displayUsername('river', 'RivER'), 'RivER');
        assert.equal(profilePath({ username: 'River' }), '/@river');
        assert.equal(profilePath({ subject_id, username: 'River' }), '/u/' + subject_id);
        assert.throws(() => profilePath({ subject_id: 'bad', username: 'River' }), TypeError);
        assert.equal((await import('../esm/usernames.mjs')).createUsernameClient, createUsernameClient);
        assert.equal(require('..').usernames.createUsernameClient, createUsernameClient);
        assert.equal(typeof (await import('../browser/openvibe-sdk.mjs')).usernames.createUsernameClient, 'function');
    }],
    ['anonymous resolution never forwards legacy history, cookies or bearer; aliases may expire or be reassigned', async () => {
        const { calls, api } = stub({ ...resolution, previous_names: ['private'] });
        assert.deepEqual(await api.resolve('BrOok'), resolution);
        assert.equal(calls[0].url, 'https://network.example/api/v1/users/names/brook');
        assert.equal(calls[0].headers.has('authorization'), false);
        assert.equal(calls[0].credentials, 'omit');
        assert.equal(await stub({}, 404).api.resolve('Brook'), null);
        const reassigned = { ...resolution, current: 'brook', display_name: 'Brook', subject_id: other, renamed: false };
        assert.equal((await stub(reassigned).api.resolve('brook')).subject_id, other);
        for (const invalid of [{ current: 'river' }, { ...resolution, display_name: 'Other' }, { ...resolution, renamed: false }]) {
            await assert.rejects(stub(invalid).api.resolve('brook'), { code: 'sdk.bad_response' });
        }
        await assert.rejects(stub({}, 503).api.resolve('brook'), { status: 503 });
        const p = stub(policy);
        assert.deepEqual(await p.api.policy(), policy);
        assert.equal(p.calls[0].credentials, 'omit');
    }],
    ['status, availability and writes: preserve spelling, pin account + generation, retry only explicitly', async () => {
        const { calls, api } = stub({ ...status, private_internal_field: true });
        assert.deepEqual(await api.status(), status);
        const check = stub({ available: true, kind: 'capitalization', owner: other });
        assert.deepEqual(await check.api.availability('RivEr'), { available: true, kind: 'capitalization' });
        assert.ok(check.calls[0].url.endsWith('/api/auth/username/availability?username=RivEr'));
        const change = { ...guard, username: 'River', confirm: true };
        assert.deepEqual(await api.change(change), status);
        await api.change({ ...guard, username: 'RIVER' });
        await api.recover({ ...guard, confirm: true });
        assert.equal(calls.length, 4);
        assert.deepEqual(JSON.parse(calls[1].body), change);
        assert.deepEqual(JSON.parse(calls[2].body), { ...guard, username: 'RIVER' });
        assert.deepEqual(JSON.parse(calls[3].body), { ...guard, confirm: true });
        assert.ok(calls[3].url.endsWith('/api/auth/username/recover'));
        for (const c of calls) {
            assert.equal(c.headers.get('authorization'), 'Bearer test-only');
            assert.equal(c.headers.has('idempotency-key'), false);
            assert.equal(c.credentials, 'same-origin');
        }
        for (const patch of [{ username: 'King' }, { display_name: 'Admin' }, { subject_id: '' }, { confirm: false },
            { idempotency_key: 'bad' }, { identity_version: 0 }, { identity_version: 1.5 }]) {
            assert.throws(() => api.change({ ...change, ...patch }), TypeError);
        }
        assert.throws(() => api.recover(guard), TypeError);
        assert.throws(() => api.recover(change), TypeError);
        assert.throws(() => api.availability('New Name'), TypeError);
        assert.equal(calls.length, 4);
        await assert.rejects(stub({ ...status, subject_id: other }).api.change(change), { code: 'sdk.bad_response' });
        await assert.rejects(stub({ ...status, identity_version: 5 }).api.change(change), { code: 'sdk.bad_response' });
        const down = stub({}, 503);
        await assert.rejects(down.api.change(change), { status: 503 });
        assert.equal(down.calls.length, 1);
        assert.equal((await stub({ ...status, replayed: true }).api.change(change)).replayed, true);
    }],
    ['projection and SSO cannot promote an unrelated display label into the UI', async () => {
        const row = { subject: { type: 'user', id: subject_id }, subject_id, username: 'river', display_name: 'Administrator' };
        assert.equal(claimsToUser(row).display_name, 'river');
        const delegated = delegatedClaims({ user: row, by: 'svc:actor', services: ['chat'] });
        assert.equal(delegated.display_name, 'river');
        assert.equal(delegated.subject_id, subject_id);
        assert.equal((await createUserCardClient({ json: async () => row }).get('River')).display_name, 'river');
        const client = createIdentityClient({ json: async req => req.json ? { results: { [subject_id]: row } } : row });
        assert.equal((await client.resolve({ subjectId: subject_id })).display_name, 'river');
        assert.equal((await client.resolveBatch({ subjectIds: [subject_id] }))[subject_id].display_name, 'river');
        await assert.rejects(client.resolve({ subjectId: other }), { code: 'sdk.bad_response' });
        await assert.rejects(client.resolveBatch({ subjectIds: [other] }), { code: 'sdk.bad_response' });
        assert.equal(row.display_name, 'Administrator', 'leave signed claims untouched');
    }],
    ['Chat uses a distinct subject-only selector; no username or mixed-selector fallback', async () => {
        const calls = [];
        const dm = createChatClient({ json: async opts => calls.push(opts) }).dms;
        await dm.createForSubjects([subject_id, other, other], { name: 'Friends' });
        assert.deepEqual(calls[0].json, { subject_ids: [subject_id, other], name: 'Friends' });
        assert.equal(calls[0].path, '/api/dm/conversations');
        for (const list of [[], ['River'], [subject_id, 'bad']]) assert.throws(() => dm.createForSubjects(list), TypeError);
        assert.throws(() => dm.createForSubjects([subject_id], { usernames: ['river'] }), TypeError);
        assert.equal(calls.length, 1);
    }],
]);
