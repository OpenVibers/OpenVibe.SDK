'use strict';
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { runLoop } = require('../src/agents/loop');

const calls = ['first', 'second', 'third'].map((id) => ({ id, name: 'work', input: { id } }));
const results = (out) => out.messages.filter((m) => m.role === 'tool');
const future = () => new Date(8640000000000000);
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
    ['expired deadline starts no model request', async () => {
        const m = model();
        const out = await runLoop({ model: m, until: { deadline: 0 } });
        assert.equal(m.count, 0);
        assert.equal(out.turns, 0);
        assert.equal(out.stop, 'deadline');
    }],
    ['deadline crossed by the model skips its tool batch and the next turn', async () => {
        const deadline = future(), executed = [], events = [];
        let count = 0;
        const out = await runLoop({ model: { async complete() { count++; deadline.setTime(0); return { tool_calls: calls }; } },
            until: { deadline }, maxTurns: 3,
            tools: [{ name: 'work', run: ({ id }) => { executed.push(id); return id; } }], onEvent: (e) => events.push(e),
        });
        assert.deepEqual(executed, []);
        assert.equal(count, 1);
        assert.equal(out.stop, 'deadline');
        paired(out, events);
        assert.ok(results(out).every((m) => m.is_error));
    }],
    ['deadline crossed by a sequential tool preserves it and skips remaining calls', async () => {
        const deadline = future(), executed = [], events = [], m = model();
        const out = await runLoop({ model: m, until: { deadline }, toolExecution: 'sequential',
            tools: [{ name: 'work', run: ({ id }) => { executed.push(id); deadline.setTime(0); return id; } }],
            onEvent: (e) => events.push(e),
        });
        assert.deepEqual(executed, ['first']);
        assert.equal(m.count, 1);
        assert.equal(out.stop, 'deadline');
        paired(out, events);
        assert.deepEqual(results(out).map((m) => m.is_error), [false, true, true]);
    }],
    ['deadline crossed during context transformation prevents model dispatch', async () => {
        const deadline = future(), m = model();
        const out = await runLoop({ model: m, until: { deadline }, transformContext: (messages) => { deadline.setTime(0); return messages; } });
        assert.equal(m.count, 0);
        assert.equal(out.stop, 'deadline');
    }],
    ['deadline crossed by a preparation gate skips previously queued calls', async () => {
        const deadline = future(), executed = [], gates = [], events = [];
        const out = await runLoop({ model: model(), until: { deadline },
            beforeToolCall: ({ toolCall }) => { gates.push(toolCall.id); if (toolCall.id === 'second') deadline.setTime(0); },
            tools: [{ name: 'work', run: ({ id }) => { executed.push(id); return id; } }], onEvent: (e) => events.push(e),
        });
        assert.deepEqual(executed, []);
        assert.deepEqual(gates, ['first', 'second']);
        assert.equal(out.stop, 'deadline');
        paired(out, events);
    }],
    ...['deadline', 'aborted'].map((why) => [`stop-at-message-start: ${why} reached while message_start is handled starts no model request`, async () => {
        const deadline = future(), ctl = new AbortController(), events = [];
        let modelCalls = 0;
        const out = await runLoop({ model: { async complete() { modelCalls++; return { text: 'Done.' }; } },
            until: { deadline }, signal: ctl.signal, prompts: [{ role: 'user', text: 'Go' }],
            onEvent: async (e) => {
                events.push(e);
                if (e.type === 'message_start' && e.message.role === 'assistant') { await null; if (why === 'deadline') deadline.setTime(0); else ctl.abort(); }
            },
        });
        assert.equal(modelCalls, 0);
        assert.equal(out.stop, why);
        assert.equal(out.turns, 0);
        const assistant = out.messages.find((m) => m.role === 'assistant');
        assert.equal(assistant.stop, 'aborted');
        assert.equal('interrupted' in assistant, false);
        assert.deepEqual(events.filter((e) => e.type.startsWith('message_') && e.message.role === 'assistant').map((e) => e.type), ['message_start', 'message_end']);
        assert.equal(events.at(-1).type, 'agent_end');
    }]),
    ['message_start controls: an untouched deadline and signal still call the model once', async () => {
        let modelCalls = 0;
        const out = await runLoop({ model: { async complete() { modelCalls++; return { text: 'Done.' }; } },
            until: { deadline: future() }, signal: new AbortController().signal, onEvent: async () => { await null; } });
        assert.equal(modelCalls, 1);
        assert.equal(out.stop, 'done');
    }],
    ['a finish hook cannot turn an elapsed deadline into a successful stop', async () => {
        const deadline = future();
        const out = await runLoop({ model: { async complete() { return { text: 'Done.' }; } }, until: { deadline },
            finishTurn: () => { deadline.setTime(0); return { action: 'end' }; },
        });
        assert.equal(out.stop, 'deadline');
    }],
]);
