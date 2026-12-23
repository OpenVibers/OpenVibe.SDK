'use strict';
// openvibe-agent run bp_x@N: a published version runs on your own computer by its address, exactly that version, read
// from OpenVibe.Actor's signed-out gallery (plan 254). Actor is a fake behind fetchImpl; the model is a fake Exchange.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('./helpers');
const local = require('../src/agents/local');
const cli = require('../bin/openvibe-agent');

const T = '2026-12-22T18:00:00Z';
const ID = 'bp_01JD8C4QJ7Z3K9W2X5V6N1M0QA';
const doc = (version, extra = {}) => ({
    id: ID, version, state: 'published', name: 'Repo helper',
    summary: 'Looks things up and tidies files.', author: { type: 'user', id: 'usr_01JD8C4QJ7Z3K9W2X5V6N1M0QB' },
    visibility: 'public', forked_from: null, licence: 'MIT', inputs: [],
    face: { avatar: 'preset:scissors', hue: 200, voice: null, tone: 'Plain.' },
    brain: { pick: 'auto', rungs: ['key'], caps: ['tools'] },
    knows: { instructions: `You are version ${version}.` },
    hands: { tools: [{ tool: 'machine:shell', mode: 'ask' }], search: false },
    places: { order: ['own'] },
    memory: { scope: 'none', keep_days: 0 },
    rules: { level: 'auto-edits', budget: { run_usd: 0.05 } },
    when: [], makes: { answer: ['text'], serve: { a2a: false, mcp: false } },
    team: null, created_at: T, updated_at: T, published_at: T,
    ...extra,
});

/** A fake Actor gallery: GET /api/v1/gallery/:id?version=N answers `answer(version)`; keeps the URLs it was asked. */
function actor(answer) {
    const urls = [];
    const fetchImpl = async (url) => {
        urls.push(String(url));
        const u = new URL(url);
        const m = /^\/api\/v1\/gallery\/([^/]+)$/.exec(u.pathname);
        const got = m ? answer(decodeURIComponent(m[1]), Number(u.searchParams.get('version'))) : null;
        if (!got) return new Response(JSON.stringify({ code: 'actor.blueprint.not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
        return new Response(JSON.stringify({ id: got.id, name: got.name, blueprint: got }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    return { fetchImpl, urls };
}

const quiet = async (fn) => {
    const out = [];
    const err = [];
    const o = process.stdout.write;
    const e = process.stderr.write;
    process.stdout.write = (s) => { out.push(String(s)); return true; };
    process.stderr.write = (s) => { err.push(String(s)); return true; };
    try { return { code: await fn(), out: out.join(''), err: err.join('') }; } finally { process.stdout.write = o; process.stderr.write = e; }
};

run([
    ['fetchPinned reads exactly that version from Actor\'s gallery', async () => {
        const a = actor((id, v) => (id === ID && v >= 1 && v <= 3 ? doc(v) : null));
        const got = await local.fetchPinned(`${ID}@2`, { fetchImpl: a.fetchImpl });
        assert.deepEqual(a.urls, [`https://openvibe.actor/api/v1/gallery/${ID}?version=2`]);
        assert.equal(got.doc.version, 2);
        assert.equal(got.doc.knows.instructions, 'You are version 2.');
        assert.ok(got.asks.some((x) => x.ask), 'the asks come with it');
        await local.fetchPinned(`${ID}@1`, { fetchImpl: a.fetchImpl, actorUrl: 'http://127.0.0.1:9/' });
        assert.equal(a.urls[1], `http://127.0.0.1:9/api/v1/gallery/${ID}?version=1`);
    }],
    ['an address without a version, or not an address, is refused before anything is fetched', async () => {
        const a = actor(() => doc(1));
        await assert.rejects(() => local.fetchPinned(ID, { fetchImpl: a.fetchImpl }), new RegExp(`pin a version: ${ID}@1`));
        await assert.rejects(() => local.fetchPinned(`${ID}@0`, { fetchImpl: a.fetchImpl }), /not a blueprint version/);
        await assert.rejects(() => local.fetchPinned('bp_x@1', { fetchImpl: a.fetchImpl }), /not a blueprint version/);
        assert.equal(a.urls.length, 0);
    }],
    ['an answer that is not that version, a draft, or a private one is refused', async () => {
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: actor(() => doc(3)).fetchImpl }), /did not answer with .*@2 itself/);
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: actor(() => ({ ...doc(2), id: 'bp_someone_else' })).fetchImpl }), /itself/);
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: actor(() => doc(2, { state: 'draft' })).fetchImpl }), /itself/);
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: actor(() => null).fetchImpl }), /not published where you can see it/);
        const down = async () => new Response('busy', { status: 503 });
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: down }), /answered 503/);
        const offline = async () => { throw new Error('ENOTFOUND'); };
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: offline }), /could not reach OpenVibe.Actor/);
    }],
    ['a run records the version it ran', async () => {
        const ex = { async chat() { return { model: 'fake/model', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 3 } }; } };
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-pin-'));
        const out = await local.runLocal({ doc: doc(2), text: 'Hi', exchange: ex, root });
        assert.equal(out.blueprint, `${ID}@2`);
    }],
    ['openvibe-agent check bp_…@N reads that version; a bare bp_… is refused; a file still wins', async () => {
        const a = actor((id, v) => (v === 2 ? doc(2) : v === 3 ? doc(3) : null));
        const ok = await quiet(() => cli.main(['check', `${ID}@2`], { fetchImpl: a.fetchImpl }));
        assert.equal(ok.code, 0);
        assert.ok(ok.out.includes(`Repo helper is a valid blueprint (${ID}@2)`) && ok.out.includes('machine:shell'), ok.out);
        const bare = await quiet(() => cli.main(['run', ID, '--text', 'go'], { fetchImpl: a.fetchImpl }));
        assert.equal(bare.code, 2);
        assert.match(bare.err, /pin a version/);
        const gone = await quiet(() => cli.main(['check', `${ID}@9`], { fetchImpl: a.fetchImpl }));
        assert.equal(gone.code, 2);
        assert.match(gone.err, /not published/);
        assert.equal(a.urls.length, 2);
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-pin-'));
        const file = path.join(root, 'ov-agent.json');
        fs.writeFileSync(file, JSON.stringify(doc(5)));
        const fromFile = await quiet(() => cli.main(['check', file], { fetchImpl: a.fetchImpl }));
        assert.equal(fromFile.code, 0);
        assert.ok(fromFile.out.includes(`(${ID}@5)`));
        assert.equal(a.urls.length, 2, 'a file is read, not fetched');
    }],
]);
