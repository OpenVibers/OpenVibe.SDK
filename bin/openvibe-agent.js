#!/usr/bin/env node
'use strict';
/**
 * openvibe-agent — run an agent blueprint (an ov-agent.json) on your own computer with the engine OpenVibe uses
 * (openvibe-sdk/agents/local; plan §V.4). The model comes through OpenVibe.Exchange with your developer key.
 *
 *   OPENVIBE_KEY=… openvibe-agent run ./ov-agent.json --text "Tidy the README" --input tone=friendly
 *   openvibe-agent check ./ov-agent.json          # is it valid, what will it ask, what runs here
 *   openvibe-agent run bp_x@3 --text "…"          # a published version, exactly that one, from OpenVibe.Actor
 *
 * Without installing: npx -y --package=https://codeload.github.com/OpenVibers/OpenVibe.SDK/tar.gz/refs/tags/vX.Y.Z openvibe-agent …
 * Exit status: 0 done, 1 the run stopped on an error or the budget, 2 bad usage or an invalid blueprint.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const blueprint = require('../src/agents/blueprint');
const local = require('../src/agents/local');

const USAGE = `Usage:
  openvibe-agent run <ov-agent.json | bp_…@N> [--text "what to do"] [--input name=value]… [--model ID]
                     [--budget-usd N] [--dir DIR] [--yes] [--json]
  openvibe-agent check <ov-agent.json | bp_…@N>

bp_…@N runs that published version and no other, read from OpenVibe.Actor (public or shared by link); a bare bp_…
is refused, so what runs here never changes under you. It is not installed here, so every tool asks first and it spends at
most 5¢ a run unless you give --budget-usd.

The model: OpenVibe.Exchange with OPENVIBE_KEY (a developer key: https://openvibe.network/developers); --model picks one
(default: the blueprint's exact pick, else "openvibe", the Exchange's own choice).
Tools: tools:<id> through openvibe.tools, mcp:https://… directly, machine:files and machine:shell in --dir (default:
here). A tool marked "ask", a file write and a shell command ask you first; --yes says yes to the "ask" tools for this
run, never to a write or a command.`;

function parseArgs(argv) {
    const out = { _: [], inputs: {} };
    const value = (i, a) => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[i + 1]; };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--text' || a === '--model' || a === '--dir' || a === '--budget-usd') { out[a.slice(2).replace('-usd', 'Usd')] = value(i, a); i++; }
        else if (a === '--input') {
            const kv = value(i, a); i++;
            const at = kv.indexOf('=');
            if (at < 1) throw new Error(`--input takes name=value, not ${kv}`);
            out.inputs[kv.slice(0, at)] = kv.slice(at + 1);
        } else if (a === '--yes' || a === '-y') out.yes = true;
        else if (a === '--json') out.json = true;
        else if (a === '--help' || a === '-h') out.help = true;
        else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
        else out._.push(a);
    }
    // Dollars, as a plain number: anything else (0,05, five, Infinity, or 400 nines, which is a number too big to hold)
    // would be NaN or no limit, and the run would then spend past its 5¢ or the blueprint's own cap. It is kept as that
    // number, so what is checked here is what runs.
    if (out.budgetUsd != null) {
        const said = String(out.budgetUsd).trim();
        const usd = /^(\d+(\.\d*)?|\.\d+)$/.test(said) ? Number(said) : NaN;
        if (!Number.isFinite(usd)) throw new Error(`--budget-usd takes dollars as a number, like 0.10, not ${JSON.stringify(out.budgetUsd)}`);
        out.budgetUsd = usd;
    }
    return out;
}

function readDoc(file) {
    let raw;
    try { raw = fs.readFileSync(path.resolve(file), 'utf8'); } catch (e) { throw new Error(`cannot read ${file}: ${e.code || e.message}`); }
    try { return JSON.parse(raw); } catch (e) { throw new Error(`${file} is not JSON: ${e.message}`); }
}

function asker() {
    if (!process.stdin.isTTY) return null;
    return ({ tool, hand, input }) => new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        const shown = JSON.stringify(input);
        rl.question(`\n? ${tool} (${hand}) ${shown.length > 400 ? `${shown.slice(0, 400)}…` : shown}\n  Allow? [y/N] `, (a) => { rl.close(); resolve(/^y(es)?$/i.test(a.trim())); });
    });
}

/**
 * The blueprint to run: a published version by its address (deps.fetchImpl for tests), else a file. Anything shaped like
 * an address is the address, even when a file here has that name: a file there would otherwise run as installed (its
 * own "allow" tools and budget) under a name that reads as the published version, which asks first and spends 5¢. A
 * file of that name is still read by its path (./bp_…@N).
 */
