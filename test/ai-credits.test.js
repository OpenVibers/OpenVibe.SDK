'use strict';
// Plan credits (AI 12-13): ai.credits.list reads each plan credit's use, pace and next grant; ai.credits.set records one.
const assert = require('node:assert/strict');
const { createAiClient } = require('../src/ai');

(async () => {
    const calls = [];
    const ai = createAiClient({ json: async (r) => { calls.push(r); return { ok: true }; } });
    await ai.credits.list();
    assert.equal(calls[0].path, '/api/v1/admin/console/credits');
    assert.equal(calls[0].method, undefined);
    await ai.credits.set({ provider: 'anthropic', monthlyUsd: 200, resetsDay: 7, label: 'Claude Max 20x monthly API credits' });
    assert.deepEqual([calls[1].method, calls[1].path], ['POST', '/api/v1/admin/console/credits']);
    assert.deepEqual(calls[1].json, { provider_key: 'anthropic', monthly_usd: 200, resets_day: 7, label: 'Claude Max 20x monthly API credits', source_url: null, status: 'active' });
    console.log('ai-credits: list and set keep their wire shape');
})().catch((e) => { console.error(e); process.exitCode = 1; });
