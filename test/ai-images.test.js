'use strict';
// Images, adjustable (AI 12-13): ai.images draws a picture for a named job and reads and sets the owner's image budget,
// models and job policies; exchange.generateImage draws one through /v1/images/generations with the job named.
const assert = require('node:assert/strict');
const { createAiClient } = require('../src/ai');
const { createExchangeClient } = require('../src/exchange');

(async () => {
    const calls = [];
    const saved = { 'live.rundown.cover': { signed_out: { model: 'openvibe/auto', source: 'openvibe' }, signed_in: { model: 'openvibe/auto', source: 'openvibe' }, fallbacks: [{ model: 'gemini/gemini-2.5-flash-image', source: 'openvibe' }] } };
    const ai = createAiClient({ json: async (r) => { calls.push(r); return r.path === '/api/v1/admin/task-defaults' && !r.method ? { defaults: saved } : { ok: true }; } });

    await ai.images.generate({ task: 'live.rundown.cover', prompt: 'a goose on a lake', size: '1344x768', maxCostUsd: 0.05 });
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].path, '/api/v1/runs');
    assert.deepEqual(calls[0].json, { task: 'live.rundown.cover', input: { prompt: 'a goose on a lake', size: '1344x768', max_cost_usd: 0.05 } });
    assert.deepEqual(calls[0].query, { wait: 120000 }, 'a picture is waited for');
    await ai.images.generate({ prompt: 'a cat' });
    assert.equal(calls[1].json.task, 'image.generate', 'a person\'s own picture by default');

    await ai.images.overview();
    assert.equal(calls[2].path, '/api/v1/admin/console/images');
    await ai.images.budget({ dailyUsd: 1 });
    assert.deepEqual([calls[3].method, calls[3].path, calls[3].json], ['POST', '/api/v1/admin/console/images/budget', { daily_usd: 1, monthly_usd: null }]);
    await ai.images.model({ provider: 'gemini', model: 'gemini-2.5-flash-image', on: true, pricePerPictureUsd: 0.039 });
    assert.deepEqual(calls[4].json, { provider: 'gemini', model: 'gemini-2.5-flash-image', on: true, price_per_picture_usd: 0.039 });

    await ai.images.policy('live.rundown.cover', { prefer: 'quality', maxUsdPerPicture: 0.04, budgetUsdPerDay: 0.4 });
    const put = calls.find((c) => c.method === 'PUT');
    const value = put.json.defaults[0].value;
    assert.deepEqual(value.fallbacks, saved['live.rundown.cover'].fallbacks, 'the rest of the job\'s default is kept');
    assert.deepEqual([value.prefer, value.max_cost_usd, value.budget_usd_per_day], ['quality', 0.04, 0.4]);

    const sent = [];
    const ex = createExchangeClient({ developerKey: 'test', maxRetries: 0, fetchImpl: async (url, options) => { sent.push({ url, ...options }); return new Response('{"data":[{"b64_json":"AA=="}]}', { status: 200 }); } });
    const out = await ex.generateImage({ prompt: 'a goose', task: 'image.generate', size: '1024x1024', idempotencyKey: 'pic-1' });
    assert.ok(sent[0].url.endsWith('/v1/images/generations'));
    assert.deepEqual(JSON.parse(sent[0].body), { prompt: 'a goose', response_format: 'b64_json', task: 'image.generate', size: '1024x1024' });
    assert.equal(sent[0].headers['Idempotency-Key'], 'pic-1');
    assert.equal(out.data[0].b64_json, 'AA==');
    assert.throws(() => ex.generateImage({}), /prompt is required/);
    console.log('ai-images: ai.images (generate, overview, budget, model, policy) and exchange.generateImage keep their wire shape');
})().catch((e) => { console.error(e); process.exitCode = 1; });
