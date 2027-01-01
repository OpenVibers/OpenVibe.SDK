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
]);
