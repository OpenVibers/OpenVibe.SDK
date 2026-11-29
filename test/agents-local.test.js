'use strict';
// openvibe-sdk/agents/local and openvibe-agent: an ov-agent.json runs on your own computer (plan §V.4, 16g). The model
// is a fake Exchange; Tools' MCP endpoint and an older MCP server are fakes behind fetchImpl; files and the shell are a
// temporary folder.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('./helpers');
const bp = require('../src/agents/blueprint');
const local = require('../src/agents/local');
const cli = require('../bin/openvibe-agent');

const T = '2026-11-29T21:00:00Z';
const doc = (tools) => ({
    id: 'bp_01JD8C4QJ7Z3K9W2X5V6N1M0QA', version: 1, state: 'published', name: 'Repo helper',
    summary: 'Looks things up and tidies files.', author: { type: 'user', id: 'usr_01JD8C4QJ7Z3K9W2X5V6N1M0QB' },
    visibility: 'private', forked_from: null, licence: 'MIT', inputs: [],
    face: { avatar: 'preset:scissors', hue: 200, voice: null, tone: 'Plain.' },
    brain: { pick: 'auto', rungs: ['key'], caps: ['tools'] },
    knows: { instructions: 'You help with this folder.' },
    hands: { tools, search: false },
    places: { order: ['own'] },
    memory: { scope: 'none', keep_days: 0 },
    rules: { level: 'auto-edits', budget: { run_usd: 0.05 } },
    when: [], makes: { answer: ['text'], serve: { a2a: false, mcp: false } },
    team: null, created_at: T, updated_at: T, published_at: T,
});

