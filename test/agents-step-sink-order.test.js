'use strict';
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { runLoop, createStepSink } = require('../src/agents/loop');

run([
    ['concurrent deltas and message end persist one complete step per segment', async () => {
        const rows = new Map(), deltas = [];
        let release;
        const blocked = new Promise((resolve) => { release = resolve; });
        const sink = createStepSink({
            startSeq: 8, startTurn: 3,
            append: async (s) => { await blocked; rows.set(s.seq, { ...s }); },
            delta: async (seq, text) => { assert.ok(rows.has(seq)); deltas.push([seq, text]); },
            update: async (seq, patch) => { assert.ok(rows.has(seq)); Object.assign(rows.get(seq), patch); },
        });
        const pending = [
            sink({ type: 'message_update', message: { role: 'assistant' }, delta: { thinking: 'Think ' } }),
            sink({ type: 'message_update', message: { role: 'assistant' }, delta: { thinking: 'twice', text: 'Hello ' } }),
            sink({ type: 'message_update', message: { role: 'assistant' }, delta: { text: 'world' } }),
            sink({ type: 'message_end', message: { role: 'assistant', thinking: 'Think twice', text: 'Hello world', stop: 'stop' } }),
            sink({ type: 'message_end', message: { role: 'user', text: 'Next' } }),
        ];
        release();
        await Promise.all(pending);
        assert.equal(rows.size, 3, 'thinking, answer and next prompt each need exactly one row');
        assert.deepEqual([...rows.values()].map((s) => [s.seq, s.turn, s.text, s.status]), [
            [8, 3, 'Think twice', 'done'], [9, 3, 'Hello world', 'done'], [10, 4, 'Next', 'done'],
        ]);
        assert.deepEqual(deltas, [[8, 'Think '], [8, 'twice'], [9, 'Hello '], [9, 'world']]);
    }],
    ['a model may fire deltas without awaiting storage and completion still flushes them', async () => {
        const rows = new Map();
        const sink = createStepSink({
            append: async (s) => { await Promise.resolve(); rows.set(s.seq, { ...s }); },
            update: (seq, patch) => Object.assign(rows.get(seq), patch),
        });
        const out = await runLoop({ model: { complete: async ({ onDelta }) => { onDelta({ text: 'One ' }); onDelta({ text: 'answer' }); return { stop: 'stop' }; } }, onEvent: sink });
        assert.equal(out.stop, 'done');
        assert.equal(rows.size, 1);
        assert.equal(rows.get(1).text, 'One answer');
        assert.equal(rows.get(1).status, 'done');
    }],
    ['reused-delta: a delta object the model reuses before storage catches up streams each chunk once, in order', async () => {
        const rows = new Map(), deltas = [];
        let release;
        const blocked = new Promise((resolve) => { release = resolve; });
        const sink = createStepSink({
            startSeq: 8,
            append: async (s) => { rows.set(s.seq, { ...s }); },
            delta: async (seq, text) => { deltas.push([seq, text]); if (text === 'two ') await blocked; },
            update: (seq, patch) => Object.assign(rows.get(seq), patch),
        });
        const model = { complete: async ({ onDelta }) => {
            await onDelta({ text: 'One ' });
            const d = { text: 'two ' };
            const second = onDelta(d);
            d.text = 'three';
            const third = onDelta(d);
            release();
            await Promise.all([second, third]);
            return { stop: 'stop' };
        } };
        const out = await runLoop({ model, onEvent: sink });
        assert.equal(out.stop, 'done');
        assert.deepEqual(deltas, [[8, 'One '], [8, 'two '], [8, 'three']]);
        assert.equal(rows.get(8).text, 'One two three');
        assert.equal(rows.get(8).status, 'done');
    }],
    ['reused-delta: the sink copies a reused delta when called directly', async () => {
        const deltas = [];
        const sink = createStepSink({
            append: async () => { await Promise.resolve(); },
            delta: async (seq, text) => { deltas.push(text); },
        });
        const d = { thinking: 'a', text: 'x' };
        const first = sink({ type: 'message_update', message: { role: 'assistant' }, delta: d });
        d.thinking = 'b'; d.text = 'y';
        const second = sink({ type: 'message_update', message: { role: 'assistant' }, delta: d });
        await Promise.all([first, second]);
        assert.deepEqual(deltas, ['a', 'x', 'b', 'y']);
    }],
    ['tool completion follows its pending append and storage failures remain observable', async () => {
        const rows = new Map();
        const sink = createStepSink({
            append: async (s) => { await Promise.resolve(); if (s.text === 'bad') throw new Error('storage unavailable'); rows.set(s.seq, { ...s }); },
            update: (seq, patch) => Object.assign(rows.get(seq), patch),
        });
        const call = { id: 'tool1', name: 'lookup', input: {} };
        const failed = sink({ type: 'message_end', message: { role: 'user', text: 'bad' } });
        const checked = assert.rejects(failed, /storage unavailable/);
        const started = sink({ type: 'tool_start', toolCall: call });
        const ended = sink({ type: 'tool_end', toolCall: call, result: 'found', isError: false });
        await Promise.all([checked, started, ended]);
        assert.equal(rows.size, 1);
        assert.equal(rows.get(2).status, 'done');
        assert.equal(rows.get(2).result, 'found');
    }],
    ['reused-tool-payload: tool input and result changed after the call are stored as they were sent', async () => {
        const rows = new Map();
        const sink = createStepSink({
            append: async (s) => { await Promise.resolve(); if (s.text === 'bad') throw new Error('storage unavailable'); rows.set(s.seq, structuredClone(s)); },
            update: (seq, patch) => Object.assign(rows.get(seq), structuredClone(patch)),
        });
        const failed = sink({ type: 'message_end', message: { role: 'user', text: 'bad' } });
        const checked = assert.rejects(failed, /storage unavailable/);
        const call = { id: 'tool1', name: 'lookup', input: { query: 'two', filters: { tags: ['a'] } } };
        const started = sink({ type: 'tool_start', toolCall: call });
        call.input.query = 'three';
        call.input.filters.tags.push('b');
        const result = { hits: [{ title: 'first' }], total: 1 };
        const ended = sink({ type: 'tool_end', toolCall: call, result, isError: false });
        result.hits[0].title = 'changed';
        result.total = 9;
        await Promise.all([checked, started, ended]);
        assert.equal(rows.size, 1);
        assert.deepEqual(rows.get(2).tool_call, { name: 'lookup', input: { query: 'two', filters: { tags: ['a'] } } });
        assert.equal(rows.get(2).status, 'done');
        assert.deepEqual(rows.get(2).result, { hits: [{ title: 'first' }], total: 1 });
    }],
    ['reused-tool-payload: unchanged tool input and result are stored as sent', async () => {
        const rows = new Map();
        const sink = createStepSink({
            append: async (s) => { await Promise.resolve(); rows.set(s.seq, structuredClone(s)); },
            update: (seq, patch) => Object.assign(rows.get(seq), structuredClone(patch)),
        });
        const at = new Date('2027-01-01T00:00:00Z');
        const call = { id: 'tool1', name: 'lookup', input: { query: 'two', at } };
        const result = { hits: [{ title: 'first' }], note: null };
        await Promise.all([sink({ type: 'tool_start', toolCall: call }), sink({ type: 'tool_end', toolCall: call, result, isError: false })]);
        assert.deepEqual(rows.get(1).tool_call, { name: 'lookup', input: { query: 'two', at } });
        assert.deepEqual(rows.get(1).result, { hits: [{ title: 'first' }], note: null });
    }],
    ['reused-tool-payload: a message end whose tool calls are cleared after the call keeps its outcome', async () => {
        const rows = new Map();
        let release;
        const blocked = new Promise((resolve) => { release = resolve; });
        const sink = createStepSink({
            append: async (s) => { await blocked; rows.set(s.seq, { ...s }); },
            update: (seq, patch) => Object.assign(rows.get(seq), patch),
        });
        const first = sink({ type: 'message_end', message: { role: 'user', text: 'Go' } });
        const message = { role: 'assistant', text: 'Calling', stop: 'length', tool_calls: [{ id: 't1', name: 'lookup', input: {} }] };
        const ended = sink({ type: 'message_end', message });
        message.tool_calls.length = 0;
        release();
        await Promise.all([first, ended]);
        assert.equal(rows.get(2).text, 'Calling');
        assert.equal(rows.get(2).status, 'done');
    }],
]);
