'use strict';
// openvibe-sdk/confirmations (0.208.0): the person's one-time confirmations on OpenVibe.Network.
const assert = require('node:assert/strict');
const { createConfirmationsClient } = require('../src/confirmations');

(async () => {
    const seen = [];
    const store = { adult: { confirmed_at: '2026-12-12T09:00:00.000Z', version: 1 }, 'quest.rules': { confirmed_at: '2026-12-12T09:01:00.000Z', version: 1 } };
    const client = { json: async (o) => {
        seen.push(o);
        if (o.method === 'PUT') { const k = decodeURIComponent(o.path.split('/').pop()); store[k] = { confirmed_at: 'now', version: o.json.version || 1 }; return { kind: k, confirmed: true, confirmed_at: 'now' }; }
        if (o.method === 'DELETE') { const k = decodeURIComponent(o.path.split('/').pop()); delete store[k]; return { kind: k, confirmed: false }; }
        return { confirmations: { ...store } };
    } };
    const c = createConfirmationsClient(client);
    assert.deepEqual(Object.keys(await c.list()).sort(), ['adult', 'quest.rules']);
    assert.equal(seen[0].service, 'network');
    assert.equal(seen[0].audience, 'openvibe.network');
    assert.equal(seen[0].path, '/api/v1/me/confirmations');
    assert.equal(await c.has('adult'), true);
    assert.equal(await c.has('flashing'), false);
    assert.equal(await c.has('quest.rules', { version: 2 }), false, 'a newer version of the question asks again');
    const put = await c.confirm('flashing', { site: 'openvibe.video' });
    assert.deepEqual(put, { kind: 'flashing', confirmed: true, confirmed_at: 'now' });
    assert.deepEqual(seen.at(-1).json, { confirm: true, site: 'openvibe.video' });
    assert.equal(seen.at(-1).path, '/api/v1/me/confirmations/flashing');
    assert.equal(await c.has('flashing'), true);
    await c.withdraw('flashing');
    assert.equal(await c.has('flashing'), false);
    assert.throws(() => c.confirm('Bad Kind'), /a kind is lower-case/);
    assert.throws(() => c.withdraw('../adult'), /a kind is lower-case/);
    console.log('confirmations: list, has (with versions), confirm with site, withdraw, kinds checked before any request');
})().catch((e) => { console.error(e); process.exit(1); });
