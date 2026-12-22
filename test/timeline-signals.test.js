'use strict';
// sdk.timeline(id).signals() (plan-media-brain-1217 §3 endpoint table). HELD: Media #725 closed
// unmerged and the route is not in OpenVibe.Contracts yet; the answer shape below is the
// provisional one and is lined up with the Contracts shape before this ships.
// downsampled chart buckets per kind over a half-open elapsed window. The strict validator
// mirrors the server answer {object_id, revision, from_ms, to_ms, bucket_ms, tracks[]} —
// unlike the loose broadcasts.signals passthrough, a shape drift fails here, not in callers.
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const answer = {
    object_id: OBJECT, revision: 7, from_ms: 0, to_ms: 60000, bucket_ms: 5000,
    tracks: [
        { kind: 'speech', available: true, values: [{ from_ms: 0, to_ms: 5000, value: 0.5 }, { from_ms: 5000, to_ms: 10000, value: 1 }] },
        { kind: 'sound', available: false, reason: 'transcript_unavailable', values: [] },
        { kind: 'markers', available: true, values: [{ from_ms: 0, to_ms: 5000, value: 0 }] },
    ],
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

(async () => {
    const { createClient, OpenVibeError } = require('../src/core');
    const seen = [];
    let reply = () => json(answer);
    const client = createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token',
        retries: 0,
        fetch: async (url, init) => { seen.push({ url: String(url), init }); return reply(String(url)); },
    });
    const timeline = client.timeline(OBJECT);
    assert.strictEqual(typeof timeline.signals, 'function', 'timeline.signals exists');

    seen.length = 0;
    assert.deepStrictEqual(await timeline.signals({ kinds: ['speech', 'markers'], from: 0, to: 60000, bucket_ms: 5000 }), answer);
    assert.ok(seen[0].url.includes(`/v1/timelines/${OBJECT}/signals?kinds=speech%2Cmarkers&from=0&to=60000&bucket_ms=5000`), `query: ${seen[0].url}`);

    // A last bucket cut short by the window end is on the grid and accepted.
    {
        const short = { ...answer, to_ms: 12000, tracks: [{ kind: 'sound', available: true, values: [{ from_ms: 0, to_ms: 5000, value: 1 }, { from_ms: 10000, to_ms: 12000, value: 3 }] }] };
        reply = () => json(short);
        assert.deepStrictEqual(await timeline.signals(), short);
        reply = () => json(answer);
    }

    // No options: the bare path, no query string at all.
    seen.length = 0;
    assert.deepStrictEqual(await timeline.signals(), answer);
    assert.ok(seen[0].url.endsWith(`/v1/timelines/${OBJECT}/signals`), `no-options request has no query: ${seen[0].url}`);

    // The { signal } second argument reaches fetch: aborting the caller's controller aborts the
    // request, and an already-aborted signal never sends one.
    {
        const controller = new AbortController();
        const inFlight = [];
        seen.length = 0;
        reply = () => {
            const requestSignal = seen[seen.length - 1].init.signal;
            inFlight.push(requestSignal.aborted);
            controller.abort();
            inFlight.push(requestSignal.aborted);
            return json(answer);
        };
        await timeline.signals({}, { signal: controller.signal }).catch(() => {});
        reply = () => json(answer);
        assert.deepStrictEqual(inFlight, [false, true], 'aborting the caller signal aborts the in-flight request');
        seen.length = 0;
        await assert.rejects(timeline.signals({}, { signal: AbortSignal.abort() }));
        assert.strictEqual(seen.length, 0, 'a pre-aborted signal sends nothing');
    }

    // Bad inputs are refused client-side, including { signal } in the query argument, where it
    // used to be dropped silently (the abort would never fire).
    await assert.rejects(timeline.signals({ signal: new AbortController().signal }), /second argument/);
    await assert.rejects(timeline.signals({ bucket: 5000 }), TypeError);
    for (const bad of [{ kinds: ['vision'] }, { kinds: 'speech' }, { kinds: [] }, { from: -1 }, { from: 1.5 }, { to: 10, from: 10 }, { bucket_ms: 999 }, { bucket_ms: 'x' }]) {
        await assert.rejects(timeline.signals(bad), TypeError, `signals(${JSON.stringify(bad)}) refused`);
    }

    // Malformed answers are bad responses: object-shaped tracks (the loose mock shape), a speech
    // value above 1, a bucket outside the window, an unavailable track without its reason, a
    // duplicated kind, and another object's answer.
    for (const badBody of [
        { ...answer, tracks: { speech: { available: true, values: [] } } },
        { ...answer, tracks: [{ kind: 'speech', available: true, values: [{ from_ms: 0, to_ms: 5000, value: 1.5 }] }] },
        { ...answer, tracks: [{ kind: 'markers', available: true, values: [{ from_ms: 0, to_ms: 99000, value: 1 }] }] },
        { ...answer, tracks: [{ kind: 'speech', available: false, values: [] }] },
        { ...answer, tracks: [answer.tracks[0], answer.tracks[0]] },
        { ...answer, object_id: 'med_11111111111111111111111111' },
        // An available track carrying a reason.
        { ...answer, tracks: [{ kind: 'speech', available: true, reason: 'stale', values: [] }] },
        // Buckets out of order, overlapping, off the bucket grid, or wider than bucket_ms.
        { ...answer, tracks: [{ kind: 'sound', available: true, values: [{ from_ms: 5000, to_ms: 10000, value: 1 }, { from_ms: 0, to_ms: 5000, value: 1 }] }] },
        { ...answer, tracks: [{ kind: 'sound', available: true, values: [{ from_ms: 0, to_ms: 5000, value: 1 }, { from_ms: 0, to_ms: 5000, value: 2 }] }] },
        { ...answer, tracks: [{ kind: 'sound', available: true, values: [{ from_ms: 2500, to_ms: 7500, value: 1 }] }] },
        { ...answer, tracks: [{ kind: 'sound', available: true, values: [{ from_ms: 0, to_ms: 10000, value: 1 }] }] },
    ]) {
        reply = () => json(badBody);
        await assert.rejects(timeline.signals({}), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response', `malformed signals answer refused: ${JSON.stringify(badBody).slice(0, 80)}`);
    }

    // Browser bundle parity: the same signals call on the browser build's timeline client.
    {
        const browser = await import('../browser/openvibe-sdk.mjs');
        const bseen = [];
        const bclient = browser.createClient({
            baseUrls: { media: 'https://media.example' },
            audiences: { media: 'openvibe.media' },
            token: 'owner-token',
            retries: 0,
            fetch: async (url, init) => { bseen.push({ url: String(url), init }); return json(answer); },
        });
        const btimeline = bclient.timeline(OBJECT);
        assert.strictEqual(typeof btimeline.signals, 'function', 'browser timeline.signals exists');
        assert.deepStrictEqual(await btimeline.signals({ kinds: ['speech', 'markers'], from: 0, to: 60000, bucket_ms: 5000 }), answer);
        assert.ok(bseen[0].url.includes(`/v1/timelines/${OBJECT}/signals?`), `browser query: ${bseen[0].url}`);
        await assert.rejects(btimeline.signals({ kinds: ['vision'] }), TypeError, 'browser signals refuses unknown kind');
        await assert.rejects(btimeline.signals({ from: -1 }), TypeError, 'browser signals refuses negative from');
    }

    console.log('timeline-signals.test.js passed');
})().catch((err) => { console.error(err); process.exit(1); });