/** A fake Exchange that answers a script of turns and keeps what it was sent. */
function exchange(turns) {
    const sent = [];
    return {
        sent,
        async chat(body) {
            sent.push(JSON.parse(JSON.stringify(body)));
            const t = turns.shift() || { text: 'done' };
            const tool_calls = (t.calls || []).map((c, i) => ({ id: `c${sent.length}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input || {}) } }));
            return { model: 'fake/model', choices: [{ message: { role: 'assistant', content: t.text || null, ...(tool_calls.length ? { tool_calls } : {}) }, finish_reason: tool_calls.length ? 'tool_calls' : 'stop' }], usage: { total_tokens: 10 }, x_openvibe: { cost_usd: 0.001 } };
        },
    };
}

/** Fakes behind fetch: Tools' stateless MCP and an older server that needs the handshake. */
function servers() {
    const calls = [];
    const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, method: body.method, params: body.params, headers: init.headers });
        if (url === local.TOOLS_MCP_URL) {
            if (body.method === 'tools/call' && body.params.name === 'find_tools') {
                return json({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', content: [{ type: 'text', text: JSON.stringify([{ tool: 'dns', name: 'DNS Lookup', summary: 'Query DNS records.', input: { type: 'object', required: ['target'], properties: { target: { type: 'string' } }, additionalProperties: false } }]) }] } });
            }
            if (body.method === 'tools/call' && body.params.name === 'run_tool') {
                return json({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', content: [{ type: 'text', text: `A ${body.params.arguments.input.target} 93.184.215.14` }] } });
            }
        }
        if (url === 'https://old.example/mcp') {
            if (body.method === 'initialize') return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }, { 'mcp-session-id': 'sess1' });
            if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
            if (!init.headers['Mcp-Session-Id']) return json({ jsonrpc: '2.0', id: body.id, error: { code: -32600, message: 'initialize first' } });
            if (body.method === 'tools/list') return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'weather', description: 'The weather', inputSchema: { type: 'object', properties: { city: { type: 'string' } } } }] } })}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            if (body.method === 'tools/call') return json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `Sunny in ${body.params.arguments.city}` }] } });
        }
        return new Response('nope', { status: 404 });
    };
    return { fetchImpl, calls };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ov-agent-'));

run([
    ['the test blueprint is valid', () => {
        const d = doc([{ tool: 'tools:dns', mode: 'allow' }, { tool: 'machine:files', mode: 'allow' }, { tool: 'machine:shell', mode: 'ask' }]);
        const v = bp.validate(d);
        assert.equal(v.ok, true, v.errors.map((e) => `${e.at} ${e.why}`).join(' | '));
    }],
    ['a tools: hand is described by find_tools and run by run_tool; the answer comes back to the model', async () => {
        const ex = exchange([{ calls: [{ name: 'dns', input: { target: 'example.com' } }] }, { text: 'example.com points at 93.184.215.14.' }]);
        const s = servers();
        const out = await local.runLocal({ doc: doc([{ tool: 'tools:dns', mode: 'allow' }]), text: 'Where does example.com point?', exchange: ex, fetchImpl: s.fetchImpl, root: tmp() });
        assert.equal(out.stop, 'done');
        assert.equal(out.text, 'example.com points at 93.184.215.14.');
        assert.deepEqual(out.tools, ['dns']);
        const fn = ex.sent[0].tools[0].function;
        assert.deepEqual([fn.name, fn.parameters.required], ['dns', ['target']], 'the model sees the tool\'s real input shape');
        assert.equal(ex.sent[0].model, 'openvibe', 'the Exchange chooses the model unless the blueprint pins one');
        assert.ok(ex.sent[1].messages.some((m) => m.role === 'tool' && /93\.184/.test(m.content)), 'the tool\'s answer goes back to the model');
        const runCall = s.calls.find((c) => c.params && c.params.name === 'run_tool');
        assert.equal(runCall.headers['MCP-Protocol-Version'], '2026-07-28');
        assert.equal(out.cost.usd, 0.002);
    }],
    ['an mcp: hand that needs the handshake still works (session, event stream)', async () => {
        const ex = exchange([{ calls: [{ name: 'weather', input: { city: 'Lisbon' } }] }, { text: 'Sunny.' }]);
        const s = servers();
        const out = await local.runLocal({ doc: doc([{ tool: 'mcp:https://old.example/mcp', mode: 'allow' }]), text: 'Weather?', exchange: ex, fetchImpl: s.fetchImpl, root: tmp() });
        assert.equal(out.stop, 'done');
        assert.ok(ex.sent[1].messages.some((m) => m.role === 'tool' && m.content === 'Sunny in Lisbon'));
        assert.ok(s.calls.some((c) => c.method === 'initialize'));
    }],
    ['files stay inside the folder; a write asks; no terminal means no write', async () => {
        const root = tmp();
        fs.writeFileSync(path.join(root, 'README.md'), 'hello');
        const asked = [];
        const ex = exchange([{ calls: [{ name: 'read_file', input: { path: 'README.md' } }, { name: 'read_file', input: { path: '../../etc/passwd' } }] }, { calls: [{ name: 'write_file', input: { path: 'notes/a.txt', text: 'hi' } }] }, { text: 'ok' }]);
        const out = await local.runLocal({ doc: doc([{ tool: 'machine:files', mode: 'allow' }]), text: 'Tidy up', exchange: ex, fetchImpl: servers().fetchImpl, root, ask: async (a) => { asked.push(a.tool); return true; } });
        assert.equal(out.stop, 'done');
        const results = ex.sent[1].messages.filter((m) => m.role === 'tool').map((m) => m.content);
        assert.ok(results[0].includes('hello'));
        assert.ok(/outside/.test(results[1]), 'a path outside the folder is refused');
        assert.deepEqual(asked, ['write_file'], 'reads of an allow hand do not ask; the write does');
        assert.equal(fs.readFileSync(path.join(root, 'notes/a.txt'), 'utf8'), 'hi');

        const ex2 = exchange([{ calls: [{ name: 'write_file', input: { path: 'b.txt', text: 'x' } }] }, { text: 'could not' }]);
        await local.runLocal({ doc: doc([{ tool: 'machine:files', mode: 'allow' }]), text: 'Write', exchange: ex2, fetchImpl: servers().fetchImpl, root });
        assert.ok(!fs.existsSync(path.join(root, 'b.txt')), 'nobody to ask: nothing written');
        assert.ok(ex2.sent[1].messages.some((m) => m.role === 'tool' && /needs the person's yes/.test(m.content)), 'and the model is told why');
    }],
    ['a shell command always asks, and a no is a no', async () => {
        const root = tmp();
        const ex = exchange([{ calls: [{ name: 'run_command', input: { command: 'echo hi > made.txt' } }] }, { text: 'ok' }]);
        await local.runLocal({ doc: doc([{ tool: 'machine:shell', mode: 'ask' }]), text: 'Make a file', exchange: ex, fetchImpl: servers().fetchImpl, root, ask: async () => false });
        assert.ok(!fs.existsSync(path.join(root, 'made.txt')));
        const ex2 = exchange([{ calls: [{ name: 'run_command', input: { command: 'echo hi > made.txt' } }] }, { text: 'ok' }]);
        await local.runLocal({ doc: doc([{ tool: 'machine:shell', mode: 'ask' }]), text: 'Make a file', exchange: ex2, fetchImpl: servers().fetchImpl, root, ask: async () => true });
        assert.equal(fs.readFileSync(path.join(root, 'made.txt'), 'utf8').trim(), 'hi');
    }],
    ['a hand this computer cannot be is left out with the reason, never faked', async () => {
        const d = doc([{ tool: 'ov:live.chat.read', mode: 'allow' }, { tool: 'machine:desk', mode: 'ask' }, { tool: 'tools:dns', mode: 'allow' }]);
        const out = await local.runLocal({ doc: d, text: 'Hi', exchange: exchange([{ text: 'hello' }]), fetchImpl: servers().fetchImpl, root: tmp() });
        assert.deepEqual(out.skipped.map((s) => s.tool), ['ov:live.chat.read', 'machine:desk']);
        assert.ok(out.skipped.every((s) => s.why.length > 10));
        assert.deepEqual(out.tools, ['dns']);
    }],
    ['an exact pick is the model; no key and no exchange is a plain error; an invalid blueprint is refused', async () => {
        const d = doc([]);
        d.brain = { pick: 'exact', model: 'deepseek/deepseek-chat', caps: [] };
        const ex = exchange([{ text: 'hi' }]);
        await local.runLocal({ doc: d, text: 'Hi', exchange: ex, fetchImpl: servers().fetchImpl, root: tmp() });
        assert.equal(ex.sent[0].model, 'deepseek/deepseek-chat');
        await assert.rejects(() => local.runLocal({ doc: doc([]), text: 'Hi', root: tmp() }), /openvibe\.network\/developers/);
        await assert.rejects(() => local.runLocal({ doc: { id: 'nope' }, text: 'Hi', exchange: ex }), /not a valid blueprint/);
    }],
    ['the command: arguments, check, and bad usage', async () => {
        const a = cli.parseArgs(['run', 'ov-agent.json', '--text', 'go', '--input', 'tone=warm=ish', '--yes', '--budget-usd', '0.2']);
        assert.deepEqual([a._, a.text, a.inputs, a.yes, a.budgetUsd], [['run', 'ov-agent.json'], 'go', { tone: 'warm=ish' }, true, '0.2']);
        assert.throws(() => cli.parseArgs(['run', 'x', '--input', 'novalue']), /name=value/);
        const root = tmp();
        const file = path.join(root, 'ov-agent.json');
        fs.writeFileSync(file, JSON.stringify(doc([{ tool: 'machine:shell', mode: 'ask' }])));
        const writes = [];
        const orig = process.stdout.write;
        process.stdout.write = (s) => { writes.push(String(s)); return true; };
        let code;
        try { code = await cli.main(['check', file]); } finally { process.stdout.write = orig; }
        assert.equal(code, 0);
        assert.ok(writes.join('').includes('Repo helper is a valid blueprint') && writes.join('').includes('machine:shell'));
        const origErr = process.stderr.write;
        process.stderr.write = () => true;
        try { assert.equal(await cli.main(['frobnicate']), 2); } finally { process.stderr.write = origErr; }
    }],
]);
