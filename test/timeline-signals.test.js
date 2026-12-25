'use strict';
// sdk.timeline(id).signals(): GET /v1/timelines/:objectId/signals against media.timeline-signals-query@1 and
// media.timeline-signals@1 (OpenVibe.Contracts, docs/media-timeline.md "Signal tracks"). The same suite runs on
// what a person installs: the Node export (require('openvibe-sdk')), the package's `browser` condition
// (browser.js) and the packaged browser bundle (openvibe-sdk/browser/openvibe-sdk.mjs).
const assert = require('assert');
const path = require('path');
const pkg = require('../package.json');

const OBJECT = 'med_01K9WC28KB3AXPVD0C9W3E7Y6F';
// The contract's valid fixture.
const answer = {
    object_id: OBJECT, revision: 42, from_ms: 0, to_ms: 150000, bucket_ms: 60000,
    tracks: [
        { kind: 'speech', available: true, values: [
            { from_ms: 0, to_ms: 60000, value: 0.5 }, { from_ms: 60000, to_ms: 120000, value: 1 }, { from_ms: 120000, to_ms: 150000, value: 0 },
        ] },
        { kind: 'sound', available: false, reason: 'transcript_missing', values: [] },
        { kind: 'markers', available: true, values: [
            { from_ms: 0, to_ms: 60000, value: 2 }, { from_ms: 60000, to_ms: 120000, value: 0 }, { from_ms: 120000, to_ms: 150000, value: 1 },
        ] },
    ],
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

async function run(sdk, label) {
    const { createClient, OpenVibeError } = sdk;
    const seen = [];
    let reply = () => json(answer);
    const client = createClient({
        baseUrls: { media: 'https://media.example' },
        audiences: { media: 'openvibe.media' },
        token: 'owner-token',
        retries: 0,
        fetch: async (url, init) => { seen.push({ url: String(url), init }); return reply(); },
    });
    const timeline = client.timeline(OBJECT);
    assert.strictEqual(typeof timeline.signals, 'function', `${label}: timeline.signals exists`);
    const bad = (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response';

    // The contract's wire names: kinds, from_ms, to_ms, bucket_ms.
    seen.length = 0;
    const asked = { from_ms: 0, to_ms: 150000, bucket_ms: 60000 };
    assert.deepStrictEqual(await timeline.signals(asked), answer, `${label}: the contract fixture is accepted`);
    assert.strictEqual(new URL(seen[0].url).pathname, `/v1/timelines/${OBJECT}/signals`);
    assert.strictEqual(new URL(seen[0].url).search, '?from_ms=0&to_ms=150000&bucket_ms=60000', `${label}: query ${seen[0].url}`);
    seen.length = 0;
    reply = () => json({ ...answer, tracks: [answer.tracks[0], answer.tracks[2]] });
    await timeline.signals({ kinds: ['speech', 'markers'], ...asked });
    assert.strictEqual(new URL(seen[0].url).search, '?kinds=speech%2Cmarkers&from_ms=0&to_ms=150000&bucket_ms=60000');
    reply = () => json(answer);
    seen.length = 0;
    await timeline.signals();
    assert.strictEqual(new URL(seen[0].url).search, '', `${label}: no options, no query`);

    // The abort signal is the second argument and reaches the request.
    seen.length = 0;
    await assert.rejects(timeline.signals({}, { signal: AbortSignal.abort() }));
    assert.strictEqual(seen.length, 0, `${label}: a pre-aborted signal sends nothing`);

    // Inputs the query contract refuses never leave the client.
    for (const input of [
        { from: 0 }, { to: 60000 }, { signal: new AbortController().signal }, { bucket: 5000 },
        { kinds: 'speech' }, { kinds: [] }, { kinds: ['vision'] }, { kinds: ['sound', 'sound'] },
        { from_ms: -1 }, { from_ms: 1.5 }, { to_ms: 0 }, { from_ms: 10, to_ms: 10 },
        { bucket_ms: 999 }, { bucket_ms: 2_592_000_001 }, { bucket_ms: '60000' },
        { from_ms: 0, to_ms: 30 * 86400000 + 1 }, { from_ms: 0, to_ms: 601000, bucket_ms: 1000 },
        // An absent from_ms is 0, so to_ms alone bounds the window too.
        { to_ms: 30 * 86400000 + 1 }, { to_ms: 601000, bucket_ms: 1000 },
    ]) {
        seen.length = 0;
        await assert.rejects(timeline.signals(input), TypeError, `${label}: signals(${JSON.stringify(input)}) refused`);
        assert.strictEqual(seen.length, 0, `${label}: signals(${JSON.stringify(input)}) sends nothing`);
    }
    seen.length = 0;
    assert.deepStrictEqual(await timeline.signals({ from_ms: 0, to_ms: 600000, bucket_ms: 1000 }).catch(() => 'sent'), 'sent');
    assert.strictEqual(seen.length, 1, `${label}: exactly 600 buckets is asked for`);
    seen.length = 0;
    assert.deepStrictEqual(await timeline.signals({ to_ms: 600000, bucket_ms: 1000 }).catch(() => 'sent'), 'sent');
    assert.strictEqual(seen.length, 1, `${label}: 600 buckets from the default from_ms is asked for`);

    // Answers the contract refuses are bad responses, never passed to the page.
    const [speech, sound, markers] = answer.tracks;
    const cases = [
        ['tracks as an object (the old loose mock)', { ...answer, tracks: { speech: { available: true } } }],
        ['an unavailable track that carries buckets', { ...answer, tracks: [{ ...sound, values: [{ from_ms: 0, to_ms: 60000, value: 0 }] }] }],
        ['invented zeroes under an unavailable speech track', { ...answer, tracks: [{ kind: 'speech', available: false, reason: 'transcript_disabled', values: speech.values.map((b) => ({ ...b, value: 0 })) }] }],
        ['a markers track marked unavailable', { ...answer, tracks: [{ kind: 'markers', available: false, reason: 'transcript_missing', values: [] }] }],
        ['an unavailable track without a reason', { ...answer, tracks: [{ kind: 'sound', available: false, values: [] }] }],
        ['an unavailable track with an unnamed reason', { ...answer, tracks: [{ ...sound, reason: 'stale' }] }],
        ['an available track with a reason', { ...answer, tracks: [{ ...speech, reason: 'transcript_missing' }] }],
        ['a sound label in a bucket', { ...answer, tracks: [{ kind: 'sound', available: true, values: [{ from_ms: 0, to_ms: 60000, value: 1, label: 'applause' }] }] }],
        ['a speech fraction above 1', { ...answer, tracks: [{ ...speech, values: [{ from_ms: 0, to_ms: 60000, value: 1.5 }] }] }],
        ['a fractional marker count', { ...answer, tracks: [{ ...markers, values: [{ from_ms: 0, to_ms: 60000, value: 0.5 }] }] }],
        ['a duplicated kind', { ...answer, tracks: [speech, speech] }],
        ['buckets out of order', { ...answer, tracks: [{ ...speech, values: [speech.values[1], speech.values[0]] }] }],
        ['a bucket off the grid', { ...answer, tracks: [{ ...speech, values: [{ from_ms: 30000, to_ms: 90000, value: 1 }] }] }],
        ['a short bucket before the window end', { ...answer, tracks: [{ ...speech, values: [{ from_ms: 0, to_ms: 30000, value: 1 }] }] }],
        ['a bucket past the window end', { ...answer, tracks: [{ ...speech, values: [{ from_ms: 120000, to_ms: 180000, value: 1 }] }] }],
        ['another object', { ...answer, object_id: 'med_01K9WC28KB3AXPVD0C9W3E7Y6G' }],
        ['another window', { ...answer, from_ms: 60000, tracks: [] }],
        ['another bucket width', { ...answer, bucket_ms: 30000, tracks: [] }],
        ['a window over 30 days', { ...answer, to_ms: 30 * 86400000 + 1, tracks: [] }],
    ];
    for (const [why, body] of cases) {
        reply = () => json(body);
        await assert.rejects(timeline.signals(asked), bad, `${label}: refuses ${why}`);
    }
    reply = () => json({ ...answer, tracks: [speech] });
    await assert.rejects(timeline.signals({ kinds: ['markers'], ...asked }), bad, `${label}: refuses a kind it was not asked for`);
    reply = () => json(answer, 404);
    await assert.rejects(timeline.signals(asked), (err) => err instanceof OpenVibeError && err.status === 404, `${label}: a private object stays an error`);
}

(async () => {
    // Load each surface by the package's own name, the way a site or service imports it.
    await run(require('openvibe-sdk'), 'node export');
    await run(require(path.join(__dirname, '..', pkg.exports['.'].browser)), 'browser condition');
    await run(await import('openvibe-sdk/browser/openvibe-sdk.mjs'), 'browser bundle');
    console.log('timeline-signals.test.js passed');
})().catch((err) => { console.error(err); process.exit(1); });
