'use strict';
// openvibe-sdk/clip (createClipClient): wall-clock and elapsed Media clip create (POST /v1/clips, 202)
// and status (GET /v1/clips/:id), local request validation, generated Idempotency-Key, and strict
// response validation. Runs against the CommonJS core and the checked-in browser bundle.
const assert = require('assert');
const clipModule = require('../src/clip');

const OBJECT = 'med_00000000000000000000000000';
const CLIP = 'med_11111111111111111111111111';
const clipView = (over = {}) => ({
    id: 12, app_id: 'media-hub', title: 'Clip', status: 'processing', visibility: 'private', is_public: false,
    playback_url: '', start_time: 0, end_time: 5, duration_seconds: 5, created_at: '2026-12-19T10:00:00Z', ...over,
});
const accepted = (over = {}) => ({ object_id: OBJECT, from_ms: 0, to_ms: 5000, clip_object_id: CLIP, actual: null, clip: clipView(), ...over });
const ready = (over = {}) => ({
    object_id: OBJECT, from_ms: 0, to_ms: 5000, clip_object_id: CLIP, actual: { from_ms: 100, to_ms: 5000 },
    clip: clipView({ status: 'ready', playback_url: 'https://media.example/c/12', watch_id: 'w1', vod_id: 7 }), ...over,
});
const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8' },
});

