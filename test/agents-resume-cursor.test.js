'use strict';
const assert = require('node:assert/strict');
const { run, stubServer } = require('./helpers');
const { createClient } = require('../src/core');
const { createAgentsClient } = require('../src/agents');

const frame = (id, type, explicit = true) => `id: ${id}\n${explicit ? `event: ${type}\n` : ''}data: ${JSON.stringify({ type, step: { seq: Number(id) } })}\n\n`;
run([
    ['snapshots ahead of replayed steps do not hide steps or same-id deltas', async () => {
        const srv = await stubServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end(frame(9, 'run') + frame(4, 'step') + frame(4, 'delta') + frame(4, 'step') + frame(5, 'step') + frame(9, 'end'));
        });
        try {
            const client = createAgentsClient(createClient({ baseUrls: { network: srv.url }, token: 'test' }));
            const seen = [];
            for await (const e of client.runs.events('r1', { after: 3 })) seen.push(`${e.event}:${e.id}`);
            assert.deepEqual(seen, ['run:9', 'step:4', 'delta:4', 'step:5', 'end:9']);
        } finally { await srv.close(); }
    }],
    ...['run', 'delta', 'approval'].map((type) => [`reconnect after ${type} resumes from the delivered step, including data-only event types`, async () => {
        const headers = [];
        const srv = await stubServer((req, res) => {
            headers.push(req.headers['last-event-id']);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            if (headers.length === 1) res.end(frame(4, 'step') + frame(9, type) + frame('snapshot', type, false));
            else res.end(frame(4, 'step') + frame(5, 'step') + frame(9, 'end'));
        });
        try {
            const client = createAgentsClient(createClient({ baseUrls: { network: srv.url }, token: 'test' }));
            const seen = [];
            for await (const e of client.runs.events('r1', { after: 3, reconnectDelayMs: 1 })) seen.push(`${e.event}:${e.id}`);
            assert.deepEqual(headers, ['3', '4']);
            assert.deepEqual(seen, ['step:4', `${type}:9`, `${type}:snapshot`, 'step:5', 'end:9']);
        } finally { await srv.close(); }
    }]),
    ['undelivered-step-not-acked: a step frame without its step keeps the cursor at the last delivered step', async () => {
        const headers = [];
        const srv = await stubServer((req, res) => {
            headers.push(req.headers['last-event-id']);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            if (headers.length === 1) res.end(frame(4, 'step') + 'id: 5\nevent: step\ndata: {"type":"step"}\n\n' + frame(6, 'step'));
            else res.end(frame(5, 'step') + frame(6, 'step') + frame(9, 'end'));
        });
        try {
            const client = createAgentsClient(createClient({ baseUrls: { network: srv.url }, token: 'test' }));
            const steps = [];
            const done = await client.runs.follow('r1', { after: 3, reconnectDelayMs: 0, onStep: (s) => steps.push(s.seq) });
            assert.deepEqual(headers, ['3', '4']);
            assert.deepEqual(steps, [4, 5, 6]);
            assert.deepEqual(done, { status: null });
        } finally { await srv.close(); }
    }],
    ...[
        ['an array', []],
        ['an object without a seq', {}],
        ['a seq that is not a whole number', { seq: '5' }],
        ['another step\'s seq', { seq: 7 }],
        ['an earlier step\'s seq', { seq: 4 }],
    ].map(([what, step]) => [`invalid-step-seq-not-acked: a step frame whose step is ${what} is neither delivered nor acknowledged`, async () => {
        const headers = [];
        const srv = await stubServer((req, res) => {
            headers.push(req.headers['last-event-id']);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            if (headers.length === 1) res.end(frame(4, 'step') + `id: 5\nevent: step\ndata: ${JSON.stringify({ type: 'step', step })}\n\n` + frame(6, 'step'));
            else res.end(frame(4, 'step') + frame(5, 'step') + frame(6, 'step') + frame(9, 'end'));
        });
        try {
            const client = createAgentsClient(createClient({ baseUrls: { network: srv.url }, token: 'test' }));
            const steps = [];
            const done = await client.runs.follow('r1', { after: 3, reconnectDelayMs: 0, onStep: (s) => steps.push(s.seq) });
            assert.deepEqual(headers, ['3', '4']);
            assert.deepEqual(steps, [4, 5, 6]);
            assert.deepEqual(done, { status: null });
        } finally { await srv.close(); }
    }]),
    ['a step frame without an id is delivered only with a well-formed step', async () => {
        const headers = [];
        const srv = await stubServer((req, res) => {
            headers.push(req.headers['last-event-id']);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            if (headers.length === 1) res.end(frame(4, 'step') + `event: step\ndata: ${JSON.stringify({ type: 'step', step: [] })}\n\n`);
            else res.end(frame(5, 'step') + frame(9, 'end'));
        });
        try {
            const client = createAgentsClient(createClient({ baseUrls: { network: srv.url }, token: 'test' }));
            const steps = [];
            await client.runs.follow('r1', { after: 3, reconnectDelayMs: 0, onStep: (s) => steps.push(s.seq) });
            assert.deepEqual(headers, ['3', '4']);
            assert.deepEqual(steps, [4, 5]);
        } finally { await srv.close(); }
    }],
    ['a step frame that never carries its step ends in a network error instead of skipping it', async () => {
        const headers = [];
        const srv = await stubServer((req, res) => {
            headers.push(req.headers['last-event-id']);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('id: 5\nevent: step\ndata: not json\n\n');
        });
        try {
            const client = createAgentsClient(createClient({ baseUrls: { network: srv.url }, token: 'test' }));
            await assert.rejects(async () => { for await (const _e of client.runs.events('r1', { after: 4, reconnectDelayMs: 0, maxReconnects: 2 })) { /* none */ } },
                (err) => err.code === 'sdk.network_error');
            assert.deepEqual(headers, ['4', '4', '4']);
        } finally { await srv.close(); }
    }],
]);
