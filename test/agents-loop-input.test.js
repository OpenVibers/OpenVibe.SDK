'use strict';
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { runLoop } = require('../src/agents/loop');

const invalid = [null, false, 7, 'not an object', []];
const schemas = [undefined, { type: 'object', properties: { query: { type: 'string' } } }];

run([
    ['malformed arguments never dispatch, with or without an optional-only schema', async () => {
        const executed = [], outputs = [];
        for (const inputSchema of schemas) for (const input of invalid) {
            let turn = 0;
            const out = await runLoop({
                model: { complete: async () => turn++ ? { text: 'Done.' } : { tool_calls: [{ id: 'bad', name: 'lookup', input }] } },
                tools: [{ name: 'lookup', inputSchema, run: async (args) => { executed.push(args); return { result: 'ran' }; } }],
            });
            outputs.push({ input, out });
        }
        assert.deepEqual(executed, [], 'malformed calls must not become empty-object executions');
        for (const { input, out } of outputs) {
            assert.equal(out.stop, 'done');
            assert.deepEqual(out.messages[0].tool_calls[0].input, input);
            assert.equal(out.messages[1].tool_call_id, 'bad');
            assert.equal(out.messages[1].is_error, true);
            assert.match(out.messages[1].text, /input.*object/i);
        }
    }],
    ['invalid prepared arguments are rejected before hooks and dispatch', async () => {
        let executed = 0, gated = 0;
        for (const input of invalid) {
            let turn = 0;
            const out = await runLoop({
                model: { complete: async () => turn++ ? { text: 'Done.' } : { tool_calls: [{ id: 'bad', name: 'lookup', input: {} }] } },
                beforeToolCall: () => { gated++; },
                tools: [{ name: 'lookup', prepareInput: () => input, run: async () => { executed++; return { result: 'ran' }; } }],
            });
            assert.equal(out.messages[1].is_error, true);
        }
        assert.equal(executed, 0);
        assert.equal(gated, 0);
    }],
    ['a corrected call can resume from the paired error and omitted input still means an empty object', async () => {
        let turn = 0, executed = 0;
        const tool = { name: 'lookup', prepareInput: (input) => { input.limit = 1; }, run: async (input) => { executed++; assert.deepEqual(input, { limit: 1 }); return { result: 'found' }; } };
        const first = await runLoop({
            model: { complete: async () => ({ tool_calls: [{ id: 'bad', name: 'lookup', input: false }] }) },
            tools: [tool], maxTurns: 1,
        });
        assert.equal(executed, 0);
        const history = JSON.parse(JSON.stringify(first.messages));
        const resumed = await runLoop({
            messages: history,
            model: { complete: async ({ messages }) => {
                assert.equal(messages[1].tool_call_id, 'bad');
                assert.equal(messages[1].is_error, true);
                return turn++ ? { text: 'Found.' } : { tool_calls: [{ id: 'good', name: 'lookup' }] };
            } }, tools: [tool],
        });
        assert.equal(resumed.stop, 'done');
        assert.equal(executed, 1);
        assert.equal(resumed.messages[1].is_error, false);
    }],
]);
