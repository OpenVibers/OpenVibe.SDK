'use strict';
/**
 * openvibe-sdk/agents/local — run an agent blueprint (agents.blueprint@1, an `ov-agent.json` in any repository) on your
 * own machine with the same engine OpenVibe runs it on (plan §V.4, item 16g): blueprint.compile, then agents/loop.
 *
 * The model comes through OpenVibe.Exchange with your developer key: any model the Exchange routes ("openvibe", its
 * own choice), or the blueprint's exact pick when it names one, or the one you pass. The tools come from where they
 * live:
 *
 *   tools:<id>       OpenVibe.Tools' MCP endpoint (run_tool), described to the model with find_tools' input schema
 *   mcp:https://…    that MCP server's own tools (tools/list and tools/call; the 2026-07-28 form, else the handshake)
 *   machine:files    list, read and write files under the folder it runs in (nothing outside it)
 *   machine:shell    one command in that folder
 *
 * A hand this machine cannot be (ov:, connect:, robot:, harness:, agent:, machine:desk|browser|screen) is listed in
 * `skipped` with the reason, never faked. A tool the blueprint marks `ask` asks before every call, and so do a shell
 * command and a file write whatever the blueprint says; with no `ask` (no terminal) those calls are refused and the
 * model is told why.
 *
 *   const { runLocal } = require('openvibe-sdk/agents/local');
 *   const out = await runLocal({ doc, inputs: { city: 'Lisbon' }, text: 'Plan my Saturday', developerKey, ask, log });
 *   // → { stop, text, turns, usage: { tokens }, cost: { usd }, model, blueprint: 'bp_…@N', tools, skipped }
 *
 * A published version runs by its address: fetchPinned('bp_x@3') reads exactly that frozen version from
 * OpenVibe.Actor's signed-out gallery (a public or link-shared one; a private one or a draft is not found) and refuses
 * an answer that is not that id at that version, published (a retired version takes no new runs). `openvibe-agent run bp_x@3` does this; a bare bp_x is refused, so
 * what runs on your machine never changes under you. Someone else's version is not installed here, so it runs as a
 * version run once (blueprint.compile's rule): runLocal({ doc, once: true }) asks first for every tool and spends at
 * most 5¢ unless the person gives a budget themselves.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const blueprint = require('./blueprint');
const { runLoop } = require('./loop');
const mcp = require('../mcp');

const TOOLS_MCP_URL = 'https://openvibe.tools/mcp';
const ACTOR_URL = 'https://openvibe.actor';
const PINNED_TIMEOUT_MS = 15_000;
const CLIENT = { name: 'openvibe-agent', version: '1' };
const DEFAULT_BUDGET = { usd: 0.5, turns: 24 };
const READ_LIMIT = 200_000;
const SHELL_TIMEOUT_MS = 120_000;
const SHELL_OUTPUT_LIMIT = 20_000;
const fnName = (s) => String(s).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'tool';
const ANY_INPUT = { type: 'object', additionalProperties: true };

/** The JSON-RPC result of one answer (JSON, or the last data line of an event stream). */
async function rpcResult(res) {
    const type = String(res.headers.get('content-type') || '');
    const raw = await res.text();
    let msg = null;
    if (type.includes('text/event-stream')) {
        const lines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:'));
        for (const l of lines) { try { const m = JSON.parse(l.slice(5).trim()); if (m && (m.result !== undefined || m.error)) msg = m; } catch { /* a keep-alive */ } }
    } else { try { msg = JSON.parse(raw); } catch { /* below */ } }
    if (!res.ok && !(msg && msg.error)) throw new Error(`MCP answered ${res.status}`);
    if (!msg) throw new Error('MCP answered something that is not JSON-RPC');
    if (msg.error) throw Object.assign(new Error(String(msg.error.message || 'MCP error')), { code: msg.error.code });
    return msg.result;
}

