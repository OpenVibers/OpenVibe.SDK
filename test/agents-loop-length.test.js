'use strict';
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { runLoop, createStepSink } = require('../src/agents/loop');

run([
    ['output-limit answers fail without retry while retaining partial output and accounting', async () => {
        for (const stream of [false, true]) {
            let requests = 0, finishCalls = 0;
            const steps = new Map();
            const sink = createStepSink({ append: (s) => steps.set(s.seq, { ...s }), update: (n, p) => Object.assign(steps.get(n), p) });
            const out = await runLoop({
                model: { complete: async ({ onDelta }) => {
                    requests++;
                    if (stream) await onDelta({ text: 'An unfinished ans' });
                    return { text: stream ? undefined : 'An unfinished ans', stop: 'length', usage: { tokens: 17 }, cost: { usd: 0.02 } };
                } },
                onEvent: sink,
                finishTurn: () => { finishCalls++; return { action: 'end' }; },
                until: { open: () => 1 },
            });
            assert.equal(out.stop, 'error');
            assert.match(out.error, /output limit/i);
            assert.equal(requests, 1);
            assert.equal(finishCalls, 0);
            assert.equal(out.messages[0].text, 'An unfinished ans');
            assert.equal(out.messages[0].stop, 'length');
            assert.equal(out.usage.tokens, 17);
            assert.equal(out.cost.usd, 0.02);
            assert.equal(steps.size, 1);
            assert.equal([...steps.values()][0].status, 'failed');
            const resumed = await runLoop({ messages: JSON.parse(JSON.stringify(out.messages)), model: { complete: async () => ({ text: 'The finished answer.' }) } });
            assert.equal(resumed.stop, 'done');
        }
    }],
    ['empty and thinking-only cutoff turns leave a visible failure', async () => {
        for (const thinking of ['', 'Still reasoning']) {
            const steps = [];
            const out = await runLoop({ model: { complete: async () => ({ thinking, stop: 'length' }) }, onEvent: createStepSink({ append: (s) => steps.push(s) }) });
            assert.equal(out.stop, 'error');
            assert.ok(steps.length > 0);
            assert.ok(steps.every((s) => s.status === 'failed'));
        }
    }],
    ['truncated tool calls keep their existing correction turn and never execute', async () => {
        let requests = 0, executions = 0;
        const out = await runLoop({
            model: { complete: async () => requests++ ? { text: 'Corrected answer.' } : { stop: 'length', tool_calls: [{ id: 'partial', name: 'lookup', input: {} }] } },
            tools: [{ name: 'lookup', run: async () => { executions++; } }],
        });
        assert.equal(out.stop, 'done');
        assert.equal(requests, 2);
        assert.equal(executions, 0);
        assert.equal(out.messages[1].tool_call_id, 'partial');
        assert.equal(out.messages[1].is_error, true);
    }],
]);
