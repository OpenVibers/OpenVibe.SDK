'use strict';
// sdk.timeline(id).at(when) (plan-dvr-1217 §3; server half in Media #750): locate one
// wall-clock instant over the verified groups. Inputs are a Date, epoch milliseconds, or an
// RFC 3339 UTC string; the validated result carries elapsed_ms/range, or nulls with in_gap
// marking an instant strictly inside the anchored span but outside every group.
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const T0 = Date.parse('2026-12-17T10:00:00.000Z');
const ISO = (ms) => new Date(ms).toISOString();
const inRange = {
    object_id: OBJECT, at: ISO(T0 + 2500), elapsed_ms: 2500, in_gap: false,
    range: { from_ms: 0, to_ms: 9000, from: ISO(T0), to: ISO(T0 + 9000) }, revision: 3,
};
const inGap = { object_id: OBJECT, at: ISO(T0 + 15000), elapsed_ms: null, in_gap: true, range: null, revision: 3 };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

(async () => {
    const { createClient, OpenVibeError } = require('../src/core');
    const seen = [];
    let reply = () => json(inRange);
    const client = createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token',
        retries: 0,
        fetch: async (url, init) => { seen.push({ url: String(url), init }); return reply(String(url)); },
    });
    const timeline = client.timeline(OBJECT);
    assert.strictEqual(typeof timeline.at, 'function', 'timeline.at exists');

    // Epoch-ms, Date and RFC 3339 forms all reach the same route parameter.
    seen.length = 0;
    assert.deepStrictEqual(await timeline.at(T0 + 2500), inRange);
    assert.ok(seen[0].url.includes(`/v1/timelines/${OBJECT}/at?at=${T0 + 2500}`), `epoch form: ${seen[0].url}`);
    seen.length = 0;
    assert.deepStrictEqual(await timeline.at(new Date(T0 + 2500)), inRange);
    assert.ok(seen[0].url.includes(`at=${T0 + 2500}`), `Date form: ${seen[0].url}`);
    seen.length = 0;
    assert.deepStrictEqual(await timeline.at(ISO(T0 + 2500)), inRange);
    assert.ok(seen[0].url.includes(`at=${encodeURIComponent(ISO(T0 + 2500))}`), `RFC 3339 form: ${seen[0].url}`);

    // An instant in the hole between groups: nulls with in_gap, never a guessed position.
    reply = () => json(inGap);
    assert.deepStrictEqual(await timeline.at(T0 + 15000), inGap);

    // Bad inputs are refused client-side, before any request.
    for (const bad of [-1, 1.5, NaN, 'tomorrow', '2026-02-30T10:00:00.000Z', null, undefined, {}]) {
        await assert.rejects(timeline.at(bad), TypeError, `at(${String(bad)}) refused`);
    }

    // Malformed answers are bad responses, not data: elapsed without its range, a gap flag on a
    // located answer, elapsed outside the range, and another object's answer.
    for (const badBody of [
        { ...inRange, range: null },
        { ...inRange, in_gap: true },
        { ...inRange, elapsed_ms: 9000 },
        { ...inRange, object_id: 'med_11111111111111111111111111' },
        { ...inRange, at: ISO(T0 + 3000) },
        { ...inRange, extra: 1 },
    ]) {
        reply = () => json(badBody);
        await assert.rejects(timeline.at(T0 + 2500), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response', `malformed at answer refused: ${JSON.stringify(badBody)}`);
    }

    // Browser bundle parity: the same at() locator on the browser build's timeline client.
    {
        const browser = await import('../browser/openvibe-sdk.mjs');
        const bseen = [];
        const bclient = browser.createClient({
            baseUrls: { media: 'https://media.example' },
            audiences: { media: 'openvibe.media' },
            token: 'owner-token',
            retries: 0,
            fetch: async (url, init) => { bseen.push({ url: String(url), init }); return json(inRange); },
        });
        const btimeline = bclient.timeline(OBJECT);
        assert.strictEqual(typeof btimeline.at, 'function', 'browser timeline.at exists');
        assert.deepStrictEqual(await btimeline.at(T0 + 2500), inRange);
        assert.ok(bseen[0].url.includes(`/v1/timelines/${OBJECT}/at?at=${T0 + 2500}`), `browser epoch form: ${bseen[0].url}`);
        assert.deepStrictEqual(await btimeline.at(new Date(T0 + 2500)), inRange);
        assert.deepStrictEqual(await btimeline.at(ISO(T0 + 2500)), inRange);
        await assert.rejects(btimeline.at('not-a-date'), TypeError, 'browser at refuses unparseable input');
        await assert.rejects(btimeline.at(-1), TypeError, 'browser at refuses negative epoch');
    }

    console.log('timeline-at.test.js passed');
})().catch((err) => { console.error(err); process.exit(1); });
