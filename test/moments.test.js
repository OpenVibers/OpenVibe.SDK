'use strict';
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const OTHER = 'med_11111111111111111111111111';
const moment = (over = {}) => ({ id: 'hl_0123456789abcdef0123', object_id: OBJECT, from_ms: 5000, to_ms: 35000, score: 72, reasons: ['speech 80%', '2 timeline markers'], ...over });
const document = (over = {}) => ({
    object_id: OBJECT, revision: 9, from_ms: 0, to_ms: 60000, bucket_ms: 5000, window_ms: 30000,
    tracks: { speech: { available: true }, sound: { available: true }, markers: { available: true } },
    moments: [moment()], ...over,
});
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

async function runSuite(mod, label) {
    const { createClient } = mod;
    const isErr = (e, code, status) => e && e.name === 'OpenVibeError' && e.code === code && (status === undefined || e.status === status);
    // No fallback to the internal source: a missing namespace or client.moments facade must fail here.
    assert.ok(mod.moments && typeof mod.moments.createMomentsClient === 'function', `${label}: exposes the moments namespace`);
    const { createMomentsClient } = mod.moments;
    const momentsOf = (c) => c.moments(OBJECT);
    const seen = [];
    const make = (reply) => createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token', retries: 0,
        fetch: async (url, init) => { seen.push({ url: String(url), init }); return typeof reply === 'function' ? reply(seen[seen.length - 1]) : reply; },
    });

    {
        // public-entrypoints: client.moments(objectId) is the published facade and binds the same client.
        const client = make(json(document()));
        assert.strictEqual(typeof client.moments, 'function', `${label}: createClient() has client.moments(objectId)`);
        const bound = client.moments(OBJECT);
        assert.ok(Object.isFrozen(bound));
        assert.strictEqual(bound.objectId, OBJECT);
        assert.deepStrictEqual(Object.keys(bound).sort(), Object.keys(createMomentsClient(client, OBJECT)).sort());
        assert.throws(() => client.moments('med_bad'), TypeError);
        seen.length = 0;
        assert.deepStrictEqual(await bound.get(), document());
        assert.strictEqual(new URL(seen[0].url).pathname, `/v1/moments/${OBJECT}`);
    }
    {
        seen.length = 0;
        const client = make(json(document()));
        const out = await createMomentsClient(client, OBJECT).get();
        assert.deepStrictEqual(out, document());
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, `https://media.example/v1/moments/${OBJECT}`);
        assert.strictEqual(url.search, '');
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer owner-token');
        assert.strictEqual(seen[0].init.headers.get('accept'), 'application/json');
    }
    {
        seen.length = 0;
        const client = make(() => json(document()));
        await momentsOf(client).get({ limit: 5, windowMs: 45000, minScore: 10, fromMs: 1000, toMs: 20000 });
        const url = new URL(seen[0].url);
        assert.strictEqual(url.searchParams.get('limit'), '5');
        assert.strictEqual(url.searchParams.get('window_ms'), '45000');
        assert.strictEqual(url.searchParams.get('min_score'), '10');
        assert.strictEqual(url.searchParams.get('from'), '1000');
        assert.strictEqual(url.searchParams.get('to'), '20000');
        await momentsOf(client).get({ limit: 1 });
        assert.strictEqual(new URL(seen[1].url).search, '?limit=1');
    }
    {
        seen.length = 0;
        const client = make(new Response('', { status: 500 }));
        for (const badId of ['med_bad', 'x', null, undefined, 12]) assert.throws(() => createMomentsClient(client, badId), TypeError);
        assert.throws(() => createMomentsClient(null, OBJECT), TypeError);
        const m = momentsOf(client);
        const bad = [{ limit: 0 }, { limit: 21 }, { limit: 1.5 }, { limit: '3' }, { windowMs: 4999 }, { windowMs: 300001 }, { minScore: -1 }, { minScore: 101 }, { fromMs: -1 }, { fromMs: 1.5 }, { toMs: -5 }, { fromMs: 10, toMs: 10 }, { fromMs: 20, toMs: 10 }];
        for (const opts of bad) await assert.rejects(() => m.get(opts), TypeError, JSON.stringify(opts));
        assert.strictEqual(seen.length, 0, 'argument checks run before any network call');
    }
    {
        const good = document();
        const bad = [
            json(document({ object_id: OTHER })),
            json(document({ revision: -1 })),
            json(document({ from_ms: 500, to_ms: 500 })),
            json(document({ bucket_ms: 500 })),
            json(document({ window_ms: 1000 })),
            json(document({ tracks: { speech: { available: true }, sound: { available: true } } })),
            json(document({ tracks: { speech: { available: 'yes' }, sound: { available: true }, markers: { available: true } } })),
            json(document({ tracks: { speech: { available: true, reason: '' }, sound: { available: true }, markers: { available: true } } })),
            json(document({ moments: [moment({ object_id: OTHER })] })),
            json(document({ moments: [moment({ id: 'bad' })] })),
            json(document({ moments: [moment({ score: 101 })] })),
            json(document({ moments: [moment({ from_ms: 35000, to_ms: 35000 })] })),
            json(document({ moments: [moment({ from_ms: 0, to_ms: 90000 })] })),
            json(document({ moments: [moment({ reasons: 'speech' })] })),
            json(document({ moments: [moment({ extra: 1 })] })),
            json(document({ extra: 1 })),
            json(document({ moments: Array.from({ length: 21 }, (_, i) => moment({ id: `hl_${String(i).padStart(20, '0')}` })) })),
            json(good, 201),
            new Response(JSON.stringify(good), { status: 200, headers: { 'content-type': 'text/plain' } }),
            new Response('{nope', { status: 200, headers: { 'content-type': 'application/json' } }),
        ];
        for (const reply of bad) {
            const client = make(reply);
            await assert.rejects(() => momentsOf(client).get(), (err) => isErr(err, 'sdk.bad_response'));
        }
    }
    {
        const good = document({ tracks: { speech: { available: false, reason: 'transcript_missing' }, sound: { available: false, reason: 'transcript_missing' }, markers: { available: true } }, moments: [] });
        const client = make(json(good));
        assert.deepStrictEqual(await momentsOf(client).get({ minScore: 0 }), good);
    }
    {
        const client = make(json({ status: 404, title: 'Not found', code: 'resource.not_found', detail: 'Moments not found' }, 404));
        await assert.rejects(() => momentsOf(client).get(), (err) => isErr(err, 'resource.not_found', 404));
    }
    console.log(`moments sdk (${label}): query bounds/serialization, validated document (tracks/moments/bounds), refusals and browser bundle pass`);
}

