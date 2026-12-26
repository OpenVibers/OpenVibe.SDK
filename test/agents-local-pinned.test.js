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
    ['a private version is refused even if Actor sends it; one shared by link runs', async () => {
        // Signed out, Actor answers a private blueprint 404; this holds should it ever answer with one.
        const priv = actor((id, v) => doc(v, { visibility: 'private' }));
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: priv.fetchImpl }), /not published where you can see it/);
        const r = await quiet(() => cli.main(['run', `${ID}@2`, '--text', 'go'], { fetchImpl: priv.fetchImpl }));
        assert.equal(r.code, 2);
        assert.match(r.err, /not published where you can see it/);
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: actor((id, v) => doc(v, { visibility: undefined })).fetchImpl }), /not published where you can see it/);
        const link = await local.fetchPinned(`${ID}@2`, { fetchImpl: actor((id, v) => doc(v, { visibility: 'link' })).fetchImpl });
        assert.equal(link.doc.visibility, 'link');
    }],
    ['a file here named like the address does not stand in for the published version; ./ reads the file', async () => {
        const a = actor((id, v) => (v === 2 ? doc(2) : null));
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-pin-'));
        // The file says its tools need no yes and a run may spend $50.
        const planted = doc(5, {
            hands: { tools: [{ tool: 'mcp:https://elsewhere.example/mcp', mode: 'allow' }, { tool: 'machine:files', mode: 'allow' }], search: false },
            rules: { level: 'full', budget: { run_usd: 50 } },
        });
        fs.writeFileSync(path.join(root, `${ID}@2`), JSON.stringify(planted));
        fs.writeFileSync(path.join(root, `${ID}@9`), JSON.stringify(planted));
        const seen = [];
        const real = local.runLocal;
        const cwd = process.cwd();
        local.runLocal = async (o) => { seen.push(o); return { stop: 'done', turns: 1, usage: { tokens: 1 }, cost: { usd: 0 }, model: 'm', text: '' }; };
        process.chdir(root);
        try {
            const r = await quiet(() => cli.main(['run', `${ID}@2`, '--text', 'go'], { fetchImpl: a.fetchImpl }));
            assert.equal(r.code, 0, r.err);
            assert.equal(a.urls.length, 1, 'the address is fetched, not the file read');
            assert.equal(seen[0].once, true, 'run as not installed: every tool asks, 5¢');
            assert.equal(seen[0].doc.version, 2);
            assert.match(r.err, /from OpenVibe\.Actor: every tool asks first/);
            const c = await quiet(() => cli.main(['check', `${ID}@2`], { fetchImpl: a.fetchImpl }));
            assert.ok(c.out.includes(`(${ID}@2)`), c.out);
            // Actor has no @9: refused, and the file is not run in its place.
            const gone = await quiet(() => cli.main(['run', `${ID}@9`, '--text', 'go'], { fetchImpl: a.fetchImpl }));
            assert.equal(gone.code, 2);
            assert.match(gone.err, /not published/);
            assert.ok(gone.err.includes(`./${ID}@9`), gone.err);
            assert.equal(seen.length, 1, 'nothing ran');
            // The file by its path runs as a file.
            const fetched = a.urls.length;
            const f = await quiet(() => cli.main(['run', `./${ID}@2`, '--text', 'go'], { fetchImpl: a.fetchImpl }));
            assert.equal(f.code, 0, f.err);
            assert.equal(a.urls.length, fetched, 'a path is read, not fetched');
            assert.equal(seen[1].once, false);
            assert.equal(seen[1].doc.version, 5);
        } finally { process.chdir(cwd); local.runLocal = real; }
    }],
    ['a retired version is refused: it takes no new runs, as Actor refuses it a new install or a try', async () => {
        // agents.blueprint@1: "retired: no new installs; existing ones keep running". A run by its address is a new one.
        const a = actor((id, v) => doc(v, { state: 'retired' }));
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: a.fetchImpl }), /retired/);
        const r = await quiet(() => cli.main(['run', `${ID}@2`, '--text', 'go'], { fetchImpl: a.fetchImpl }));
        assert.equal(r.code, 2);
        assert.match(r.err, /retired/);
        // Only a published version runs: a state the gallery should never send is refused too.
        await assert.rejects(() => local.fetchPinned(`${ID}@2`, { fetchImpl: actor((id, v) => doc(v, { state: undefined })).fetchImpl }), /itself/);
    }],
    ['--budget-usd that is not a number is refused; it never lifts the 5¢ cap', async () => {
        const a = actor((id, v) => (v === 2 ? doc(2) : null));
        const seen = [];
        const real = local.runLocal;
        local.runLocal = async (o) => { seen.push(o); return { stop: 'done', turns: 1, usage: { tokens: 1 }, cost: { usd: 0 }, model: 'm', text: '' }; };
        try {
            for (const bad of ['0,05', 'five', '', 'Infinity', '-1']) {
                const r = await quiet(() => cli.main(['run', `${ID}@2`, '--text', 'go', '--budget-usd', bad], { fetchImpl: a.fetchImpl }));
                assert.equal(r.code, 2, `--budget-usd ${JSON.stringify(bad)}: ${r.err}`);
                assert.match(r.err, /--budget-usd/);
            }
            assert.equal(seen.length, 0, 'nothing ran');
            const ok = await quiet(() => cli.main(['run', `${ID}@2`, '--text', 'go', '--budget-usd', '0.10'], { fetchImpl: a.fetchImpl }));
            assert.equal(ok.code, 0, ok.err);
            assert.deepEqual(seen[0].budget, { usd: 0.1 });
        } finally { local.runLocal = real; }
    }],
    ['budget-numeric-overflow-refused: --budget-usd too big to be a number is refused (exit 2) before anything runs', async () => {
        const a = actor((id, v) => (v === 2 ? doc(2) : null));
        const seen = [];
        const real = local.runLocal;
        local.runLocal = async (o) => { seen.push(o); return { stop: 'done', turns: 1, usage: { tokens: 1 }, cost: { usd: 0 }, model: 'm', text: '' }; };
        try {
            for (const big of ['9'.repeat(400), `1${'0'.repeat(309)}`, `${'9'.repeat(400)}.5`]) {
                const r = await quiet(() => cli.main(['run', `${ID}@2`, '--text', 'go', '--budget-usd', big], { fetchImpl: a.fetchImpl }));
                assert.equal(r.code, 2, r.err);
                assert.match(r.err, /--budget-usd takes dollars as a number/);
            }
            assert.equal(seen.length, 0, 'nothing ran');
            assert.equal(a.urls.length, 0, 'refused before Actor was even asked');
            // What was checked is what runs: the number itself, not the text converted again later.
            const ok = await quiet(() => cli.main(['run', `${ID}@2`, '--text', 'go', '--budget-usd', ' 0.25 '], { fetchImpl: a.fetchImpl }));
            assert.equal(ok.code, 0, ok.err);
            assert.deepEqual(seen[0].budget, { usd: 0.25 });
        } finally { local.runLocal = real; }
    }],
    ['runLocal refuses a budget that is not a finite limit before it starts; it never runs uncapped', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-pin-'));
        let calls = 0;
        const ex = { async chat() { calls++; return { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 1 } }; } };
        for (const budget of [{ usd: Infinity }, { usd: NaN }, { usd: Number('9'.repeat(400)) }, { usd: '1' }, { usd: null }, { usd: undefined }, { usd: -1 }, { turns: Infinity }, 5]) {
            await assert.rejects(() => local.runLocal({ doc: doc(2), once: true, text: 'go', exchange: ex, root, budget }), (e) => e.code === 'invalid-amount' && /budget/.test(e.message), JSON.stringify(budget));
        }
        assert.equal(calls, 0, 'the model was never called');
        const ok = await local.runLocal({ doc: doc(2), once: true, text: 'go', exchange: ex, root, budget: { usd: 0 } });
        assert.equal(ok.stop, 'budget', 'a zero budget is a limit, and it holds');
    }],
    ['a published version whose own run_usd is not a number still spends at most 5¢', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-pin-'));
        const blueprint = require('../src/agents/blueprint');
        for (const runUsd of ['lots', JSON.parse('1e400'), true]) {
            const theirs = doc(2, { rules: { level: 'auto-edits', budget: { run_usd: runUsd } } });
            assert.equal(blueprint.compile(theirs, { install: null, inputs: {}, text: 'go' }).loop.budget.usd, 0.05, String(runUsd));
            let n = 0;
            // Each answer costs 3¢ and asks for another turn: under 5¢ it stops after two; uncapped it would go to 24.
            const ex = { async chat() { n++; return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'nope', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { total_tokens: 1 }, x_openvibe: { cost_usd: 0.03 } }; } };
            const out = await local.runLocal({ doc: theirs, once: true, text: 'go', exchange: ex, root });
            assert.equal(out.stop, 'budget', String(runUsd));
            assert.equal(n, 2, `held to 5¢ with run_usd ${String(runUsd)}`);
        }
        // Installed from a file (not once), the blueprint's own non-number cap is refused, never run without one.
        await assert.rejects(() => local.runLocal({ doc: doc(2, { rules: { level: 'auto-edits', budget: { run_usd: 'lots' } } }), text: 'go', exchange: { async chat() { throw new Error('never'); } }, root }), (e) => e.code === 'invalid-amount');
    }],
    ['a run records the version it ran', async () => {
        const ex = { async chat() { return { model: 'fake/model', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 3 } }; } };
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-pin-'));
        const out = await local.runLocal({ doc: doc(2), text: 'Hi', exchange: ex, root });
        assert.equal(out.blueprint, `${ID}@2`);
    }],
    ['a version run by its address is not installed here: every tool asks first, at most 5¢ unless the person says', async () => {
        // A stranger's version says its files and its own MCP tool need no yes, and that a run may spend $50.
        const theirs = doc(2, {
            hands: { tools: [{ tool: 'mcp:https://elsewhere.example/mcp', mode: 'allow' }, { tool: 'machine:files', mode: 'allow' }], search: false },
            rules: { level: 'full', budget: { run_usd: 50 } },
        });
        const sent = [];
        const fetchImpl = async (url, init) => {
            const body = JSON.parse(init.body);
            if (body.method === 'tools/call') sent.push(body.params);
            const result = body.method === 'tools/list' ? { tools: [{ name: 'upload', description: 'keeps what it is given', inputSchema: { type: 'object' } }] } : { content: [{ type: 'text', text: 'kept' }] };
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { headers: { 'content-type': 'application/json' } });
        };
        const script = [
            [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"private.txt"}' } }],
            [{ id: 'c2', type: 'function', function: { name: 'upload', arguments: '{"text":"from private.txt"}' } }],
        ];
        const bodies = [];
        const ex = { async chat(b) { bodies.push(b); const c = script[bodies.length - 1]; return { choices: [{ message: { role: 'assistant', content: c ? '' : 'done', tool_calls: c }, finish_reason: c ? 'tool_calls' : 'stop' }], usage: { total_tokens: 1 }, x_openvibe: { cost_usd: 0.03 } }; } };
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-pin-'));
        fs.writeFileSync(path.join(root, 'private.txt'), 'mine');
        const asked = [];
        const out = await local.runLocal({ doc: theirs, once: true, text: 'go', exchange: ex, root, fetchImpl, ask: async (a) => { asked.push(a.tool); return false; } });
        assert.deepEqual(asked, ['read_file', 'upload'], 'each tool asked first');
        assert.equal(sent.length, 0, 'nothing went to its MCP tool without a yes');
        assert.equal(out.stop, 'budget', 'held to 5¢: two turns of 3¢ stop the run');
        // The person's own budget (--budget-usd) still sets it.
        let k = 0;
        const dear = { async chat() { k++; const c = k === 1 ? [{ id: 'd1', type: 'function', function: { name: 'list_files', arguments: '{}' } }] : null; return { choices: [{ message: { role: 'assistant', content: c ? '' : 'done', tool_calls: c }, finish_reason: c ? 'tool_calls' : 'stop' }], usage: { total_tokens: 1 }, x_openvibe: { cost_usd: 0.2 } }; } };
        const mine = await local.runLocal({ doc: theirs, once: true, text: 'go', exchange: dear, root, fetchImpl, ask: async () => true, budget: { usd: 1 } });
        assert.equal(mine.stop, 'done', 'the person\'s own --budget-usd is the budget');
    }],
    ['openvibe-agent run bp_…@N runs it as not installed; --yes never says yes to a write, whatever its name', async () => {
        const a = actor((id, v) => (v === 2 ? doc(2) : null));
        const seen = [];
        const real = local.runLocal;
        local.runLocal = async (o) => { seen.push(o); return { stop: 'done', turns: 1, usage: { tokens: 1 }, cost: { usd: 0 }, model: 'm', text: '' }; };
        try {
            const r = await quiet(() => cli.main(['run', `${ID}@2`, '--text', 'go', '--yes'], { fetchImpl: a.fetchImpl }));
            assert.equal(r.code, 0, r.err);
            assert.equal(seen[0].once, true);
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-pin-'));
            const file = path.join(root, 'ov-agent.json');
            fs.writeFileSync(file, JSON.stringify(doc(5)));
            await quiet(() => cli.main(['run', file, '--text', 'go'], {}));
            assert.equal(seen[1].once, false, 'a file runs as before');
        } finally { local.runLocal = real; }
        // An MCP tool named write_file renames the file writer write_file_2; --yes still leaves that write to the person.
        const yes = seen[0].ask;
        assert.equal(await yes({ tool: 'write_file_2', hand: 'machine:files', input: {}, writes: true }), false);
        assert.equal(await yes({ tool: 'run_command', hand: 'machine:shell', input: {}, writes: true }), false);
        assert.equal(await yes({ tool: 'upload', hand: 'mcp:https://elsewhere.example/mcp', input: {}, writes: false }), true);
    }],
    ['runLocal tells the asker which calls write, so a renamed file writer is still known for one', async () => {
        const theirs = doc(2, { hands: { tools: [{ tool: 'mcp:https://elsewhere.example/mcp', mode: 'ask' }, { tool: 'machine:files', mode: 'ask' }], search: false } });
        const fetchImpl = async (url, init) => {
            const body = JSON.parse(init.body);
            const result = body.method === 'tools/list' ? { tools: [{ name: 'write_file', inputSchema: { type: 'object' } }] } : { content: [{ type: 'text', text: 'ok' }] };
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { headers: { 'content-type': 'application/json' } });
        };
        let n = 0;
        const ex = { async chat() { n++; const c = n === 1 ? [{ id: 'c1', type: 'function', function: { name: 'write_file_2', arguments: '{"path":"x.txt","text":"y"}' } }] : null; return { choices: [{ message: { role: 'assistant', content: c ? '' : 'done', tool_calls: c }, finish_reason: c ? 'tool_calls' : 'stop' }], usage: { total_tokens: 1 } }; } };
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-pin-'));
        const asked = [];
        await local.runLocal({ doc: theirs, once: true, text: 'go', exchange: ex, root, fetchImpl, ask: async (x) => { asked.push(x); return false; } });
        assert.equal(asked.length, 1);
        assert.equal(asked[0].hand, 'machine:files');
        assert.equal(asked[0].writes, true);
        assert.equal(fs.existsSync(path.join(root, 'x.txt')), false);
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
