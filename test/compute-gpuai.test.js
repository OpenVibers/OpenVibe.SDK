'use strict';
// GPU.ai (2026-12-05, the owner: "add this service as well to the AI GPU systems we have"): public catalogue,
// create answers with an operation, health and release resolve it to the instance.
const assert = require('node:assert/strict');
const { createProviders } = require('../src/compute');
(async () => {
    const calls = [];
    let opState = { operation_id: 'op1', state: 'pending', resource_id: null };
    const fetch = async (url, opts = {}) => {
        calls.push({ url, ...opts });
        let body = {};
        if (url.endsWith('/v1/gpu-types')) body = { data: [{ gpu_type: 'rtx_4090', vram_gb: 24 }, { gpu_type: 'h100_sxm', vram_gb: 80 }] };
        else if (url.includes('/v1/pricing')) body = url.includes('cursor=') ? { data: [{ gpu_type: 'h100_sxm', gpu_count: 2, region: 'us-west', price_per_hour: 10.5, available: 3, ram_gb: 200, offering_id: 'off-h', capacity_class: 'secure' }], next_cursor: null }
            : { data: [{ gpu_type: 'rtx_4090', gpu_count: 1, region: 'us-east', price_per_hour: 0.38, available: 4, ram_gb: 30, offering_id: 'off-4090', community: true, deployment_type: 'container' },
                { gpu_type: 'rtx_4090', gpu_count: 1, region: 'eu-west', price_per_hour: 0.4, available: 0, offering_id: 'off-none' }], next_cursor: 'c2' };
        else if (url.endsWith('/v1/instances') && opts.method === 'POST') body = { operation_id: 'op1', kind: 'instance.create', state: 'pending', resource_id: null };
        else if (url.endsWith('/v1/operations/op1/cancel')) body = {};
        else if (url.endsWith('/v1/operations/op1')) body = opState;
        else if (url.endsWith('/v1/instances/ins_9') && opts.method === 'DELETE') body = {};
        else if (url.endsWith('/v1/instances/ins_9')) body = { id: 'ins_9', status: 'running' };
        return { ok: true, status: opts.method === 'POST' || opts.method === 'DELETE' ? 202 : 200, json: async () => body };
    };
    const g = createProviders({ fetch, config: { gpuai: { key: 'gpuai_live_stub' } }, now: () => 100 }).gpuai;

    const qs = await g.quote();
    assert.equal(qs.length, 2, 'both pages read; an offering with nothing available is left out');
    const q = qs.find((x) => x.id === 'off-4090');
    assert.equal(q.hourly, 0.38); assert.equal(q.gpu_mb, 24 * 1024); assert.equal(q.capacity, 'community');
    assert.equal(q.billing_seconds, 1); assert.equal(q.region, 'us-east'); assert.equal(q.expires_at, 60100);
    assert.equal(qs.find((x) => x.id === 'off-h').gpu_mb, 160 * 1024, 'two H100s: the whole offering');
    assert.equal((await g.quote({ gpu_mb: 40 * 1024 })).length, 1, 'a VRAM need filters');
    assert.ok(!calls.filter((c) => c.url.includes('/pricing') || c.url.includes('/gpu-types')).some((c) => c.headers && c.headers.Authorization), 'the catalogue needs no key');

    const r = await g.provision(q, { label: 'job-1', image: 'ghcr.io/openvibers/link:1', runtime_ms: 90 * 60000, command: 'link up' });
    assert.equal(r.id, 'op:op1');
    const create = calls.find((c) => c.url.endsWith('/v1/instances') && c.method === 'POST');
    const sent = JSON.parse(create.body);
    assert.deepEqual([sent.gpu_type, sent.gpu_count, sent.tier, sent.offering_id, sent.max_price_per_hour, sent.auto_terminate_hours],
        ['rtx_4090', 1, 'on_demand', 'off-4090', 0.38, 2]);
    assert.deepEqual(sent.cmd, ['sh', '-c', 'link up']);
    assert.equal(create.headers['Idempotency-Key'], 'ov-job-1'); assert.equal(create.headers.Authorization, 'Bearer gpuai_live_stub');

    assert.deepEqual(await g.health(r.id), { state: 'allocating', deleted: false }, 'still allocating');
    opState = { ...opState, state: 'succeeded', resource_id: 'ins_9' };
    assert.deepEqual(await g.health(r.id), { state: 'running', deleted: false }, 'the operation names its instance');
    await g.release(r.id);
    assert.ok(calls.some((c) => c.url.endsWith('/v1/instances/ins_9') && c.method === 'DELETE'), 'release deletes the instance');

    opState = { operation_id: 'op1', state: 'pending', resource_id: null };
    await g.release('op:op1');
    assert.ok(calls.some((c) => c.url.endsWith('/v1/operations/op1/cancel')), 'release before allocation cancels the operation');
    opState = { operation_id: 'op1', state: 'failed', resource_id: null };
    assert.equal((await g.health('op:op1')).deleted, true, 'a failed create counts as gone');

    await assert.rejects(createProviders({ fetch }).gpuai.provision(q, { image: 'x' }), /key/);
    console.log('gpu.ai provider: passed');
})().catch((e) => { console.error(e); process.exit(1); });