/** public-entrypoints: what a consumer imports by package name, not the internal source path. */
async function publicEntrypoints() {
    const pkg = require('../package.json');
    assert.deepStrictEqual(pkg.exports['./moments'], {
        types: './types/moments.d.ts', browser: './src/moments.js', import: './esm/moments.mjs', default: './src/moments.js',
    }, 'package.json exports ./moments');
    const src = require('../src/moments');
    const cjs = require('openvibe-sdk/moments');
    assert.strictEqual(cjs.createMomentsClient, src.createMomentsClient, 'require("openvibe-sdk/moments") resolves');
    const esm = await import('openvibe-sdk/moments');
    assert.strictEqual(esm.createMomentsClient, src.createMomentsClient, 'import "openvibe-sdk/moments" resolves');
    assert.strictEqual(esm.default, cjs);
    assert.strictEqual(require('openvibe-sdk').moments, src, 'the root entry has the moments namespace');
    assert.strictEqual(require('../browser.js').moments, src, 'the browser entry has the moments namespace');
    assert.strictEqual((await import('openvibe-sdk')).moments, src, 'the root ESM entry has the moments namespace');
    console.log('moments entry points: openvibe-sdk/moments (CJS, ESM), root and browser namespaces resolve');
}

async function typeCheck() {
    const ts = require('typescript');
    const os = require('node:os');
    const path = require('node:path');
    const fs = require('node:fs');
    const ROOT = path.join(__dirname, '..');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-moments-types-'));
    try {
        const fixture = path.join(dir, 'fixture.ts');
        const types = path.join(ROOT, 'types').split(path.sep).join('/');
        fs.writeFileSync(fixture, [
            `import type { OpenVibeClient } from '${types}/core';`,
            `import { createMomentsClient, MomentsClient, MomentsDocument } from '${types}/moments';`,
            `import * as sdk from '${types}/index';`,
            `declare const c: OpenVibeClient;`,
            `const bound: MomentsClient = c.moments('${OBJECT}');`,
            `const viaFactory: MomentsClient = createMomentsClient(c, '${OBJECT}');`,
            `const viaNamespace: MomentsClient = sdk.moments.createMomentsClient(c, '${OBJECT}');`,
            `const doc: Promise<MomentsDocument> = bound.get({ limit: 5, windowMs: 30000, minScore: 10, fromMs: 0, toMs: 60000 });`,
            `// @ts-expect-error limit is a number`,
            `bound.get({ limit: '5' });`,
            `void [viaFactory, viaNamespace, doc];`,
        ].join('\n'));
        const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
        const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        assert.deepStrictEqual(diags, [], 'client.moments(objectId) and the moments declarations compile');
        console.log('moments types: client.moments(objectId), createMomentsClient and the namespace compile');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

(async () => {
    await publicEntrypoints();
    await runSuite({ ...require('../src/core'), moments: require('openvibe-sdk/moments') }, 'cjs');
    const browser = await import('../browser/openvibe-sdk.mjs');
    await runSuite(browser, 'browser');
    await typeCheck();
})().catch((err) => { console.error(err); process.exit(1); });