/** A small MCP client: the stateless 2026-07-28 form first, the initialize handshake when the server needs it. */
function createMcpClient(url, { fetchImpl = globalThis.fetch, token = null } = {}) {
    let id = 0;
    let legacy = null; // { session, version } once the handshake was needed
    const auth = token ? { Authorization: `Bearer ${token}` } : {};
    async function modern(method, params) {
        const { headers, body } = mcp.modernRequest({ id: ++id, method, params, clientInfo: CLIENT });
        return rpcResult(await fetchImpl(url, { method: 'POST', headers: { ...headers, ...auth }, body: JSON.stringify(body) }));
    }
    async function handshake() {
        const post = async (body, session) => fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...auth, ...(session ? { 'Mcp-Session-Id': session } : {}) }, body: JSON.stringify(body) });
        const res = await post({ jsonrpc: '2.0', id: ++id, method: 'initialize', params: { protocolVersion: mcp.DEFAULT_LEGACY, capabilities: {}, clientInfo: CLIENT } });
        const session = res.headers.get('mcp-session-id');
        const result = await rpcResult(res);
        legacy = { session, version: (result && result.protocolVersion) || mcp.DEFAULT_LEGACY, post };
        await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session).catch(() => null);
    }
    async function call(method, params = {}) {
        if (!legacy) {
            try { return await modern(method, params); } catch (err) {
                if (!/initiali[sz]e|session|-32600|-32601|400|406/i.test(`${err.message} ${err.code}`)) throw err;
                await handshake();
            }
        }
        const res = await legacy.post({ jsonrpc: '2.0', id: ++id, method, params }, legacy.session);
        return rpcResult(res);
    }
    return {
        async list() { const r = await call('tools/list', {}); return Array.isArray(r && r.tools) ? r.tools : []; },
        async call(name, args) { return call('tools/call', { name, arguments: args || {} }); },
    };
}

/** An MCP tools/call result as the text and the error flag the model reads. */
function mcpText(result) {
    const parts = Array.isArray(result && result.content) ? result.content : [];
    const text = parts.map((p) => (p && p.type === 'text' ? p.text : p && p.type ? `[${p.type}]` : '')).filter(Boolean).join('\n');
    const out = text || (result && result.structuredContent ? JSON.stringify(result.structuredContent) : JSON.stringify(result || null));
    return { result: out, is_error: !!(result && result.isError) };
}

/** Where a path inside `root` is, or null for anything outside it. */
function inside(root, p) {
    const abs = path.resolve(root, String(p || '.'));
    const rel = path.relative(root, abs);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) ? abs : null;
}

function fileTools(root) {
    const where = (p) => { const abs = inside(root, p); if (!abs) throw new Error(`${p} is outside ${root}`); return abs; };
    return [
        {
            name: 'list_files', hand: 'machine:files', description: `List a folder under ${root} (names; a trailing / marks a folder).`,
            inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'A folder, relative to the working folder' } }, additionalProperties: false },
            run: async ({ path: p = '.' }) => ({ result: fs.readdirSync(where(p), { withFileTypes: true }).slice(0, 500).map((e) => e.name + (e.isDirectory() ? '/' : '')).join('\n') }),
        },
        {
            name: 'read_file', hand: 'machine:files', description: `Read a text file under ${root}.`,
            inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
            run: async ({ path: p }) => { const t = fs.readFileSync(where(p), 'utf8'); return { result: t.length > READ_LIMIT ? `${t.slice(0, READ_LIMIT)}\n[… cut at ${READ_LIMIT} characters]` : t }; },
        },
        {
            name: 'write_file', hand: 'machine:files', writes: true, description: `Write a text file under ${root} (creates folders; replaces the file).`,
            inputSchema: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } }, required: ['path', 'text'], additionalProperties: false },
            run: async ({ path: p, text }) => { const abs = where(p); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, String(text)); return { result: `wrote ${path.relative(root, abs)} (${Buffer.byteLength(String(text))} bytes)` }; },
        },
    ];
}

function shellTool(root) {
    return {
        name: 'run_command', hand: 'machine:shell', writes: true, description: `Run one shell command in ${root} (2 minutes at most; the output is cut at ${SHELL_OUTPUT_LIMIT} characters).`,
        inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
        run: ({ command }, { signal } = {}) => new Promise((resolve) => {
            const child = spawn(process.platform === 'win32' ? 'cmd' : 'bash', process.platform === 'win32' ? ['/c', command] : ['-c', command], { cwd: root, signal });
            let out = '';
            const take = (b) => { if (out.length < SHELL_OUTPUT_LIMIT) out += b.toString(); };
            child.stdout.on('data', take);
            child.stderr.on('data', take);
            const timer = setTimeout(() => child.kill('SIGTERM'), SHELL_TIMEOUT_MS);
            child.on('error', (e) => { clearTimeout(timer); resolve({ result: `could not run: ${e.message}`, is_error: true }); });
            child.on('close', (code) => { clearTimeout(timer); resolve({ result: `${out.slice(0, SHELL_OUTPUT_LIMIT)}\n[exit ${code}]`, is_error: code !== 0 }); });
        }),
    };
}

