'use strict';
const assert = require('assert');

const OBJECT = 'med_00000000000000000000000000';
const OTHER = 'med_11111111111111111111111111';
const document = {
    object_id: OBJECT, app_id: 'live', kind: 'vod', duration_ms: 12500, language: null,
    segments: [{ start_ms: 0, end_ms: 1200, text: 'Hello', speaker: null }],
    text: 'Hello',
    sound_events: [
        { start_ms: 1000, end_ms: 2000, label: 'music', confidence: 0.8 },
        { start_ms: 3000, end_ms: 4000, label: 'crowd', text: 'crowd' },
    ],
};
const translation = {
    object_id: OBJECT, app_id: 'live', kind: 'vod', duration_ms: 12500, language: 'pt-BR', source_language: 'en',
    segments: [{ start_ms: 0, end_ms: 1200, text: 'Olá', speaker: null, source_text: 'Hello' }],
    text: 'Olá',
};
const audioEvents = {
    object_id: OBJECT, app_id: 'live', kind: 'vod', duration_ms: 12500, language: null,
    sound_events: [{ start_ms: 1000, end_ms: 2000, label: 'music', text: 'music' }],
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const text = (body, type) => new Response(body, { status: 200, headers: { 'content-type': `${type}; charset=utf-8` } });

async function runSuite(mod, label) {
    const { createClient, OpenVibeError } = mod;
    const createTranscriptClient = mod.transcript && mod.transcript.createTranscriptClient;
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

    // JSON transcript read: canonical object in the path, owner bearer, validated response.
    {
        seen.length = 0;
        const client = make(json(document));
        assert.strictEqual(typeof client.transcript, 'function');
        const out = await client.transcript(OBJECT).get();
        assert.deepStrictEqual(out, document);
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, `https://media.example/v1/transcripts/${OBJECT}`);
        assert.strictEqual(url.search, '');
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(seen[0].init.headers.get('authorization'), 'Bearer owner-token');
        assert.strictEqual(seen[0].init.headers.get('accept'), 'application/json');
    }

    // Caption formats are path extensions with text responses and the matching Accept headers.
    {
        seen.length = 0;
        let reply = text('WEBVTT\n\n00:00:00.000 --> 00:00:01.200\nHello\n', 'text/vtt');
        const client = make(() => reply);
        const vtt = await client.transcript(OBJECT).captions('vtt');
        assert.match(vtt, /^WEBVTT/);
        assert.strictEqual(new URL(seen[0].url).pathname, `/v1/transcripts/${OBJECT}.vtt`);
        assert.strictEqual(seen[0].init.headers.get('accept'), 'text/vtt');
        assert.strictEqual(seen[0].init.redirect, 'manual', 'captions must not follow a redirect to another object');
        reply = text('1\n00:00:00,000 --> 00:00:01,200\nHello\n', 'application/x-subrip');
        const srt = await client.transcript(OBJECT).captions('srt');
        assert.match(srt, /^1\n/);
        assert.strictEqual(new URL(seen[1].url).pathname, `/v1/transcripts/${OBJECT}.srt`);
        assert.strictEqual(seen[1].init.headers.get('accept'), 'application/x-subrip');
        assert.strictEqual(seen[1].init.redirect, 'manual');
    }

    // A stored translation canonicalizes the language tag and validates the translated segment.
    {
        seen.length = 0;
        const client = make(json(translation));
        const out = await client.transcript(OBJECT).translation('pt-br');
        assert.deepStrictEqual(out, translation);
        assert.strictEqual(new URL(seen[0].url).pathname, `/v1/transcripts/${OBJECT}/translations/pt-BR`);
        const translated = await make(text('1\n00:00:00,000 --> 00:00:01,200\nOlá\n', 'application/x-subrip'))
            .transcript(OBJECT).translatedCaptions('pt-br', 'srt');
        assert.match(translated, /Olá/);
        assert.strictEqual(new URL(seen[1].url).pathname, `/v1/transcripts/${OBJECT}/translations/pt-BR.srt`);
    }

    // Sound descriptions alone, including trimmed clip cues that carry text beside label.
    {
        seen.length = 0;
        const client = make(json(audioEvents));
        const out = await client.transcript(OBJECT).audioEvents();
        assert.deepStrictEqual(out, audioEvents);
        assert.strictEqual(new URL(seen[0].url).pathname, `/v1/audio-events/${OBJECT}`);
    }

    // An empty document is valid; no speech and no sound events is not an error.
    {
        const empty = { ...document, segments: [], text: '', sound_events: [] };
        const out = await make(json(empty)).transcript(OBJECT).get();
        assert.deepStrictEqual(out, empty);
    }

    // Invalid arguments never reach the network.
    {
        seen.length = 0;
        const client = make(json(document));
        assert.throws(() => client.transcript('med_bad'), TypeError);
        const api = client.transcript(OBJECT);
        await assert.rejects(api.translation('../es'), TypeError);
        await assert.rejects(api.translation('not a tag'), TypeError);
        await assert.rejects(api.translatedCaptions('es', 'txt'), TypeError);
        await assert.rejects(api.captions('txt'), TypeError);
        assert.strictEqual(seen.length, 0);
    }

    // Wrong-object echoes or malformed documents are rejected as bad responses.
    {
        const rejectWith = async (reply, call) => {
            await assert.rejects(call(make(reply)), (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response');
        };
        await rejectWith(json({ ...document, object_id: OTHER }), (c) => c.transcript(OBJECT).get());
        await rejectWith(json({ ...document, segments: [{ start_ms: 0, end_ms: 10, text: 'Hi' }] }), (c) => c.transcript(OBJECT).get());
        await rejectWith(json({ ...document, sound_events: [{ start_ms: 0, end_ms: 10, label: 'x', confidence: 2 }] }), (c) => c.transcript(OBJECT).get());
        await rejectWith(json({ ...translation, segments: [{ start_ms: 0, end_ms: 10, text: 'Hi', speaker: null, source_text: '' }] }), (c) => c.transcript(OBJECT).translation('es'));
        await rejectWith(json({ ...audioEvents, object_id: OTHER }), (c) => c.transcript(OBJECT).audioEvents());
        await rejectWith(json({ ...translation, language: null }), (c) => c.transcript(OBJECT).translation('pt-BR'));
        await rejectWith(json({ ...translation, language: 'es' }), (c) => c.transcript(OBJECT).translation('pt-BR'));
        await rejectWith(text('WEBVTT\n', 'application/json'), (c) => c.transcript(OBJECT).captions('vtt'));
        await rejectWith(json(document), (c) => c.transcript(OBJECT).captions('vtt'));
    }

    // The real client preserves redirect:'manual' and never turns a 302 into another object's captions.
    {
        let redirectSeen = null;
        const client = createClient({
            baseUrls: { media: 'https://media.example' },
            audiences: { media: 'openvibe.media' },
            token: 'owner-token',
            retries: 0,
            fetch: async (url, init) => {
                redirectSeen = init.redirect;
                if (init.redirect !== 'manual') return text('WEBVTT\n\nOther object\n', 'text/vtt');
                return new Response('', { status: 302, headers: { location: `/v1/transcripts/${OTHER}.vtt` } });
            },
        });
        await assert.rejects(() => client.transcript(OBJECT).captions('vtt'), (err) => err instanceof OpenVibeError && err.status === 302);
        assert.strictEqual(redirectSeen, 'manual');
    }

    console.log(`transcript sdk (${label}): JSON, captions (clip cues, manual redirects), translations, audio events, validation and argument checks pass`);
}

(async () => {
    await runSuite(require('../src/core'), 'cjs');
    const browser = await import('../browser/openvibe-sdk.mjs');
    await runSuite(browser, 'browser');
})().catch((err) => { console.error(err); process.exit(1); });
