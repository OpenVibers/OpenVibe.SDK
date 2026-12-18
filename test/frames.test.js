'use strict';
const assert = require('assert');
const { createClient } = require('../src/core');
const { createFramesClient } = require('../src/frames');
const { OpenVibeError } = require('../src/core');

const OBJECT = 'med_00000000000000000000000000';
const frame = (at) => ({
    id: `f_${at}`, at_ms: at, width: 640, height: 360, mime: 'image/webp',
    url: `/v1/frames/${OBJECT}/assets/f_${at}.webp`, score: 0.5, reasons: ['scene'], source: 'sampled',
});
const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8' },
});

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

(async () => {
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

    // Argument checks refuse malformed offsets, windows, limits, queries and cursors before a request.
    {
        const { client, seen } = makeClient(() => json({}));
        const api = client.frames(OBJECT);
        const bad = [
            () => api.at(-1),
            () => api.at(1.5),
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

    console.log('frames sdk: at/strip/search requests, validation and argument checks pass');
})().catch((err) => { console.error(err); process.exit(1); });