/** Why a hand cannot run on this machine, or null when it can. */
function notHere(hand) {
    if (/^machine:(desk|browser|screen)$/.test(hand)) return 'a desk, browser or screen runs through OpenVibe.Link, not this command';
    if (/^ov:/.test(hand)) return 'an OpenVibe product tool runs on OpenVibe (install the agent there)';
    if (/^connect:/.test(hand)) return 'a connected app runs through OpenVibe.Connect with your accounts there';
    if (/^robot:/.test(hand)) return 'a robot is driven through OpenVibe.Bot';
    if (/^harness:/.test(hand)) return 'a coding harness runs through OpenVibe.Codes (openvibe-codes run)';
    if (/^agent:/.test(hand)) return 'another agent runs on OpenVibe';
    return null;
}

/** The tools for a blueprint's hands: [{ name, description, inputSchema, run, hand, mode, writes }] and what was left out. */
async function handsFor(hands, { root, fetchImpl, toolsUrl, token, log }) {
    const tools = [];
    const skipped = [];
    const toolsMcp = createMcpClient(toolsUrl, { fetchImpl, token });
    const named = new Set();
    const add = (t, mode) => {
        let name = fnName(t.name);
        while (named.has(name)) name = fnName(`${name}_2`);
        named.add(name);
        tools.push({ ...t, name, mode: t.writes ? 'ask' : mode });
    };
    for (const h of hands) {
        const hand = h.name;
        const why = notHere(hand);
        if (why) { skipped.push({ tool: hand, why }); continue; }
        try {
            if (hand === 'machine:files') { for (const t of fileTools(root)) add(t, h.mode); continue; }
            if (hand === 'machine:shell') { add(shellTool(root), 'ask'); continue; }
            if (hand.startsWith('tools:')) {
                const id = hand.slice('tools:'.length);
                let schema = ANY_INPUT;
                let summary = `OpenVibe tool ${id}`;
                try {
                    const found = mcpText(await toolsMcp.call('find_tools', { need: id, limit: 10 })).result;
                    const hit = (JSON.parse(found) || []).find((x) => x && x.tool === id);
                    if (hit) { schema = hit.input || ANY_INPUT; summary = [hit.name, hit.summary].filter(Boolean).join(': '); }
                } catch { /* described loosely; run_tool still checks the input */ }
                add({ name: id, hand, description: summary.slice(0, 1000), inputSchema: schema, run: async (input) => mcpText(await toolsMcp.call('run_tool', { tool: id, input })) }, h.mode);
                continue;
            }
            if (hand.startsWith('mcp:')) {
                const url = hand.slice('mcp:'.length);
                const client = createMcpClient(url, { fetchImpl });
                const list = await client.list();
                for (const t of list.slice(0, 64)) {
                    add({ name: t.name, hand, description: String(t.description || t.name).slice(0, 1000), inputSchema: t.inputSchema || ANY_INPUT, run: async (input) => mcpText(await client.call(t.name, input)) }, h.mode);
                }
                continue;
            }
            skipped.push({ tool: hand, why: 'not a hand this command knows' });
        } catch (err) {
            skipped.push({ tool: hand, why: `could not reach it: ${err.message}` });
            if (log) log(`! ${hand}: ${err.message}`);
        }
    }
    return { tools, skipped };
}

/**
 * The loop's model adapter over OpenVibe.Exchange's chat (the OpenAI shape): one turn per complete().
 * `exchange` is an openvibe-sdk/exchange client (or anything with chat(body, { signal })).
 */
