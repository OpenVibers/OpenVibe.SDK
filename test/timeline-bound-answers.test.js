'use strict';
// sdk.timeline(id).at() and .search() accept only the answer to the question asked (plan new 89).
// at(): a located answer must hold the asked instant inside its wall span, at the same offset from the
// wall start as elapsed_ms has from from_ms; wall and elapsed lengths may legitimately differ.
// search(): the window must be the asked one, and the matches must be of asked kinds, at most the asked
// limit, in time order, each a positive span (or a marker instant) inside the window.
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const T0 = Date.parse('2026-12-17T10:00:00.000Z');
const ISO = (ms) => new Date(ms).toISOString();
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

// One calibrated group: elapsed 0..9000 over wall T0..T0+9040 (the capture clock ran 40 ms longer).
// Built on purpose with wall and elapsed lengths that do not match, and the offset still exact.
const drifted = {
    object_id: OBJECT, at: ISO(T0 + 5000), elapsed_ms: 5000, in_gap: false,
    range: { from_ms: 0, to_ms: 9000, from: ISO(T0), to: ISO(T0 + 9040) }, revision: 4,
};
const search = {
    object_id: OBJECT, revision: 7, query: 'launch', from_ms: 1000, to_ms: 61000,
    tracks: { transcript: { available: true }, sound: { available: false, reason: 'not_requested' }, markers: { available: true } },
    matches: [
        { kind: 'transcript', at_ms: 1000, end_ms: 3400, text: 'launch now' },
        { kind: 'marker', at_ms: 5000, marker_kind: 'chapter', label: 'Launch' },
        { kind: 'transcript', at_ms: 5000, end_ms: 61000, text: 'after launch' },
    ],
    truncated: false,
};
const asked = { q: 'launch', kinds: ['transcript', 'markers'], from: 1000, to: 61000, limit: 3 };

async function run(sdk, label) {
    let reply = null;
    const client = sdk.createClient({
        baseUrls: { media: 'https://media.example' }, audiences: { media: 'openvibe.media' },
        token: 'owner-token', retries: 0, fetch: async () => json(reply),
    });
    const timeline = client.timeline(OBJECT);
    const bad = (err) => err && err.code === 'sdk.bad_response';

    reply = drifted;
    assert.deepStrictEqual(await timeline.at(T0 + 5000), drifted, `${label}: a drifted calibrated group is a real answer`);
    reply = { ...drifted, at: ISO(T0), elapsed_ms: 0 };
    assert.deepStrictEqual((await timeline.at(T0)).elapsed_ms, 0, `${label}: the group start belongs to the group`);
    // Media's answer for the last wall millisecond of a group whose ends round from 90 kHz ticks apart:
    // anchor at tick 45, group ticks [45, 90018) is elapsed [1, 1000) over wall [T0, T0 + 1000).
    const rounded = { object_id: OBJECT, at: ISO(T0 + 999), elapsed_ms: 1000, in_gap: false,
        range: { from_ms: 1, to_ms: 1000, from: ISO(T0), to: ISO(T0 + 1000) }, revision: 5 };
    reply = rounded;
    assert.deepStrictEqual(await timeline.at(T0 + 999), rounded, `${label}: the last wall millisecond of a rounded group is a real answer`);

    for (const [why, body, at] of [
        ['elapsed offset differs from the wall offset', { ...drifted, elapsed_ms: 5040 }, T0 + 5000],
        ['an answer for an earlier instant in the same group', { ...drifted, at: ISO(T0 + 5000), elapsed_ms: 4000 }, T0 + 5000],
        ['the asked instant is before the wall span', { ...drifted, at: ISO(T0 - 1), elapsed_ms: 0 }, T0 - 1],
        ['the asked instant is at the wall end', { ...drifted, at: ISO(T0 + 9040), elapsed_ms: 8999,
            range: { ...drifted.range, from: ISO(T0 + 41) } }, T0 + 9040],
        ['elapsed past the group end', { ...rounded, at: ISO(T0 + 1000), elapsed_ms: 1001,
            range: { ...rounded.range, to: ISO(T0 + 1001) } }, T0 + 1000],
        ['a reversed wall span', { ...drifted, range: { ...drifted.range, from: ISO(T0 + 9040), to: ISO(T0) } }, T0 + 5000],
        ['an empty wall span', { ...drifted, range: { ...drifted.range, to: ISO(T0) } }, T0 + 5000],
    ]) {
        reply = body;
        await assert.rejects(timeline.at(at), bad, `${label}: at refuses ${why}`);
    }

    reply = search;
    assert.deepStrictEqual(await timeline.search(asked), search, `${label}: the asked search is accepted`);
    reply = { ...search, from_ms: 0, to_ms: 12345, matches: [] };
    assert.strictEqual((await timeline.search({ q: 'launch' })).to_ms, 12345, `${label}: an unset to lets Media pick the end`);

    // Media keeps a transcript segment or sound event whose start equals its end (or rounds to it).
    const empty = { ...search, tracks: { ...search.tracks, sound: { available: true } }, matches: [
        { kind: 'transcript', at_ms: 2000, end_ms: 2000, text: 'launch' }, { kind: 'sound', at_ms: 4000, end_ms: 4000, label: 'launch' }] };
    reply = empty;
    assert.deepStrictEqual(await timeline.search({ ...asked, kinds: undefined }), empty, `${label}: an empty span inside the window is a real match`);

    const m = search.matches;
    for (const [why, body] of [
        ['a window that starts elsewhere', { ...search, from_ms: 0 }],
        ['a window that ends elsewhere', { ...search, to_ms: 60000, matches: m.slice(0, 2) }],
        ['more matches than the limit', { ...search, matches: [...m, { ...m[1], at_ms: 6000 }] }],
        ['truncated with room left', { ...search, matches: m.slice(0, 2), truncated: true }],
        ['a kind that was not asked', { ...search, matches: [{ kind: 'sound', at_ms: 2000, end_ms: 2500, label: 'launch' }] }],
        ['matches out of time order', { ...search, matches: [m[1], m[0]] }],
        ['an empty span at the window end', { ...search, matches: [{ ...m[2], at_ms: 61000, end_ms: 61000 }] }],
        ['an empty span at the window start', { ...search, matches: [{ ...m[0], end_ms: 1000 }] }],
        ['a reversed span', { ...search, matches: [{ ...m[0], at_ms: 3400, end_ms: 1200 }] }],
        ['a span before the window', { ...search, matches: [{ ...m[0], at_ms: 999 }] }],
        ['a span past the window', { ...search, matches: [{ ...m[2], end_ms: 61001 }] }],
        ['a marker at the window end', { ...search, matches: [{ ...m[1], at_ms: 61000 }] }],
    ]) {
        reply = body;
        await assert.rejects(timeline.search(asked), bad, `${label}: search refuses ${why}`);
    }
    reply = { ...search, from_ms: 0, to_ms: 31 * 24 * 3600 * 1000, matches: [] };
    await assert.rejects(timeline.search({ q: 'launch' }), bad, `${label}: search refuses a window over 30 days`);
}

(async () => {
    await run(require('../src/core'), 'node');
    await run(await import('../browser/openvibe-sdk.mjs'), 'browser');
    console.log('timeline-bound-answers.test.js passed');
})().catch((err) => { console.error(err); process.exit(1); });
