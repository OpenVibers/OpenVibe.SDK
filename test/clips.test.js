'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OBJECT = 'med_00000000000000000000000000';
const CLIP = 'med_11111111111111111111111111';
const OTHER = 'med_22222222222222222222222222';
const KEY = 'clip-create-123';
const T0 = '2026-12-17T10:00:00.000Z';
const T1 = '2026-12-17T10:02:00.000Z';

function clipView(status) {
    return {
        id: 42, app_id: 'live', title: 'Clip', status,
        visibility: 'private', is_public: false,
        playback_url: status === 'ready' ? 'https://openvibe.media/c/42' : '',
        start_time: 10, end_time: 130, duration_seconds: 120,
        created_at: '2026-12-17T10:03:00.000Z',
    };
}
function elapsedResult(status) {
    const ready = status === 'ready';
    return {
        object_id: OBJECT, from_ms: 10000, to_ms: 130000, clip_object_id: CLIP,
        actual: ready ? { from_ms: 11000, to_ms: 129000 } : null,
        clip: clipView(status),
    };
}
function utcResult(status) {
    const ready = status === 'ready';
    return {
        object_id: OBJECT, from: T0, to: T1, clip_object_id: CLIP,
        actual: ready ? { from: '2026-12-17T10:00:01.000Z', to: '2026-12-17T10:01:59.000Z' } : null,
        clip: clipView(status),
    };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

async function runSuite(mod, label) {
    const { createClient, OpenVibeError } = mod;
    const createClipsClient = mod.clips && mod.clips.createClipsClient;
    assert.strictEqual(typeof createClipsClient, 'function', `${label}: clips.createClipsClient`);
    const seen = [];
    const make = (reply) => createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token',
        retries: 0,
        fetch: async (url, init) => {
            seen.push({ url: String(url), init });
            return typeof reply === 'function' ? reply(seen[seen.length - 1]) : reply;
        },
    });

    // Create (elapsed window): POST /v1/clips, caller Idempotency-Key, 202 processing accepted.
    {
        seen.length = 0;
        const client = make(() => json(elapsedResult('processing'), 202));
        assert.strictEqual(typeof client.clips, 'function', `${label}: client.clips()`);
        const out = await client.clips().create({ object_id: OBJECT, from_ms: 10000, to_ms: 130000 }, { idempotencyKey: KEY });
        assert.deepStrictEqual(out, elapsedResult('processing'));
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, 'https://media.example/v1/clips');
        assert.strictEqual(seen[0].init.method, 'POST');
        assert.strictEqual(seen[0].init.headers.get('idempotency-key'), KEY);
        assert.strictEqual(seen[0].init.headers.get('authorization'), `Bearer ${'owner'}-${'token'}`);
        assert.strictEqual(seen[0].init.credentials, 'omit', 'clip calls omit credentials so Media credential-less CORS preflight passes');
        assert.deepStrictEqual(JSON.parse(seen[0].init.body), { object_id: OBJECT, from_ms: 10000, to_ms: 130000 });
    }

    // Create (UTC window): the 202 acceptance is a processing job with no actual window yet.
    {
        seen.length = 0;
        const client = make(() => json(utcResult('processing'), 202));
        const out = await client.clips().create({ object_id: OBJECT, from: T0, to: T1 }, { idempotencyKey: KEY });
        assert.deepStrictEqual(out, utcResult('processing'));
        assert.deepStrictEqual(JSON.parse(seen[0].init.body), { object_id: OBJECT, from: T0, to: T1 });
    }

    // Invalid requests fail before any fetch.
    {
        seen.length = 0;
        const client = make(() => json(elapsedResult('processing'), 202));
        const bad = [
            [{ object_id: OBJECT, from_ms: 130000, to_ms: 10000 }, KEY],
            [{ object_id: OBJECT, from: T1, to: T0 }, KEY],
            [{ object_id: OBJECT, from_ms: 0, to: T1 }, KEY],
            [{ object_id: OBJECT, from_ms: 0 }, KEY],
            [{ object_id: 'nope', from_ms: 0, to_ms: 1 }, KEY],
            [{ object_id: OBJECT, from_ms: 0, to_ms: 1 }, 'short'],
            [{ object_id: OBJECT, from_ms: 0, to_ms: 1 }, 'has space in key'],
            [{ object_id: OBJECT, from: '2026-02-30T10:00:00Z', to: T1 }, KEY],
            [{ object_id: OBJECT, from: T0, to: T1, from_ms: 0, to_ms: 1000 }, KEY],
        ];
        for (const [request, key] of bad) {
            await assert.rejects(() => client.clips().create(request, { idempotencyKey: key }), TypeError);
        }
        await assert.rejects(() => client.clips().create({ object_id: OBJECT, from_ms: 0, to_ms: 1 }), TypeError, 'idempotencyKey is required');
        await assert.rejects(() => client.clips().get('not-an-id'), TypeError);
        assert.strictEqual(seen.length, 0, 'no fetch for invalid requests');
    }

    // Read back: processing, ready and failed results pass; the clip ID is bound to the path.
    for (const status of ['processing', 'ready', 'failed']) {
        seen.length = 0;
        const client = make(() => json(elapsedResult(status)));
        const out = await client.clips().get(CLIP);
        assert.deepStrictEqual(out, elapsedResult(status));
        assert.strictEqual(new URL(seen[0].url).pathname, `/v1/clips/${CLIP}`);
        assert.strictEqual(seen[0].init.method, 'GET');
    }

    // Malformed acceptances are bad_response, never passed through.
    {
        const mutations = [
            (r) => { r.extra = 1; },
            (r) => { r.object_id = OTHER; },
            (r) => { r.clip_object_id = OBJECT; },
            (r) => { r.from_ms = 99999; },
            (r) => { r.actual = { from_ms: 0, to_ms: 129000 }; },
            (r) => { r.clip.status = 'ready'; },
            (r) => { r.clip.is_public = true; },
            (r) => { r.clip.playback_url = 'https://openvibe.media/c/43'; },
        ];
        for (const mutate of mutations) {
            const body = elapsedResult('processing');
            mutate(body);
            const client = make(() => json(body, 202));
            await assert.rejects(
                () => client.clips().create({ object_id: OBJECT, from_ms: 10000, to_ms: 130000 }, { idempotencyKey: KEY }),
                (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response',
            );
        }
        // Ready with an empty playback URL, and a failed clip claiming one, are both invalid.
        for (const [status, url] of [['ready', ''], ['failed', 'https://openvibe.media/c/42']]) {
            const body = elapsedResult(status);
            body.clip.playback_url = url;
            const client = make(() => json(body));
            await assert.rejects(
                () => client.clips().get(CLIP),
                (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response',
            );
        }
        // Contract violations (review #390 (2)): wrong status code for the operation, ready on
        // create, ready without verified actual data, or an actual window on a non-ready clip.
        const badResponse2 = (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response';
        const create200 = make(() => json(elapsedResult('processing'), 200));
        await assert.rejects(
            () => create200.clips().create({ object_id: OBJECT, from_ms: 10000, to_ms: 130000 }, { idempotencyKey: KEY }),
            badResponse2,
        );
        const readyCreate = make(() => json(elapsedResult('ready'), 202));
        await assert.rejects(
            () => readyCreate.clips().create({ object_id: OBJECT, from_ms: 10000, to_ms: 130000 }, { idempotencyKey: KEY }),
            badResponse2,
        );
        const get202 = make(() => json(elapsedResult('processing'), 202));
        await assert.rejects(() => get202.clips().get(CLIP), badResponse2);
        const readyNoActualBody = elapsedResult('ready');
        readyNoActualBody.actual = null;
        const readyNoActual = make(() => json(readyNoActualBody));
        await assert.rejects(() => readyNoActual.clips().get(CLIP), badResponse2);
        const processingWithActualBody = elapsedResult('processing');
        processingWithActualBody.actual = { from_ms: 11000, to_ms: 129000 };
        const processingWithActual = make(() => json(processingWithActualBody));
        await assert.rejects(() => processingWithActual.clips().get(CLIP), badResponse2);
        // A result for a different clip than the one asked for is invalid.
        const client = make(() => json({ ...elapsedResult('ready'), clip_object_id: OTHER }));
        await assert.rejects(
            () => client.clips().get(CLIP),
            (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response',
        );
    }
}

async function typeCheck() {
    let ts;
    try { ts = require('typescript'); } catch { return false; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-clips-types-'));
    try {
        const fixture = path.join(dir, 'use-clips.ts');
        const imp = path.join(__dirname, '..', 'types', 'clips').split(path.sep).join('/');
        fs.writeFileSync(fixture, [
            `import { createClipsClient, ClipResult, ClipCreateRequest } from '${imp}';`,
            `declare const c: Parameters<typeof createClipsClient>[0];`,
            `const api = createClipsClient(c);`,
            `const req: ClipCreateRequest = { object_id: 'med_00000000000000000000000000', from_ms: 0, to_ms: 1000 };`,
            `const p: Promise<ClipResult> = api.create(req, { idempotencyKey: 'clip-create-1' });`,
            `const g: Promise<ClipResult> = api.get('med_11111111111111111111111111');`,
            `// @ts-expect-error idempotencyKey is required to create a clip`,
            `api.create(req, {});`,
            `// @ts-expect-error a clip window is one axis, never mixed`,
            `api.create({ object_id: 'x', from_ms: 0, to: 'now' }, { idempotencyKey: 'clip-create-1' });`,
            `// @ts-expect-error both complete windows together are not a request shape`,
            `api.create({ object_id: 'x', from: '2026-01-01T00:00:00Z', to: '2026-01-01T00:01:00Z', from_ms: 0, to_ms: 1000 }, { idempotencyKey: 'clip-create-1' });`,
            `void [p, g];`,
        ].join('\n'));
        const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
        const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        assert.deepStrictEqual(diags, [], 'the clips declarations compile as the runtime behaves');
        return true;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

(async () => {
    await runSuite({ ...require('../src/core'), clips: require('../src/clips') }, 'cjs');
    const browser = await import('../browser/openvibe-sdk.mjs');
    await runSuite(browser, 'browser');
    const checked = await typeCheck();
    console.log(checked
        ? 'clips types: declarations compile for create and get'
        : 'clips types: typescript unavailable locally, typecheck skipped');
    const esm = await import('../esm/clips.mjs');
    assert.strictEqual(esm.createClipsClient, require('../src/clips').createClipsClient, 'the ESM clips entry shares the CJS client');
    console.log('clips: create/get, idempotency key, window validation');
})().catch((err) => { console.error(err); process.exit(1); });