async function runSuite(mod, label) {
    const { createClient } = mod;
    const isErr = (e, code, status) => e && e.name === 'OpenVibeError' && e.code === code && (status === undefined || e.status === status);
    const createClipClient = (mod.clip && mod.clip.createClipClient) || clipModule.createClipClient;
    assert.strictEqual(typeof createClipClient, 'function', `${label}: the entry exports createClipClient`);
    const clipsOf = (c) => {
        assert.ok(c.clips && typeof c.clips.create === 'function' && typeof c.clips.status === 'function', `${label}: client.clips is bound`);
        return c.clips;
    };
    const makeClient = (reply) => {
        const seen = [];
        const client = createClient({
            baseUrls: { media: 'https://media.example' }, audiences: { media: 'openvibe.media' },
            token: 'owner-token', retries: 0,
            fetch: async (url, init) => { seen.push({ url: String(url), init }); return typeof reply === 'function' ? reply(seen[seen.length - 1]) : reply; },
        });
        return { client, seen };
    };

    // createClipClient(client): create with elapsed ms and UTC, then status.
    {
        const { client, seen } = makeClient((req) => json(req.url.endsWith('/v1/clips') ? accepted() : ready(), req.url.endsWith('/v1/clips') ? 202 : 200));
        const standalone = createClipClient(client);
        assert.strictEqual(await standalone.create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 }).then((r) => r.clip_object_id), CLIP, 'createClipClient(client) works directly');
        seen.length = 0;
        const out = await clipsOf(client).create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 });
        assert.deepStrictEqual(out, accepted());
        assert.strictEqual(new URL(seen[0].url).origin + new URL(seen[0].url).pathname, 'https://media.example/v1/clips');
        assert.strictEqual(seen[0].init.method, 'POST');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer owner-token');
        assert.strictEqual(seen[0].init.headers.get('idempotency-key'), seen[0].init.headers.get('Idempotency-Key'));
        assert.match(String(seen[0].init.headers.get('Idempotency-Key') || ''), /^[!-~]{8,200}$/, 'an Idempotency-Key is generated');
        assert.deepStrictEqual(JSON.parse(seen[0].init.body), { object_id: OBJECT, from_ms: 0, to_ms: 5000 });

        const utcAccepted = { object_id: OBJECT, from: '2026-12-19T10:00:00.000Z', to: '2026-12-19T10:00:05.500Z', clip_object_id: CLIP, actual: null, clip: clipView() };
        const { client: uc, seen: useen } = makeClient(() => json(utcAccepted, 202));
        const uout = await clipsOf(uc).create({ object_id: OBJECT, from: '2026-12-19T10:00:00.000Z', to: '2026-12-19T10:00:05.500Z' }, { idempotencyKey: 'custom-key-1234' });
        assert.deepStrictEqual(uout, utcAccepted);
        assert.strictEqual(useen[0].init.headers.get('Idempotency-Key'), 'custom-key-1234');
        assert.deepStrictEqual(JSON.parse(useen[0].init.body), { object_id: OBJECT, from: '2026-12-19T10:00:00.000Z', to: '2026-12-19T10:00:05.500Z' });

        const { client: sc, seen: sseen } = makeClient(() => json(ready()));
        const status = await clipsOf(sc).status(CLIP);
        assert.deepStrictEqual(status, ready());
        assert.strictEqual(new URL(sseen[0].url).pathname, `/v1/clips/${CLIP}`);
        assert.strictEqual(sseen[0].init.method, 'GET');
        assert.strictEqual(sseen[0].init.headers.get('authorization'), 'Bearer owner-token');
    }

    // Local validation refuses bad windows and keys before any network call.
    {
        const { client, seen } = makeClient(() => json(accepted(), 202));
        const bad = [
            null, [], {},
            { object_id: 'med_bad', from_ms: 0, to_ms: 10 },
            { object_id: OBJECT, from_ms: 0, to_ms: 10, from: '2026-12-19T10:00:00Z' },
            { object_id: OBJECT, from_ms: 0, to_ms: 10, extra: 1 },
            { object_id: OBJECT, from_ms: 10, to_ms: 10 },
            { object_id: OBJECT, from_ms: -1, to_ms: 10 },
            { object_id: OBJECT, from_ms: 0.5, to_ms: 10 },
            { object_id: OBJECT, from: '2026-12-19T10:00:00+00:00', to: '2026-12-19T10:00:05Z' },
            { object_id: OBJECT, from: '2026-02-30T10:00:00Z', to: '2026-03-01T10:00:00Z' },
            { object_id: OBJECT, from: '2026-12-19T10:00:05Z', to: '2026-12-19T10:00:05Z' },
        ];
        for (const req of bad) await assert.rejects(clipsOf(client).create(req), TypeError, JSON.stringify(req));
        await assert.rejects(clipsOf(client).create({ object_id: OBJECT, from_ms: 0, to_ms: 10 }, { idempotencyKey: 'short' }), TypeError);
        await assert.rejects(clipsOf(client).create({ object_id: OBJECT, from_ms: 0, to_ms: 10 }, { idempotencyKey: 'has space inside' }), TypeError);
        await assert.rejects(clipsOf(client).status('med_bad'), TypeError);
        assert.throws(() => createClipClient(null), TypeError);
        assert.strictEqual(seen.length, 0, 'invalid input never reaches the network');
    }

    // Malformed or mismatched server answers are sdk.bad_response, never accepted.
    {
        for (const bad of [
            accepted({ object_id: 'med_22222222222222222222222222' }),
            accepted({ from_ms: 0, to_ms: 9999 }),
            accepted({ actual: { from_ms: 10 } }),
            accepted({ clip: clipView({ status: 'weird' }) }),
            accepted({ clip: null }),
            accepted({ clip_object_id: 'bad' }),
        ]) {
            const { client } = makeClient(() => json(bad, 202));
            await assert.rejects(clipsOf(client).create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 }), (e) => isErr(e, 'sdk.bad_response'), JSON.stringify(bad));
        }
        const { client: wrongStatus } = makeClient(() => json(accepted(), 200));
        await assert.rejects(clipsOf(wrongStatus).create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 }), (e) => isErr(e, 'sdk.bad_response'));
        const { client: mismatched } = makeClient(() => json(ready({ clip_object_id: 'med_22222222222222222222222222' })));
        await assert.rejects(clipsOf(mismatched).status(CLIP), (e) => isErr(e, 'sdk.bad_response'));
        const { client: html } = makeClient(() => new Response('<html>', { status: 202, headers: { 'content-type': 'text/html' } }));
        await assert.rejects(clipsOf(html).create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 }), (e) => isErr(e, 'sdk.bad_response'));
    }

    // Server refusals surface as the client's normal OpenVibeError with status preserved.
    {
        const { client } = makeClient(() => json({ type: 'https://openvibe.media/problems/timeline.window_unavailable', status: 422, code: 'timeline.window_unavailable', detail: 'no verified window' }, 422));
        await assert.rejects(clipsOf(client).create({ object_id: OBJECT, from_ms: 0, to_ms: 5000 }), (e) => isErr(e, 'timeline.window_unavailable', 422));
    }

    console.log(`clip sdk (${label}): createClipClient create(ELAPSED/UTC)+status, client.clips, generated Idempotency-Key, local validation, strict response checks pass`);
}

