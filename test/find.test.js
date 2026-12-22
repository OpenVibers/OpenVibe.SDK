'use strict';
// OpenVibe Find in the SDK: exchange.find posts to OpenVibe.AI's /v1/find once (it is charged, so never retried) and
// checks the request first; openvibe-sdk/find reads the answer (150 pairs confirmed, the page that says 30 kept beside
// it) and fakes it for tests (a photo of nothing names nothing, and the photo's bytes are never kept). The browser
// bundle has the same module.
const assert = require('node:assert/strict');
const { createExchangeClient, ExchangeError } = require('../src/exchange');
const find = require('../src/find');
const sdk = require('../index');

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

(async () => {
    // 1. exchange.find: one POST to /v1/find with the request as given, and the profiles list.
    const calls = [];
    let status = 200;
    const fetchImpl = async (url, init) => {
        calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization });
        if (String(url).endsWith('/v1/find/profiles')) return json(200, { data: [{ id: 'shoe_release', fields: [] }], types: ['text'] });
        if (status !== 200) return json(status, { detail: 'busy' });
        return json(200, { ...find.FIND_FIXTURES.sonicTimberland, receipt: { engine: 'find', profile: 'shoe_release', cost_usd: 0.012 } });
    };
    const input = { url: 'https://www.instagram.com/p/example/', q: 'limited to 150 pairs?', profile: 'shoe_release', region: 'JP' };

    // Find is off until it is given an origin: the Exchange's ingress (api.openvibe.exchange) answers 404 for /v1/find
    // today, so a client made with the defaults refuses and sends nothing, rather than a request that cannot land.
    const plain = createExchangeClient({ developerKey: 'test-key', maxRetries: 3, retryBaseMs: 0, fetchImpl });
    await assert.rejects(plain.find(input), (err) => err instanceof TypeError && /findUrl/.test(err.message));
    await assert.rejects(plain.find.profiles(), (err) => err instanceof TypeError && /findUrl/.test(err.message));
    assert.equal(calls.length, 0, 'nothing is sent to an ingress that does not serve /v1/find');
    assert.throws(() => createExchangeClient({ developerKey: 'test-key', findUrl: 'ftp://find.example', fetchImpl }), /findUrl is an http\(s\) origin/);

    const exchange = createExchangeClient({ developerKey: 'test-key', findUrl: 'https://find.example.test/', maxRetries: 3, retryBaseMs: 0, fetchImpl });
    const answer = await exchange.find(input);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'https://find.example.test/v1/find', 'the call goes to the origin given, not the Exchange\'s default');
    assert.deepEqual(calls[0].body, input);
    assert.equal(calls[0].auth, 'Bearer test-key');
    assert.equal(answer.receipt.engine, 'find');
    const profiles = await exchange.find.profiles();
    assert.equal(profiles.data[0].id, 'shoe_release');
    assert.equal(calls[1].method, 'GET');
    assert.equal(calls[1].url, 'https://find.example.test/v1/find/profiles');

    // A busy server is not asked again: a find is charged what ran.
    status = 503;
    calls.length = 0;
    await assert.rejects(exchange.find({ q: 'sonic timberland boot' }), (err) => err instanceof ExchangeError && err.status === 503);
    assert.equal(calls.length, 1, 'a find is never retried');
    status = 200;

    // A request with nothing to go by, or a malformed photo, is refused before anything is sent.
    calls.length = 0;
    for (const bad of [{}, { profile: 'shoe_release' }, { q: '' }, { q: 'x'.repeat(501) }, { image: { url: 'a', data_url: 'b' } }, { image: 'data:image/png;base64,AA' }, { q: 'x', stream: true }, null]) {
        await assert.rejects(exchange.find(bad), TypeError, JSON.stringify(bad));
    }
    assert.equal(calls.length, 0, 'nothing was sent for a bad request');

    // 2. Reading the answer: the boot from real pages.
    assert.equal(find.recognised(answer), true);
    const boot = answer.things[0];
    assert.equal(find.confirmedValue(boot, 'pairs'), 150, 'the maker and a second site say 150');
    assert.deepEqual(find.disagreements(boot), [{ field: 'pairs', value: 150, status: 'confirmed', others: [{ value: 30, status: 'reported', sources: [3] }] }]);
    assert.equal(answer.sources[2].url, 'https://www.soleretriever.com/', 'the page that says 30 stays visible');
    assert.equal(find.factText(find.factOf(boot, 'price').value), 'JPY 39,600');
    assert.equal(find.factText(1500), '1,500');
    // A price is shown with every decimal it has: USD 0.125 is never 0.13, nor 0.1234 shown as 0.123.
    assert.equal(find.factText({ amount: 0.125, currency: 'USD' }), 'USD 0.125');
    assert.equal(find.factText({ amount: 1234.5678, currency: 'EUR' }), 'EUR 1,234.5678');
    assert.equal(find.factText({ amount: 0.0000001, currency: 'USD' }), 'USD 0.0000001');
    assert.equal(find.factText({ amount: 12, currency: null }), '12');
    assert.equal(find.factText(0.1234), '0.1234');
    assert.equal(find.factText(null), '');
    assert.equal(find.factOf(boot, 'style_code'), null);
    assert.equal(find.confirmedValue({ facts: [{ field: 'pairs', value: 30, status: 'reported', sources: [3] }] }, 'pairs'), null, 'a reported value is not confirmed');
    assert.equal(find.recognised({ things: [], gaps: ['x'] }), false);
    assert.equal(find.recognised(null), false);

    // 3. The fake: the boot by its words, nothing for a photo it has no fixture for, and no photo kept.
    const fake = find.createFindFake();
    const byWords = await fake.find({ q: 'Sonic x Timberland 6-inch', profile: 'shoe_release' });
    assert.equal(find.confirmedValue(byWords.things[0], 'pairs'), 150);
    assert.deepEqual(byWords.receipt, { engine: 'find', profile: 'shoe_release', cost_usd: 0, fake: true });
    byWords.things[0].facts.length = 0;
    const again = await fake.find({ url: 'https://www.timberland.co.jp/sonic' });
    assert.ok(again.things[0].facts.length > 0, 'each answer is a fresh copy');
    const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const nothing = await fake.find({ image: { data_url: photo }, profile: 'shoe_release' });
    assert.equal(find.recognised(nothing), false, 'a photo of no shoe names nothing');
    assert.deepEqual(nothing.gaps, ['Nothing in the photo could be named.']);
    assert.deepEqual(nothing.seen, { recognised: false });
    assert.deepEqual((await fake.find({ q: 'a kettle' })).gaps, ['No page said enough about it.']);
    assert.deepEqual(fake.calls[2], { profile: 'shoe_release', image: { given: true } });
    assert.ok(!JSON.stringify(fake.calls).includes('iVBOR'), 'the fake keeps no photo');
    await assert.rejects(fake.find({ profile: 'any' }), TypeError, 'the fake checks requests as the client does');
    const own = find.createFindFake({ answers: { qwen: { things: [{ name: 'Qwen 4', facts: [] }], sources: [], gaps: [] } } });
    assert.equal((await own.find({ q: 'new Qwen model' })).things[0].name, 'Qwen 4');
    assert.equal(find.recognised(await own.find({ q: 'timberland' })), false, 'own answers replace the defaults');
    assert.ok((await fake.profiles()).data.some((p) => p.id === 'shoe_release'));

    // 4. Every entry has it: the package root, the ESM file and the browser bundle.
    assert.equal(sdk.find.createFindFake, find.createFindFake);
    const esm = await import('../esm/find.mjs');
    assert.equal(typeof esm.createFindFake, 'function');
    const browser = await import('../browser/openvibe-sdk.mjs');
    assert.equal(browser.find.confirmedValue(browser.find.FIND_FIXTURES.sonicTimberland.things[0], 'pairs'), 150);
    assert.equal(browser.find.factText({ amount: 0.125, currency: 'USD' }), 'USD 0.125', 'the bundle has the same money text');

    console.log('find: ok');
})().catch((err) => { console.error(err); process.exit(1); });
