'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OBJECT = 'med_00000000000000000000000000';
const OTHER = 'med_11111111111111111111111111';
const NEWER = 'med_99999999999999999999999999';
const T0 = '2026-12-17T10:00:00.000Z';
const T1 = '2026-12-17T10:05:00.000Z';

const snapshot = {
    object_id: OBJECT, revision: 4,
    lifecycle: { state: 'interrupted', interrupted_at: T0, rejoin_until_at: T1, reason: 'network' },
    parts: [
        { part_id: 'part_one', from_ms: 0, to_ms: 60000, playback: null },
        { part_id: 'part_two', from_ms: 85000, to_ms: 180000, playback: { from_ms: 85000, to_ms: 180000 } },
    ],
    gaps: [{ from_ms: 60000, to_ms: 85000, reason: 'network' }],
    lineage: { previous_object_id: null, next_object_id: null },
    started_at: null, snapshot_at: T1,
};
const health = {
    object_id: OBJECT, revision: 4, snapshot_at: T1,
    lifecycle: { state: 'interrupted', interrupted_at: T0, rejoin_until_at: T1, reason: 'network' },
    interruptions: {
        count: 2, total_ms: 40000, longest_ms: 25000,
        causes: { network: { count: 1, total_ms: 25000 }, restart: { count: 1, total_ms: 15000 } },
    },
};
const list = {
    broadcasts: [
        { object_id: NEWER, revision: 2, state: 'live' },
        { object_id: OBJECT, revision: 4, state: 'interrupted' },
    ],
    next_before: OBJECT,
};
const metrics = {
    as_of: T1, revision: 4, current_viewers: 12, peak_viewers: 40, chat_messages: 300,
    unique_chatters: 90, reactions: null, openrestream_destinations: { enabled: 2, live: 1, failed: 0 },
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

async function runSuite(mod, label) {
    const { createClient, OpenVibeError } = mod;
    const createBroadcastsClient = mod.broadcasts && mod.broadcasts.createBroadcastsClient;
    assert.strictEqual(typeof createBroadcastsClient, 'function', `${label}: broadcasts.createBroadcastsClient`);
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
    const badResponse = (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response';

    // Snapshot: media.broadcast@1 validated, owner token, manual redirect.
    {
        seen.length = 0;
        const client = make(() => json(snapshot));
        assert.strictEqual(typeof client.broadcasts, 'function', `${label}: client.broadcasts()`);
        assert.deepStrictEqual(await client.broadcasts().get(OBJECT), snapshot);
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, `https://media.example/v1/broadcasts/${OBJECT}`);
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(seen[0].init.redirect, 'manual');
        assert.strictEqual(seen[0].init.headers.get('authorization'), `Bearer ${'owner'}-${'token'}`);
    }

    // Parts and health read the same snapshot slices.
    {
        const partsBody = { object_id: OBJECT, revision: 4, parts: snapshot.parts, gaps: snapshot.gaps };
        const byPath = (req) => json(req.url.endsWith('/parts') ? partsBody : health);
        const client = make(byPath);
        assert.deepStrictEqual(await client.broadcasts().parts(OBJECT), partsBody);
        assert.deepStrictEqual(await client.broadcasts().health(OBJECT), health);
    }

    // List: newest-first page with next_before cursor; empty owner list is a valid page.
    {
        seen.length = 0;
        const client = make(() => json(list));
        assert.deepStrictEqual(await client.broadcasts().list({ limit: 2, before: NEWER }), list);
        const url = new URL(seen[0].url);
        assert.strictEqual(url.pathname, '/v1/broadcasts');
        assert.strictEqual(url.searchParams.get('limit'), '2');
        assert.strictEqual(url.searchParams.get('before'), NEWER);
        const empty = make(() => json({ broadcasts: [], next_before: null }));
        assert.deepStrictEqual(await empty.broadcasts().list(), { broadcasts: [], next_before: null });
    }

    // Invalid arguments fail before any fetch.
    {
        seen.length = 0;
        const client = make(() => json(snapshot));
        await assert.rejects(() => client.broadcasts().get('nope'), TypeError);
        await assert.rejects(() => client.broadcasts().parts('nope'), TypeError);
        await assert.rejects(() => client.broadcasts().health('nope'), TypeError);
        await assert.rejects(() => client.broadcasts().list({ limit: 0 }), TypeError);
        await assert.rejects(() => client.broadcasts().list({ limit: 51 }), TypeError);
        await assert.rejects(() => client.broadcasts().list({ before: 'nope' }), TypeError);
        assert.strictEqual(seen.length, 0, 'no fetch for invalid arguments');
    }

    // Malformed snapshots are bad_response, never passed through.
    {
        const mutations = [
            (r) => { r.extra = 1; },
            (r) => { r.object_id = OTHER; },
            (r) => { r.revision = 0; },
            (r) => { r.lifecycle = { state: 'live', reason: 'network' }; },
            (r) => { r.lifecycle = { state: 'ended', ended_at: T0, reason: 'network' }; },
            (r) => { r.lifecycle = { state: 'interrupted', interrupted_at: 'soon', rejoin_until_at: T1, reason: 'network' }; },
            (r) => { r.parts[0].from_ms = 70000; },
            (r) => { r.parts[1].playback = { from_ms: 180000, to_ms: 85000 }; },
            (r) => { delete r.parts[0].part_id; },
            (r) => { r.gaps[0].reason = 'oops'; },
            (r) => { r.lineage.previous_object_id = 'nope'; },
            (r) => { r.snapshot_at = null; },
            (r) => { r.started_at = 'yesterday'; },
            (r) => { r.snapshot_at = '2026-02-31T10:00:00.000Z'; },
            (r) => { r.snapshot_at = '2026-02-29T10:00:00.000Z'; },
            (r) => { r.snapshot_at = '2026-13-17T10:05:00.000Z'; },
            (r) => { r.snapshot_at = '2026-12-17T24:05:00.000Z'; },
            (r) => { r.metrics = { ...metrics, peak_viewers: -1 }; },
            (r) => { r.metrics = { ...metrics, chat_messages: 1.5 }; },
            (r) => { r.metrics = { ...metrics, openrestream_destinations: { enabled: 2000, live: 1, failed: 0 } }; },
            (r) => { r.metrics = { ...metrics, bogus: 1 }; },
            (r) => { r.metrics = { ...metrics, as_of: '2026-04-31T10:05:00.000Z' }; },
        ];
        for (const mutate of mutations) {
            const body = JSON.parse(JSON.stringify(snapshot));
            mutate(body);
            const client = make(() => json(body));
            await assert.rejects(() => client.broadcasts().get(OBJECT), badResponse);
        }
        // Released optional snapshot metrics pass as-is, and a real leap day is a real date.
        {
            const client = make(() => json({ ...snapshot, metrics, snapshot_at: '2028-02-29T10:05:00.000Z' }));
            const got = await client.broadcasts().get(OBJECT);
            assert.deepStrictEqual(got.metrics, metrics);
            assert.strictEqual(got.snapshot_at, '2028-02-29T10:05:00.000Z');
        }
        // Live and ended lifecycles pass as-is.
        for (const lifecycle of [
            { state: 'live' },
            { state: 'ended', ended_at: T1, reason: 'creator_end' },
        ]) {
            const client = make(() => json({ ...snapshot, lifecycle }));
            assert.deepStrictEqual((await client.broadcasts().get(OBJECT)).lifecycle, lifecycle);
        }
    }

    // Malformed health and list pages are bad_response.
    {
        const healthMutations = [
            (r) => { r.interruptions.count = 3; },
            (r) => { r.interruptions.longest_ms = 99999; },
            (r) => { r.interruptions.causes.oops = { count: 1, total_ms: 1 }; },
            (r) => { r.interruptions.causes.network = { count: 1, total_ms: 1, extra: 2 }; },
        ];
        for (const mutate of healthMutations) {
            const body = JSON.parse(JSON.stringify(health));
            mutate(body);
            const client = make(() => json(body));
            await assert.rejects(() => client.broadcasts().health(OBJECT), badResponse);
        }
        const listMutations = [
            (r) => { r.broadcasts.reverse(); },
            (r) => { r.next_before = NEWER; },
            (r) => { r.broadcasts[0].state = 'recording'; },
            (r) => { r.broadcasts = []; },
        ];
        for (const mutate of listMutations) {
            const body = JSON.parse(JSON.stringify(list));
            mutate(body);
            const client = make(() => json(body));
            await assert.rejects(() => client.broadcasts().list(), badResponse);
        }
        // Released list rows carry lifecycle: all three states pass when they agree with state;
        // a mismatch, a malformed lifecycle, an over-limit page, a short page with a cursor and an
        // unchanging cursor are all bad_response.
        {
            const page = {
                broadcasts: [
                    { object_id: NEWER, revision: 2, state: 'live', lifecycle: { state: 'live' } },
                    { object_id: OTHER, revision: 1, state: 'ended', lifecycle: { state: 'ended', ended_at: T1, reason: 'creator_end' } },
                    { object_id: OBJECT, revision: 4, state: 'interrupted', lifecycle: { state: 'interrupted', interrupted_at: T0, rejoin_until_at: T1, reason: 'network' } },
                ],
                next_before: OBJECT,
            };
            const client = make(() => json(page));
            assert.deepStrictEqual(await client.broadcasts().list({ limit: 3, before: 'med_99999999999999999999999999' }), page);
            const badPages = [
                () => client.broadcasts().list({ limit: 2 }),
                () => client.broadcasts().list({ limit: 5 }),
                () => client.broadcasts().list({ before: OBJECT }),
                () => make(() => json({ ...page, broadcasts: page.broadcasts.map((b, i) => (i === 0 ? { ...b, lifecycle: { state: 'ended', ended_at: T1, reason: 'split' } } : b)) })).broadcasts().list({ limit: 3, before: NEWER }),
                () => make(() => json({ ...page, broadcasts: page.broadcasts.map((b, i) => (i === 1 ? { ...b, lifecycle: { state: 'interrupted', interrupted_at: T0, rejoin_until_at: T1 } } : b)) })).broadcasts().list({ limit: 3, before: NEWER }),
            ];
            for (const call of badPages) await assert.rejects(call, badResponse);
        }
    }
}

async function typeCheck() {
    let ts;
    try { ts = require('typescript'); } catch { return false; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-broadcasts-types-'));
    try {
        const fixture = path.join(dir, 'use-broadcasts.ts');
        const imp = path.join(__dirname, '..', 'types', 'broadcasts').split(path.sep).join('/');
        fs.writeFileSync(fixture, [
            `import { createBroadcastsClient, BroadcastSnapshot, BroadcastHealth, BroadcastList, BroadcastMetrics, BroadcastSummary } from '${imp}';`,
            `declare const c: Parameters<typeof createBroadcastsClient>[0];`,
            `const api = createBroadcastsClient(c);`,
            `const g: Promise<BroadcastSnapshot> = api.get('med_00000000000000000000000000');`,
            `const h: Promise<BroadcastHealth> = api.health('med_00000000000000000000000000');`,
            `const l: Promise<BroadcastList> = api.list({ limit: 20 });`,
            `const mm: BroadcastMetrics | undefined = (null as unknown as BroadcastSnapshot).metrics;`,
            `const sl: BroadcastSummary['lifecycle'] = (null as unknown as BroadcastSummary).lifecycle;`,
            `const lc: 'live' | 'interrupted' | 'ended' | undefined = sl && sl.state;`,
            `// @ts-expect-error lifecycle states are the three wire states`,
            `const s: BroadcastSnapshot['lifecycle']['state'] = 'recording';`,
            `void [g, h, l, s, mm, lc];`,
        ].join('\n'));
        const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
        const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        assert.deepStrictEqual(diags, [], 'the broadcasts declarations compile as the runtime behaves');
        return true;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

(async () => {
    await runSuite({ ...require('../src/core'), broadcasts: require('../src/broadcasts') }, 'cjs');
    const browser = await import('../browser/openvibe-sdk.mjs');
    await runSuite(browser, 'browser');
    const checked = await typeCheck();
    console.log(checked
        ? 'broadcasts types: declarations compile for get, health and list'
        : 'broadcasts types: typescript unavailable locally, typecheck skipped');
    const esm = await import('../esm/broadcasts.mjs');
    assert.strictEqual(esm.createBroadcastsClient, require('../src/broadcasts').createBroadcastsClient, 'the ESM broadcasts entry shares the CJS client');
    console.log('broadcasts: snapshot, parts, health, list validation');
})().catch((err) => { console.error(err); process.exit(1); });