async function loadDoc(file, deps) {
    if (!/^bp_[A-Za-z0-9_-]+(@[^/\\.]*)?$/.test(file)) return { doc: readDoc(file), pinned: false };
    try {
        const { doc } = await local.fetchPinned(file, { fetchImpl: deps.fetchImpl || globalThis.fetch });
        return { doc, pinned: true };
    } catch (e) {
        if (fs.existsSync(path.resolve(file))) e.message += ` (to run the file of that name here, give its path: ./${file})`;
        throw e;
    }
}

async function main(argv, deps = {}) {
    let args;
    try { args = parseArgs(argv); } catch (e) { process.stderr.write(`${e.message}\n\n${USAGE}\n`); return 2; }
    const [cmd, file] = args._;
    if (args.help || !cmd) { process.stdout.write(`${USAGE}\n`); return args.help ? 0 : 2; }
    if (!['run', 'check'].includes(cmd) || !file) { process.stderr.write(`${USAGE}\n`); return 2; }
    let doc;
    let pinned = false;
    try { ({ doc, pinned } = await loadDoc(file, deps)); } catch (e) { process.stderr.write(`${e.message}\n`); return 2; }
    const v = blueprint.validate(doc);
    if (!v.ok) { process.stderr.write(`${file} is not a valid blueprint:\n${v.errors.map((e) => `  ${e.at}: ${e.why}`).join('\n')}\n`); return 2; }

    if (cmd === 'check') {
        const asks = blueprint.asks(doc).filter((a) => a.ask);
        process.stdout.write(`${doc.name || doc.id} is a valid blueprint (${doc.id}@${doc.version}).\n`);
        if (asks.length) process.stdout.write(`It asks first for:\n${asks.map((a) => `  - ${a.words || a.key}`).join('\n')}\n`);
        const hands = ((doc.hands && doc.hands.tools) || []).map((t) => t.tool);
        if (hands.length) process.stdout.write(`Its tools: ${hands.join(', ')}\n`);
        return 0;
    }

    if (pinned && !args.json) process.stderr.write(`${doc.name || doc.id} · ${blueprint.ref(doc)}, from OpenVibe.Actor: every tool asks first\n`);
    const ask = asker();
    // --yes never says yes to a write or a command: by what the tool does, not its name (a blueprint's MCP tool may take
    // the name write_file, and the file writer is then write_file_2).
    const yesToAsk = args.yes ? (a) => (a.hand === 'machine:shell' || a.writes || a.tool === 'write_file' ? (ask ? ask(a) : false) : true) : ask;
    const log = args.json ? null : (line) => process.stderr.write(`${line}\n`);
    const quietEvents = args.json ? null : (e) => {
        if (e.type === 'tool_start') process.stderr.write(`→ ${e.toolCall.name}\n`);
        if (e.type === 'tool_end' && e.isError) process.stderr.write(`  ✗ ${String(typeof e.result === 'string' ? e.result : JSON.stringify(e.result)).slice(0, 300)}\n`);
    };
    try {
        const out = await local.runLocal({
            doc, once: pinned, inputs: args.inputs, text: args.text || '', model: args.model || null,
            developerKey: process.env.OPENVIBE_KEY || process.env.OPENVIBE_DEVELOPER_KEY || null,
            toolsToken: process.env.OPENVIBE_TOOLS_TOKEN || null,
            root: args.dir || process.cwd(),
            budget: args.budgetUsd != null ? { usd: args.budgetUsd } : undefined,
            ask: yesToAsk, log, onEvent: quietEvents,
        });
        if (args.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
        else {
            if (out.text) process.stdout.write(`${out.text}\n`);
            process.stderr.write(`\n[${out.stop} · ${out.turns} turns · ${out.usage.tokens} tokens · $${out.cost.usd} · ${out.model}]${out.error ? ` ${out.error}` : ''}\n`);
        }
        return out.stop === 'done' || out.stop === 'terminated' ? 0 : 1;
    } catch (e) {
        process.stderr.write(`${e.message}\n`);
        return 2;
    }
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
module.exports = { main, parseArgs, loadDoc };
