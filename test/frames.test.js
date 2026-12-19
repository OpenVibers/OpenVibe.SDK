'use strict';
const assert = require('assert');
const framesModule = require('../src/frames');
let createClient;
let OpenVibeError;
let createFramesClient;

const OBJECT = 'med_00000000000000000000000000';
const frame = (at) => ({
    id: `f_${at}`, at_ms: at, width: 640, height: 360, mime: 'image/webp',
    url: `/v1/frames/${OBJECT}/assets/f_${at}.webp`, score: 0.5, reasons: ['scene'], source: 'sampled',
});
const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8' },
});
const binary = (bytes, type, status = 200) => new Response(bytes, { status, headers: { 'content-type': type } });

function makeClient(reply) {
    const seen = [];
    const client = createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token',
        retries: 0,
        fetch: async (url, init) => {
            seen.push({ url: String(url), init });
            return typeof reply === 'function' ? reply(seen[seen.length - 1]) : reply();
        },
    });
    return { client, seen };
}

async function runSuite(mod, label) {
    createClient = mod.createClient;
    OpenVibeError = mod.OpenVibeError;
    createFramesClient = mod.createFramesClient || (mod.frames && mod.frames.createFramesClient) || framesModule.createFramesClient;
    // at(): elapsed query only, bearer owner token, contract result validated.
    {
        const { client, seen } = makeClient(() => json({ object_id: OBJECT, at_ms: 1200, frame: frame(1200) }));
        assert.strictEqual(typeof client.frames, 'function');
        const out = await client.frames(OBJECT).at(1200);
        assert.deepStrictEqual(out, { object_id: OBJECT, at_ms: 1200, frame: frame(1200) });
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, `https://media.example/v1/frames/${OBJECT}`);
        assert.strictEqual(url.searchParams.get('at_ms'), '1200');
        assert.strictEqual(url.search, '?at_ms=1200');
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer owner-token');
    }

    // strip(): bounded half-open range and optional limit.
    {
        const { client, seen } = makeClient(() => json({
            object_id: OBJECT, from_ms: 1000, to_ms: 3000, frames: { status: 'unavailable' },
        }));
        const out = await client.frames(OBJECT).strip({ from_ms: 1000, to_ms: 3000, limit: 5 });
        assert.strictEqual(out.frames.status, 'unavailable');
        const url = new URL(seen[0].url);
        assert.strictEqual(url.pathname, `/v1/frames/${OBJECT}/strip`);
        assert.strictEqual(url.searchParams.get('from_ms'), '1000');
        assert.strictEqual(url.searchParams.get('to_ms'), '3000');
        assert.strictEqual(url.searchParams.get('limit'), '5');
    }

    // search(): JSON body keeps the query out of URLs and validates cursor/matches.
    {
        const { client, seen } = makeClient(() => json({
            object_id: OBJECT, from_ms: 0, to_ms: 60000, index_model: 'clip-vit-b32',
            index_revision: 'rev_1', coverage: 'partial', matches: [{ frame: frame(1200), similarity: 0.8 }],
            next_cursor: 'cursor.1234',
        }));
        const out = await client.frames(OBJECT).search({
            query: 'robot', from_ms: 0, to_ms: 60000, limit: 10, cursor: 'cursor.1234',
        });
        assert.strictEqual(out.matches.length, 1);
        assert.strictEqual(out.matches[0].similarity, 0.8);
        assert.strictEqual(seen[0].init.method, 'POST');
        assert.strictEqual(new URL(seen[0].url).pathname, `/v1/frames/${OBJECT}/search`);
        assert.deepStrictEqual(JSON.parse(seen[0].init.body), {
            from_ms: 0, to_ms: 60000, query: 'robot', limit: 10, cursor: 'cursor.1234',
        });
    }

    // Ready previews are validated nested: non-empty, same-object URLs, in-grid tiles and elapsed bounds.
    {
        const ready = {
            status: 'ready', max_distance_ms: 10000,
            sheets: [{
                url: `/v1/frames/${OBJECT}/assets/s000.webp`, from_ms: 0, to_ms: 12000,
                cols: 10, rows: 1, tile_w: 160, tile_h: 90,
                tiles: [{ index: 0, at_ms: 0 }, { index: 1, at_ms: 4800 }, { index: 2, at_ms: 6100 }],
            }],
            recent: [{ at_ms: 11900, url: `/v1/frames/${OBJECT}/assets/f27.webp` }],
            frame_url_template: `/v1/frames/${OBJECT}/image?at_ms={at_ms}`,
        };
        const { client } = makeClient(() => json({ object_id: OBJECT, from_ms: 0, to_ms: 12000, frames: ready }));
        assert.deepStrictEqual(await client.frames(OBJECT).strip({ from_ms: 0, to_ms: 12000 }), {
            object_id: OBJECT, from_ms: 0, to_ms: 12000, frames: ready,
        });

        const reject = async (frames) => {
            const { client: c } = makeClient(() => json({ object_id: OBJECT, from_ms: 0, to_ms: 12000, frames }));
            await assert.rejects(c.frames(OBJECT).strip({ from_ms: 0, to_ms: 12000 }), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        };
        await reject({ ...ready, sheets: [], recent: [], frames: undefined }); // empty ready looks successful but has no assets
        await reject({ ...ready, sheets: [], recent: [] });
        await reject({ ...ready, sheets: [{ ...ready.sheets[0], url: '/v1/frames/med_11111111111111111111111111/assets/s000.webp' }] });
        await reject({ ...ready, sheets: [{ ...ready.sheets[0], tiles: [{ index: 0, at_ms: 0 }, { index: 0, at_ms: 4800 }] }] });
        await reject({ ...ready, sheets: [{ ...ready.sheets[0], tiles: [{ index: 10, at_ms: 0 }] }] });
        await reject({ ...ready, sheets: [{ ...ready.sheets[0], tiles: [{ index: 0, at_ms: 12000 }] }] });
        await reject({ ...ready, recent: [{ at_ms: -1, url: ready.recent[0].url }] });
        await reject({ ...ready, frame_url_template: `/v1/frames/med_11111111111111111111111111/image?at_ms={at_ms}` });
        await reject({ status: 'pending', sheets: [] });
        await reject({ status: 'unavailable', max_distance_ms: 1000 });
        await reject({ status: 'ready', max_distance_ms: 10000, sheets: ready.sheets, recent: ready.recent,
            frame_url_template: ready.frame_url_template, extra: true });
    }

    // Frame asset and result references must be for this exact canonical object, with no stray fields.
    {
        const { client } = makeClient(() => json({
            object_id: OBJECT, at_ms: 10,
            frame: { ...frame(10), url: '/v1/frames/med_11111111111111111111111111/assets/f.webp' },
        }));
        await assert.rejects(client.frames(OBJECT).at(10), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        const { client: c2 } = makeClient(() => json({
            object_id: OBJECT, at_ms: 10, frame: { ...frame(10), extra: true },
        }));
        await assert.rejects(c2.frames(OBJECT).at(10), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
    }

    // image(): raw WebP/JPEG/AVIF bytes with format alias, MIME check and elapsed offset query.
    {
        const made = makeClient((req) => {
            if (req.url.includes('format=jpeg')) return binary(new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg');
            if (req.url.includes('format=avif')) return binary(new Uint8Array([0, 0, 0, 28]), 'image/avif');
            return binary(new Uint8Array([82, 73, 70, 70]), 'image/webp');
        });
        const imgClient = made.client, imgSeen = made.seen;
        const webp = await imgClient.frames(OBJECT).image(1200);
        assert.deepStrictEqual(new Uint8Array(webp.bytes), new Uint8Array([82, 73, 70, 70]));
        assert.deepStrictEqual([webp.mime, webp.format], ['image/webp', 'webp']);
        let url = new URL(imgSeen[0].url);
        assert.strictEqual(url.origin + url.pathname, `https://media.example/v1/frames/${OBJECT}/image`);
        assert.strictEqual(url.searchParams.get('at_ms'), '1200');
        assert.strictEqual(url.searchParams.get('format'), 'webp');
        assert.strictEqual(imgSeen[0].init.method, 'GET');
        assert.strictEqual(imgSeen[0].init.headers.get('accept'), 'image/webp');
        assert.strictEqual(imgSeen[0].init.headers.get('authorization'), 'Bearer owner-token');
        assert.strictEqual(imgSeen[0].init.redirect, 'manual');
        const jpeg = await imgClient.frames(OBJECT).image(1500, { format: 'jpg' });
        assert.deepStrictEqual([jpeg.mime, jpeg.format], ['image/jpeg', 'jpeg']);
        url = new URL(imgSeen[1].url);
        assert.strictEqual(url.searchParams.get('at_ms'), '1500');
        assert.strictEqual(url.searchParams.get('format'), 'jpeg', 'jpg is an alias for the canonical jpeg format');
        assert.strictEqual(imgSeen[1].init.headers.get('accept'), 'image/jpeg');
        const avif = await imgClient.frames(OBJECT).image(1800, { format: 'avif' });
        assert.deepStrictEqual([avif.mime, avif.format], ['image/avif', 'avif']);
        assert.strictEqual(new URL(imgSeen[2].url).searchParams.get('format'), 'avif');
    }
    {
        const wrongType = makeClient(() => binary(new Uint8Array([1]), 'image/png')).client;
        await assert.rejects(wrongType.frames(OBJECT).image(0), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        const empty = makeClient(() => binary(new ArrayBuffer(0), 'image/webp')).client;
        await assert.rejects(empty.frames(OBJECT).image(0), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        const missing = makeClient(() => binary(new Uint8Array([1]), 'image/webp', 404)).client;
        await assert.rejects(missing.frames(OBJECT).image(0), (err) => err instanceof OpenVibeError && err.status === 404);
        const problem = makeClient(() => new Response(JSON.stringify({
            type: 'about:blank', title: 'Frame unavailable', status: 503, code: 'frames.unavailable', detail: 'Frame is unavailable',
        }), { status: 503, headers: { 'content-type': 'application/problem+json' } })).client;
        await assert.rejects(problem.frames(OBJECT).image(0), (err) => err instanceof OpenVibeError
            && err.status === 503 && err.code === 'frames.unavailable' && err.detail === 'Frame is unavailable');
    }

    // Query length is Unicode code points, not UTF-16 units: 201 emoji pass, 401 are refused.
    {
        const emoji = '\u{1F916}';
        const { client, seen } = makeClient(() => json({
            object_id: OBJECT, from_ms: 0, to_ms: 60000, index_model: 'clip-local-example@1',
            index_revision: 'idx-rev-a', coverage: 'none', matches: [], next_cursor: null,
        }));
        const query = emoji.repeat(201);
        assert.strictEqual(query.length, 402);
        await client.frames(OBJECT).search({ query, from_ms: 0, to_ms: 60000 });
        assert.strictEqual(JSON.parse(seen[0].init.body).query, query);
        await assert.rejects(client.frames(OBJECT).search({ query: emoji.repeat(401), from_ms: 0, to_ms: 60000 }), TypeError);
    }

    // Argument checks refuse malformed offsets, windows, limits, queries and cursors before a request.
    {
        const { client, seen } = makeClient(() => json({}));
        const api = client.frames(OBJECT);
        const bad = [
            () => api.at(-1),
            () => api.at(1.5),
            () => api.image(-1),
            () => api.image(1.5),
            () => api.image(0, { format: 'gif' }),
            () => api.strip({ from_ms: 5, to_ms: 5 }),
            () => api.strip({ from_ms: 0, to_ms: 4 * 3_600_000 + 1 }),
            () => api.strip({ from_ms: 0, to_ms: 10, limit: 61 }),
            () => api.search({ query: '', from_ms: 0, to_ms: 10 }),
            () => api.search({ query: 'x'.repeat(401), from_ms: 0, to_ms: 10 }),
            () => api.search({ query: 'x', from_ms: 0, to_ms: 10, limit: 31 }),
            () => api.search({ query: 'x', from_ms: 0, to_ms: 10, cursor: 'short' }),
            () => api.search({ query: 'x', from_ms: 0, to_ms: 25 * 3_600_000 }),
        ];
        for (const call of bad) await assert.rejects(call, TypeError);
        assert.strictEqual(seen.length, 0, 'invalid arguments never reach the network');
        assert.throws(() => createFramesClient(client, 'med_bad'), TypeError);
    }

    // A wrong object echo or malformed frame is a bad response, not silently accepted.
    {
        const { client } = makeClient(() => json({ object_id: 'med_11111111111111111111111111', at_ms: 0, frame: frame(0) }));
        await assert.rejects(client.frames(OBJECT).at(0), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        const { client: c2 } = makeClient(() => json({
            object_id: OBJECT, from_ms: 0, to_ms: 10, index_model: 'clip', index_revision: 'rev',
            coverage: 'complete', matches: [{ frame: { ...frame(0), url: 'https://evil.example/f.png' }, similarity: 0.5 }], next_cursor: null,
        }));
        await assert.rejects(c2.frames(OBJECT).search({ query: 'x', from_ms: 0, to_ms: 10 }), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
    }

    console.log(`frames sdk (${label}): at/image/strip/search requests, validation and argument checks pass`);
}

(async () => {
    await runSuite(require('../src/core'), 'cjs');
    const browser = await import('../browser/openvibe-sdk.mjs');
    await runSuite(browser, 'browser');
})().catch((err) => { console.error(err); process.exit(1); });
