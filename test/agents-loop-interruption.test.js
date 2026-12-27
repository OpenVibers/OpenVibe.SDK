'use strict';
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { runLoop } = require('../src/agents/loop');

// Batch-pairing cases adapted from earendil-works/pi (MIT), commit
// 295ba95efc37a1096fe9aea1f6ee518447968008, packages/agent/test/agent-loop.test.ts.
const calls = ['first', 'second', 'third'].map((id) => ({ id, name: 'work', input: { id } }));
const results = (out) => out.messages.filter((m) => m.role === 'tool');
function model() {
    return { count: 0, async complete() { this.count++; return this.count === 1 ? { tool_calls: calls } : { text: 'Done.' }; } };
}
function paired(out, events) {
    assert.deepEqual(results(out).map((m) => m.tool_call_id), calls.map((c) => c.id));
    for (const type of ['tool_start', 'tool_end']) {
        assert.deepEqual(events.filter((e) => e.type === type).map((e) => e.toolCall.id).sort(), calls.map((c) => c.id).sort());
    }
    assert.equal(events.at(-1).type, 'agent_end');
}

run([
    ['abort during parallel preparation skips all tools and leaves resumable history', async () => {
        const ctl = new AbortController(), executed = [], gates = [], events = [];
        const out = await runLoop({ model: model(), signal: ctl.signal,
            tools: [{ name: 'work', run: ({ id }) => { executed.push(id); return id; } }],
            beforeToolCall: ({ toolCall }) => { gates.push(toolCall.id); if (toolCall.id === 'second') ctl.abort(); },
            onEvent: (e) => events.push(e),
        });
        assert.deepEqual(executed, []);
        assert.deepEqual(gates, ['first', 'second']);
        assert.equal(out.stop, 'aborted');
        paired(out, events);
        assert.ok(results(out).every((m) => m.is_error));
        const saved = JSON.parse(JSON.stringify(out.messages));
        const resumed = await runLoop({ messages: saved, model: { async complete({ messages }) {
            const requested = messages.find((m) => m.tool_calls).tool_calls.map((c) => c.id);
            assert.deepEqual(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), requested);
            return { text: 'Resumed.' };
        } } });
        assert.equal(resumed.stop, 'done');
    }],
    ['sequential abort preserves completed work and cannot be turned into success by hooks', async () => {
        const ctl = new AbortController(), executed = [], after = [], events = [];
        const out = await runLoop({ model: model(), signal: ctl.signal, toolExecution: 'sequential',
            tools: [{ name: 'work', run: ({ id }) => { executed.push(id); if (id === 'second') ctl.abort(); return id; } }],
            afterToolCall: ({ toolCall }) => { after.push(toolCall.id); return { isError: false }; },
            finishTurn: () => ({ action: 'end' }), onEvent: (e) => events.push(e),
        });
        assert.deepEqual(executed, ['first', 'second']);
        assert.equal(out.stop, 'aborted');
        paired(out, events);
        assert.deepEqual(results(out).map((m) => m.is_error), [false, true, true]);
        assert.equal(results(out)[0].result, 'first');
        assert.deepEqual(after, ['first']);
    }],
    ...['aborted', 'error'].map((end) => [`terminal-turn-pairs: a turn that ends ${end} with two tool calls pairs each with an error result and runs none`, async () => {
        const two = calls.slice(0, 2), executed = [], events = [];
        const out = await runLoop({ model: { async complete() { return { stop: end, error: end === 'error' ? 'upstream failed' : undefined, tool_calls: two }; } },
            tools: [{ name: 'work', run: ({ id }) => { executed.push(id); return id; } }], onEvent: (e) => events.push(e),
        });
        assert.deepEqual(executed, []);
        assert.equal(out.stop, end);
        const tool = results(out);
        assert.deepEqual(tool.map((m) => m.tool_call_id), two.map((c) => c.id));
        assert.ok(tool.every((m) => m.is_error));
        for (const type of ['tool_start', 'tool_end']) assert.deepEqual(events.filter((e) => e.type === type).map((e) => e.toolCall.id), two.map((c) => c.id));
        assert.deepEqual(events.find((e) => e.type === 'turn_end').toolResults.map((m) => m.tool_call_id), two.map((c) => c.id));
        const resumed = await runLoop({ messages: JSON.parse(JSON.stringify(out.messages)), model: { async complete({ messages }) {
            assert.deepEqual(messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), two.map((c) => c.id));
            return { text: 'Resumed.' };
        } } });
        assert.equal(resumed.stop, 'done');
    }]),
    ['abort stops awaiting an uncooperative tool and ignores its late updates', async () => {
        const ctl = new AbortController(), events = [];
        let release, started, context;
        const ready = new Promise((resolve) => { started = resolve; });
        const work = runLoop({ model: { async complete() { return { tool_calls: [calls[0]] }; } }, signal: ctl.signal,
            toolTimeoutMs: 1000, tools: [{ name: 'work', run: (_input, ctx) => {
                context = ctx; started(); return new Promise((resolve) => { release = resolve; });
            } }], onEvent: (e) => events.push(e),
        });
        await ready;
        ctl.abort();
        try {
            const pending = Symbol('still awaiting the tool');
            const out = await Promise.race([work, new Promise((resolve) => setImmediate(() => resolve(pending)))]);
            assert.notEqual(out, pending, 'cancellation must settle before the unresolved tool or its timeout');
            assert.equal(out.stop, 'aborted');
            assert.equal(results(out)[0].is_error, true);
            assert.equal(context.signal.aborted, true);
            const count = events.length;
            await context.onUpdate('too late');
            release('late success');
            await new Promise(setImmediate);
            assert.equal(events.length, count);
            assert.equal(events.filter((e) => e.type === 'tool_end').length, 1);
        } finally { release('cleanup'); await work; }
    }],
]);
