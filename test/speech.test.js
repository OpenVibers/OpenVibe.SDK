'use strict';
const assert = require('node:assert/strict');
const { createSpeechClient, MCP_TOOLS } = require('../src/speech');

const calls = [];
const client = {
    async json(opts) {
        calls.push({ via: 'json', ...opts });
        assert.equal(opts.path, '/api/v1/runs');
        assert.equal(opts.json.workflow, 'ai.transcribe');
        return { run: { id: 'run_1', status: 'succeeded', output: { text: 'hello world', language: 'en', segments: [{ start: 0, end: 1, text: 'hello world' }] } } };
    },
    async request(opts) {
        calls.push({ via: 'request', ...opts });
        if (opts.path === '/v1/audio/speech') {
            return {
                res: { headers: { get: (h) => (h === 'content-type' ? 'audio/mpeg' : h === 'x-openvibe-run-id' ? 'run_tts_1' : null) } },
                data: new Uint8Array([82, 73, 70, 70]).buffer,
            };
        }
        if (opts.path === '/v1/audio/captions') return { data: { object_id: opts.json.object_id, lang: opts.json.lang || 'en', kind: opts.json.kind || 'captions', found: false, segments: [] } };
        if (opts.path === '/v1/audio/descriptions') return { data: { object_id: opts.json.object_id, lang: opts.json.lang || 'en', cues: [{ start: 0, end: 2, kind: 'sound', sound: 'waves' }], scene: 'none' } };
        if (opts.path === '/v1/audio/translate') return { data: { object_id: opts.json.object_id, lang: opts.json.lang, source_lang: opts.json.source_lang || 'auto', segments: opts.json.segments.map((s) => ({ ...s, translation: s.text })), runs: ['run_t'] } };
        throw new Error('unexpected path ' + opts.path);
    },
};

(async () => {
    const speech = createSpeechClient(client);

    // transcribe: a Buffer becomes a data: URL inside the ai.transcribe run input, language pinned lower-case
    const out = await speech.transcribe(Buffer.from([1, 2, 3]), { mime: 'audio/wav', language: 'EN' });
    assert.equal(out.text, 'hello world');
    const runCall = calls.find((c) => c.via === 'json');
    assert.ok(runCall.json.input.audio.data_url.startsWith('data:audio/wav;base64,'));
    assert.equal(runCall.json.input.language, 'en');
    assert.equal(runCall.json.input.audio.mime, 'audio/wav');

    // tts: bytes by default, meta on request; body carries text + voice only
    const plain = await speech.tts('hello', { voice: 'voice-7' });
    assert.ok(Buffer.isBuffer(plain));
    assert.equal(plain[0], 82);
    const meta = await speech.tts('hello', { voice: 'voice-7', meta: true });
    assert.equal(meta.contentType, 'audio/mpeg');
    assert.equal(meta.voice, 'voice-7');
    const ttsCall = calls.filter((c) => c.path === '/v1/audio/speech')[0];
    assert.equal(ttsCall.responseType, 'arrayBuffer');
    assert.deepStrictEqual(ttsCall.json, { model: 'tts-1', input: 'hello', voice: 'voice-7', response_format: 'mp3' },
        'the OpenAI shape the route actually reads (model + input + voice)');
    assert.equal(meta.runId, 'run_tts_1');
    await assert.rejects(() => speech.tts('hello'), /voice id is required/, 'no voice: refused client-side, the route has no default');
    await assert.rejects(() => speech.tts('   '), /non-empty/);

    // captions / describe / translate: object ids and segments pass through untouched; consent only when true
    const caps = await speech.captions('obj_9', { lang: 'DE' });
    assert.equal(caps.object_id, 'obj_9');
    assert.equal(caps.found, false, 'no stored track yet says so plainly');
    const capCall = calls.find((c) => c.path === '/v1/audio/captions');
    assert.equal(capCall.json.lang, 'de');

    const desc = await speech.describe('obj_9', { events: [{ start_sec: 0, end_sec: 2, label: 'Waves', confidence: 0.9 }], scene_notes: [{ start: 3, end: 5, text: 'a pier' }], duration: 60 }, { consent: true });
    assert.equal(desc.cues[0].sound, 'waves');
    const descCall = calls.find((c) => c.path === '/v1/audio/descriptions');
    assert.equal(descCall.json.consent, true);
    assert.equal(descCall.json.duration, 60);
    assert.equal(descCall.json.events[0].label, 'Waves');

    // Translate: start/end aliases fold to from/to, extras dropped, words untouched.
    const tr = await speech.translate('obj_9', 'FR', [{ start: 0, end: 1, text: 'hi', extra: 'drop' }, { from: 2, to: 3, text: 'there', speaker: 'Ana' }]);
    assert.equal(tr.lang, 'fr');
    const trCall = calls.find((c) => c.path === '/v1/audio/translate');
    assert.deepStrictEqual(trCall.json.segments, [{ from: 0, to: 1, text: 'hi' }, { from: 2, to: 3, text: 'there', speaker: 'Ana' }]);
    assert.equal(trCall.json.consent, undefined);

    // MCP: the tool list names the five operations; mcpCall dispatches by name
    assert.deepEqual(MCP_TOOLS.map((t) => t.name), ['speech_transcribe', 'speech_tts', 'speech_captions', 'speech_describe', 'speech_translate']);
    const viaMcp = await speech.mcpCall('speech_tts', { text: 'hi', voice: 'voice-7' });
    assert.equal(viaMcp.voice, 'voice-7');
    assert.ok(viaMcp.audio_base64.length > 0);
    await assert.rejects(() => speech.mcpCall('nope', {}), /unknown speech tool/);

    console.log('speech client: transcribe run, tts bytes+meta, captions/describe/translate shapes, MCP dispatch');
})().catch((e) => { console.error(e); process.exitCode = 1; });
