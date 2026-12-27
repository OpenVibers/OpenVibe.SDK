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
]);
