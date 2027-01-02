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
    ['reused-result-bytes: typed views, a DataView and an ArrayBuffer changed after the call are stored as they were sent', async () => {
        const rows = new Map();
        const sink = createStepSink({
            append: async (s) => { await Promise.resolve(); if (s.text === 'bad') throw new Error('storage unavailable'); rows.set(s.seq, structuredClone(s)); },
            update: (seq, patch) => Object.assign(rows.get(seq), structuredClone(patch)),
        });
        const failed = sink({ type: 'message_end', message: { role: 'user', text: 'bad' } });
        const checked = assert.rejects(failed, /storage unavailable/);
        const key = Uint8Array.of(1, 2);
        const call = { id: 'tool1', name: 'lookup', input: { key } };
        const started = sink({ type: 'tool_start', toolCall: call });
        key[0] = 5;
        const raw = new ArrayBuffer(2);
        const view = new DataView(new ArrayBuffer(4), 1, 2);
        view.setUint8(0, 3);
        const buf = Buffer.from([4]);
        const result = { bytes: Uint8Array.of(7), raw, view, buf };
        const ended = sink({ type: 'tool_end', toolCall: call, result, isError: false });
        result.bytes[0] = 9;
        new Uint8Array(raw)[0] = 9;
        view.setUint8(0, 9);
        buf[0] = 9;
        await Promise.all([checked, started, ended]);
        assert.equal(rows.get(2).status, 'done');
        assert.deepEqual([...rows.get(2).tool_call.input.key], [1, 2]);
        const got = rows.get(2).result;
        assert.equal(got.bytes[0], 7);
        assert.equal(new Uint8Array(got.raw)[0], 0);
        assert.equal(got.view.byteLength, 2);
        assert.equal(got.view.getUint8(0), 3);
        assert.deepEqual([...got.buf], [4]);
    }],
    ['reused-result-bytes: unchanged bytes are stored as sent, and a Buffer stays a Buffer', async () => {
        const rows = new Map(), seen = [];
        const sink = createStepSink({
            append: async (s) => { await Promise.resolve(); rows.set(s.seq, structuredClone(s)); },
            update: (seq, patch) => { seen.push(patch.result); Object.assign(rows.get(seq), structuredClone(patch)); },
        });
        const call = { id: 'tool1', name: 'lookup', input: {} };
        const result = { bytes: Uint8Array.of(7), buf: Buffer.from('hi') };
        await Promise.all([sink({ type: 'tool_start', toolCall: call }), sink({ type: 'tool_end', toolCall: call, result, isError: false })]);
        assert.equal(rows.get(1).result.bytes[0], 7);
        assert.ok(seen[0].bytes instanceof Uint8Array);
        assert.notEqual(seen[0].bytes.buffer, result.bytes.buffer);
        assert.ok(Buffer.isBuffer(seen[0].buf));
        assert.equal(seen[0].buf.toString(), 'hi');
    }],
    ['reused-result-wrapper: a class instance and a Map changed after the call are stored as they were sent', async () => {
        class Wrapper {
            constructor(bytes) { this.bytes = bytes; this.total = 1; }
        }
        const rows = new Map(), seen = [];
        const sink = createStepSink({
            append: async (s) => { await Promise.resolve(); rows.set(s.seq, { ...s }); },
            update: async (seq, patch) => { seen.push(patch.result); Object.assign(rows.get(seq), patch); },
        });
        const inputWrapper = new Wrapper(Uint8Array.of(1));
        const call = { id: 'tool1', name: 'lookup', input: { wrapper: inputWrapper } };
        const started = sink({ type: 'tool_start', toolCall: call });
        inputWrapper.bytes[0] = 9;
        inputWrapper.total = 9;
        const wrapper = new Wrapper(Uint8Array.of(1));
        wrapper.me = wrapper;
        const result = { wrapper, byId: new Map([['a', { hits: 1 }]]), tags: new Set(['x']) };
        const ended = sink({ type: 'tool_end', toolCall: call, result, isError: false });
        wrapper.bytes[0] = 9;
        wrapper.total = 9;
        result.byId.get('a').hits = 9;
        result.byId.set('b', { hits: 2 });
        result.tags.add('y');
        await Promise.all([started, ended]);
        const input = rows.get(1).tool_call.input.wrapper;
        assert.ok(input instanceof Wrapper);
        assert.notEqual(input, inputWrapper);
        assert.equal(input.total, 1);
        assert.equal(input.bytes[0], 1);
        assert.notEqual(input.bytes.buffer, inputWrapper.bytes.buffer);
        const got = seen[0];
        assert.ok(got.wrapper instanceof Wrapper);
        assert.notEqual(got.wrapper, wrapper);
        assert.equal(got.wrapper.total, 1);
        assert.equal(got.wrapper.bytes[0], 1);
        assert.notEqual(got.wrapper.bytes.buffer, wrapper.bytes.buffer);
        assert.equal(got.wrapper.me, got.wrapper);
        assert.ok(got.byId instanceof Map);
        assert.notEqual(got.byId, result.byId);
        assert.equal(got.byId.get('a').hits, 1);
        assert.equal(got.byId.has('b'), false);
        assert.ok(got.tags instanceof Set);
        assert.notEqual(got.tags, result.tags);
        assert.deepEqual([...got.tags], ['x']);
    }],
    ['built-in-result: a URL and a class with private fields are kept as they are, so a JSON store and the run still work', async () => {
        class Secretive {
            #hits;
            constructor(hits) { this.#hits = hits; }
            get hits() { return this.#hits; }
            toJSON() { return { hits: this.#hits }; }
        }
        const stored = [];
        const sink = createStepSink({
            append: async () => {},
            update: async (seq, patch) => { stored.push(JSON.stringify(patch.result)); },
        });
        const link = new URL('https://example.com/a?q=1');
        const counter = new Secretive(3);
        let calls = 0;
        const out = await runLoop({
            model: { complete: async () => (calls++ ? { text: 'ok' } : { tool_calls: [{ id: 't1', name: 'look', input: {} }] }) },
            tools: [{ name: 'look', run: async () => ({ link, counter }) }],
            onEvent: sink,
        });
        assert.equal(out.stop, 'done', out.error && out.error.message);
        assert.deepEqual(stored.map((s) => JSON.parse(s)), [{ link: 'https://example.com/a?q=1', counter: { hits: 3 } }]);
        const seen = [];
        const direct = createStepSink({ append: async () => {}, update: async (seq, patch) => { seen.push(patch.result); } });
        const call = { id: 'tool1', name: 'look', input: {} };
        await direct({ type: 'tool_start', toolCall: call });
        await direct({ type: 'tool_end', toolCall: call, result: { link, counter }, isError: false });
        assert.equal(seen[0].link, link);
        assert.equal(seen[0].counter, counter);
        assert.equal(seen[0].counter.hits, 3);
    }],
    ['error-result: an Error keeps its message and stack, and a copied instance keeps its non-enumerable properties', async () => {
        class Tally {
            constructor() {
                this.total = 1;
                Object.defineProperty(this, 'history', { value: [1], enumerable: false, writable: true, configurable: true });
            }
        }
        const seen = [];
        const sink = createStepSink({ append: async () => {}, update: async (seq, patch) => { seen.push(patch.result); } });
        const call = { id: 'tool1', name: 'look', input: {} };
        const failure = new Error('boom');
        const tally = new Tally();
        const started = sink({ type: 'tool_start', toolCall: call });
        const ended = sink({ type: 'tool_end', toolCall: call, result: { failure, tally }, isError: false });
        tally.history.push(2);
        tally.total = 2;
        await Promise.all([started, ended]);
        const got = seen[0];
        assert.ok(got.failure instanceof Error);
        assert.equal(got.failure.message, 'boom');
        assert.equal(typeof got.failure.stack, 'string');
        assert.ok(got.failure.stack.includes('boom'));
        assert.ok(got.tally instanceof Tally);
        assert.notEqual(got.tally, tally);
        assert.equal(got.tally.total, 1);
        assert.deepEqual(got.tally.history, [1]);
        assert.equal(Object.getOwnPropertyDescriptor(got.tally, 'history').enumerable, false);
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