function exchangeModel(exchange, model) {
    const nameOf = new Map();
    return {
        async complete({ messages = [], tools = [], system, signal } = {}) {
            const out = [];
            if (system) out.push({ role: 'system', content: system });
            for (const m of messages) {
                if (!m || m.ui_only) continue;
                if (m.role === 'assistant') {
                    const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
                    out.push({ role: 'assistant', content: m.text || (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input || {}) } })) } : {}) });
                } else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: String(m.text || '') });
                else if (m.role === 'system') out.push({ role: 'system', content: String(m.text || '') });
                else out.push({ role: 'user', content: String(m.text || '') });
            }
            for (const t of tools) nameOf.set(t.name, t.name);
            const body = { model, messages: out };
            if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description || t.name, parameters: t.inputSchema || ANY_INPUT } }));
            let answer;
            try { answer = await exchange.chat(body, { signal }); } catch (err) {
                return { text: '', tool_calls: [], stop: signal && signal.aborted ? 'aborted' : 'error', error: err.message, usage: { tokens: 0 }, cost: { usd: 0 } };
            }
            const choice = (answer && answer.choices && answer.choices[0]) || {};
            const msg = choice.message || {};
            const calls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).map((c, i) => {
                let input = {};
                try { input = c.function && c.function.arguments ? JSON.parse(c.function.arguments) : {}; } catch { input = { _unparsed: String(c.function.arguments).slice(0, 2000) }; }
                return { id: c.id || `call_${i}`, name: c.function && c.function.name, input };
            }).filter((c) => c.name);
            const finish = choice.finish_reason;
            const stop = calls.length ? 'tool_use' : finish === 'length' ? 'length' : 'stop';
            const xo = (answer && answer.x_openvibe) || {};
            return {
                text: typeof msg.content === 'string' ? msg.content : '', thinking: msg.reasoning_content || msg.reasoning || '', tool_calls: calls, stop,
                usage: { tokens: Number((answer && answer.usage && answer.usage.total_tokens) || 0) }, cost: { usd: Number(xo.cost_usd || 0) },
                model: (answer && answer.model) || model,
            };
        },
    };
}

/**
 * One published version, by its address (bp_…@N), from Actor's gallery: { doc, asks }. Throws when the address is not
 * pinned, the version is not there, or the answer is not exactly that version. Run it with runLocal({ doc, once: true }).
 */
async function fetchPinned(address, { fetchImpl = globalThis.fetch, actorUrl = ACTOR_URL, signal } = {}) {
    const pin = blueprint.parseRef(address);
    if (!pin) throw new Error(/^bp_[A-Za-z0-9_-]{3,40}$/.test(String(address || '')) ? `pin a version: ${address}@1, not ${address}` : `${address} is not a blueprint version (bp_…@N)`);
    const url = `${String(actorUrl).replace(/\/+$/, '')}/api/v1/gallery/${encodeURIComponent(pin.id)}?version=${pin.version}`;
    let res;
    try {
        res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: signal || AbortSignal.timeout(PINNED_TIMEOUT_MS) });
    } catch (e) { throw new Error(`could not reach OpenVibe.Actor for ${address}: ${e.message}`); }
    if (res.status === 404) throw new Error(`${address} is not published where you can see it (a private blueprint runs from its file)`);
    if (!res.ok) throw new Error(`OpenVibe.Actor answered ${res.status} for ${address}`);
    let body;
    try { body = await res.json(); } catch { throw new Error(`OpenVibe.Actor's answer for ${address} is not JSON`); }
    const doc = body && body.blueprint;
    // agents.blueprint@1: a retired version takes no new installs (Actor refuses it an install and a try); a run by its
    // address is a new one. Only a published version runs.
    if (doc && doc.id === pin.id && doc.version === pin.version && doc.state === 'retired') throw new Error(`${address} is retired: it takes no new runs (one already installed keeps running)`);
    if (!doc || doc.id !== pin.id || doc.version !== pin.version || doc.state !== 'published') throw new Error(`OpenVibe.Actor did not answer with ${address} itself; nothing runs`);
    // Signed out, Actor answers a private blueprint 404; should it ever send one, it still does not run from here.
    if (doc.visibility !== 'public' && doc.visibility !== 'link') throw new Error(`${address} is not published where you can see it (a private blueprint runs from its file)`);
    return { doc, asks: blueprint.asks(doc) };
}

/**
 * Run a blueprint here. Options: doc (the blueprint), inputs, text (what to do; else the blueprint's own start), model
 * (overrides the pick), exchange (an Exchange client) or developerKey, root (the working folder; default cwd), ask
 * ({ tool, hand, input, writes }) → Promise<boolean>, log (line) → void, onEvent (the loop's events), budget, toolsUrl,
 * toolsToken, fetchImpl, signal. once: a version that is not installed here (one fetched by its address): every tool
 * asks first and the blueprint's own budget is held to 5¢ a run; `budget` (the person's own) still sets it. A budget
 * field that is not a finite number of 0 or more throws (code invalid-amount) before anything runs.
 */