async function typeCheck() {
    const ts = require('typescript');
    const os = require('node:os');
    const path = require('node:path');
    const fs = require('node:fs');
    const ROOT = path.join(__dirname, '..');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-clip-types-'));
    try {
        const fixture = path.join(dir, 'fixture.ts');
        const imp = (name) => path.join(ROOT, 'types', name).split(path.sep).join('/');
        fs.writeFileSync(fixture, [
            `import { createClient, OpenVibeClient } from '${imp('core')}';`,
            `import { createClipClient, ClipClient, ClipResult } from '${imp('clip')}';`,
            `import * as root from '${imp('index')}';`,
            `import * as bundle from '${imp('bundle')}';`,
            `declare const c: OpenVibeClient;`,
            `const api: ClipClient = createClipClient(c);`,
            `const direct: ClipClient = c.clips;`,
            `const r: Promise<ClipResult> = api.create({ object_id: 'med_00000000000000000000000000', from_ms: 0, to_ms: 5 });`,
            `const s: Promise<ClipResult> = c.clips.status('med_11111111111111111111111111');`,
            `const t: typeof createClipClient = root.clip.createClipClient;`,
            `const u: typeof createClipClient = bundle.clip.createClipClient;`,
            `const created = createClient();`,
            `const bound: ClipClient = created.clips;`,
            `// @ts-expect-error ClipCreateRequest needs one window axis`,
            `api.create({ object_id: 'med_00000000000000000000000000' });`,
            `void [api, direct, r, s, t, u, bound];`,
        ].join('\n'));
        const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
        const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        assert.deepStrictEqual(diags, [], 'the clip declarations compile through the core, subpath, root and bundle types');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

(async () => {
    const cjs = require('../src/clip');
    const index = require('../index.js');
    const browserEntry = require('../browser.js');
    const subpath = require('openvibe-sdk/clip');
    assert.strictEqual(subpath.createClipClient, cjs.createClipClient, 'require("openvibe-sdk/clip") shares the CJS client');
    assert.strictEqual(index.clip.createClipClient, cjs.createClipClient, 'index.js re-exports clip');
    assert.strictEqual(browserEntry.clip.createClipClient, cjs.createClipClient, 'browser.js re-exports clip');
    await runSuite({ ...require('../src/core'), clip: index.clip }, 'cjs root');
    const browser = await import('../browser/openvibe-sdk.mjs');
    assert.strictEqual(typeof browser.clip.createClipClient, 'function', 'the browser bundle re-exports clip');
    await runSuite(browser, 'browser');
    const esmSubpath = await import('openvibe-sdk/clip');
    const esmClip = await import('../esm/clip.mjs');
    const esmRoot = await import('../esm/index.mjs');
    assert.strictEqual(esmSubpath.createClipClient, cjs.createClipClient, 'import("openvibe-sdk/clip") shares the CJS client');
    assert.strictEqual(esmClip.createClipClient, cjs.createClipClient, 'esm/clip.mjs shares the CJS client');
    assert.strictEqual(esmRoot.clip.createClipClient, cjs.createClipClient, 'esm/index.mjs re-exports clip');
    await typeCheck();
    console.log('clip types: declarations compile for the core client, subpath, root and browser bundle');
})().catch((err) => { console.error(err); process.exit(1); });