async function runLocal(o = {}) {
    const doc = o.doc;
    const v = blueprint.validate(doc);
    if (!v.ok) throw Object.assign(new Error(`not a valid blueprint: ${v.errors.map((e) => `${e.at} ${e.why}`).join('; ')}`), { errors: v.errors });
    // A limit that is not a finite number (NaN, Infinity, a string, null) never stops the loop: refuse it before
    // anything starts, rather than run with no cap. The person's own first, then the blueprint's.
    const badLimit = (b) => Object.keys(b).find((k) => typeof b[k] !== 'number' || !Number.isFinite(b[k]) || b[k] < 0);
    if (o.budget != null) {
        const k = typeof o.budget === 'object' && !Array.isArray(o.budget) ? badLimit(o.budget) : 'budget';
        if (k !== undefined) throw Object.assign(new Error(`budget.${k} is not a limit (a finite number, 0 or more): ${JSON.stringify(o.budget[k] === undefined ? null : o.budget[k])}`), { code: 'invalid-amount' });
    }
    const plan = blueprint.compile(doc, { install: o.once ? null : { inputs: o.inputs || {} }, inputs: o.inputs || {}, text: o.text || '' });
    const own = badLimit(plan.loop.budget);
    if (own !== undefined) throw Object.assign(new Error(`the blueprint's budget (${own}) is not a limit (a finite number, 0 or more); nothing runs`), { code: 'invalid-amount' });
    const root = path.resolve(o.root || process.cwd());
    const log = typeof o.log === 'function' ? o.log : null;
    const fetchImpl = o.fetchImpl || globalThis.fetch;
    let exchange = o.exchange;
    if (!exchange) {
        if (!o.developerKey) throw new Error('a developer key is needed for the model: make one at https://openvibe.network/developers and set OPENVIBE_KEY');
        exchange = require('../exchange').createExchangeClient({ developerKey: o.developerKey, fetchImpl });
    }
    const model = o.model || plan.dispatch.pin || 'openvibe';
    const { tools, skipped } = await handsFor(plan.loop.tools, { root, fetchImpl, toolsUrl: o.toolsUrl || TOOLS_MCP_URL, token: o.toolsToken || null, log });
    for (const s of skipped) if (log) log(`- ${s.tool}: left out (${s.why})`);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const budget = { ...DEFAULT_BUDGET, ...plan.loop.budget, ...(o.budget || {}) };
    const text = String(o.text || plan.start.text || '').trim();
    if (!text) throw new Error('nothing to do: give the agent a task (--text "…")');
    let last = '';
    const out = await runLoop({
        model: exchangeModel(exchange, model),
        tools,
        system: `${plan.loop.system}\n\nYou are running on the person's own computer, in ${root}.`,
        prompts: [{ role: 'user', text }],
        budget,
        signal: o.signal,
        beforeToolCall: async ({ toolCall, input }) => {
            const t = byName.get(toolCall.name);
            if (!t || t.mode !== 'ask') return undefined;
            if (typeof o.ask !== 'function') return { block: true, reason: `${t.name} needs the person's yes, and nobody is here to give it (run it in a terminal)` };
            const yes = await o.ask({ tool: t.name, hand: t.hand, input, writes: !!t.writes });
            return yes ? undefined : { block: true, reason: 'The person said no to this call.' };
        },
        onEvent: async (e) => {
            if (e.type === 'message_end' && e.message && e.message.role === 'assistant' && e.message.text) last = e.message.text;
            if (typeof o.onEvent === 'function') await o.onEvent(e);
        },
    });
    return {
        stop: out.stop, error: out.error || null, text: last, turns: out.turns, usage: out.usage, cost: out.cost, model,
        blueprint: blueprint.ref(doc), tools: tools.map((t) => t.name), skipped,
    };
}

module.exports = { runLocal, fetchPinned, exchangeModel, createMcpClient, handsFor, mcpText, inside, TOOLS_MCP_URL, ACTOR_URL, DEFAULT_BUDGET };
