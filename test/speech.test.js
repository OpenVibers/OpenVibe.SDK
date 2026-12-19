'use strict';
const assert = require('node:assert/strict');
const { createSpeechClient, MCP_TOOLS } = require('../src/speech');
const { createClient } = require('../src/core');
const { stubServer, send } = require('./helpers');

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
                headers: { get: (h) => (h === 'content-type' ? 'audio/mpeg' : h === 'x-openvibe-run-id' ? 'run_tts_1' : null) },
                data: new Uint8Array([82, 73, 70, 70]).buffer,
            };
        }
        if (opts.path === '/v1/audio/transcribe') return { data: { object_id: opts.json.object_id, lang: opts.json.lang || 'auto', language: 'en', text: 'from the object', segments: [{ start: 0, end: 1.5, text: 'from the object', words: [{ start: 0, end: 0.5, text: 'from' }, { start: 0.5, end: 1.5, text: 'the object' }] }], run_id: 'run_obj_1' } };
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

    // transcribeObject: POST /v1/audio/transcribe with the route's fields, lowercased two-letter lang,
    // finite ranges, booleans, run id, and the route's own long-wait limits (AI waits 60 s by default).
    const OBJ = 'med_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const objTx = await speech.transcribeObject(OBJ, { lang: 'PT', words: true, start_sec: 2, seconds: 30, low_power: true });
    assert.equal(objTx.object_id, OBJ);
    assert.equal(objTx.text, 'from the object');
    assert.equal(objTx.run_id, 'run_obj_1');
    const objTxCall = calls.find((c) => c.path === '/v1/audio/transcribe');
    assert.deepStrictEqual(objTxCall.json, { object_id: OBJ, lang: 'pt', words: true, start_sec: 2, seconds: 30, low_power: true });
    assert.equal(objTxCall.timeoutMs, 65000, 'the route sets its own per-attempt timeout above AI\'s 60 s wait');
    assert.equal(objTxCall.deadlineMs, 130000, 'the route sets its own total deadline');
    const objMin = await speech.transcribeObject(OBJ);
    assert.deepStrictEqual(calls.filter((c) => c.path === '/v1/audio/transcribe').at(-1).json, { object_id: OBJ }, 'optional fields are omitted when absent');
    assert.equal(objMin.language, 'en');
    await assert.rejects(() => speech.transcribeObject(''), (e) => e.code === 'speech.object_required');
    await assert.rejects(() => speech.transcribeObject('bad id'), (e) => e.code === 'speech.input_invalid' && /objectId/.test(e.message));
    // The live.media.transcribe workflow schema is language: ^(auto|[a-z]{2})$ -- pt-BR/pseudo/long
    // tags must be refused, never truncated or forwarded for the server to reject.
    const beforeBad = calls.length;
    const badInputs = [
        ['regional tag pt-BR', { lang: 'PT-BR' }, /two-letter/],
        ['three-letter language', { language: 'fil' }, /two-letter/],
        ['overlong language', { lang: 'a'.repeat(30) }, /two-letter/],
        ['non-string language', { lang: 7 }, /string/],
        ['NaN start_sec', { start_sec: NaN }, /start_sec/],
        ['Infinity start_sec', { start_sec: Infinity }, /start_sec/],
        ['negative start_sec', { start_sec: -1 }, /start_sec/],
        ['start_sec past 36000', { start_sec: 36001 }, /start_sec/],
        ['string start_sec', { start_sec: '2' }, /start_sec/],
        ['NaN seconds', { seconds: NaN }, /seconds/],
        ['fractional seconds', { seconds: 1.5 }, /seconds/],
        ['zero seconds', { seconds: 0 }, /seconds/],
        ['seconds past 36000', { seconds: 36001 }, /seconds/],
        ['non-boolean words', { words: 'yes' }, /words/],
        ['non-boolean low_power', { low_power: 1 }, /low_power/],
        ['non-positive timeoutMs', { timeoutMs: 0 }, /timeoutMs/],
        ['nonfinite deadlineMs', { deadlineMs: Infinity }, /deadlineMs/],
    ];
    for (const [what, bad, re] of badInputs) {
        await assert.rejects(() => speech.transcribeObject(OBJ, bad), (e) => e.code === 'speech.input_invalid' && re.test(e.message), what);
    }
    assert.equal(calls.length, beforeBad, 'invalid transcribeObject inputs are refused client-side, never sent');
    const autoTx = await speech.transcribeObject(OBJ, { lang: 'AUTO' });
    assert.equal(autoTx.lang, 'auto');
    assert.equal(calls.filter((c) => c.path === '/v1/audio/transcribe').at(-1).json.lang, 'auto');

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

    // MCP: the tool list names the six operations; mcpCall dispatches by name and can extend the deadline
    assert.deepEqual(MCP_TOOLS.map((t) => t.name), ['speech_transcribe', 'speech_transcribe_object', 'speech_tts', 'speech_captions', 'speech_describe', 'speech_translate']);
    const txTool = MCP_TOOLS.find((t) => t.name === 'speech_transcribe_object');
    assert.ok(txTool.inputSchema.properties.timeoutMs, 'the MCP tool exposes timeoutMs');
    assert.ok(txTool.inputSchema.properties.deadlineMs, 'the MCP tool exposes deadlineMs');
    const viaMcp = await speech.mcpCall('speech_tts', { text: 'hi', voice: 'voice-7' });
    assert.equal(viaMcp.voice, 'voice-7');
    const viaMcpObj = await speech.mcpCall('speech_transcribe_object', { object_id: OBJ, words: true });
    assert.equal(viaMcpObj.text, 'from the object');
    assert.equal(calls.filter((c) => c.path === '/v1/audio/transcribe').at(-1).json.words, true);
    await speech.mcpCall('speech_transcribe_object', { object_id: OBJ, timeoutMs: 90000, deadlineMs: 180000 });
    const mcpExtended = calls.filter((c) => c.path === '/v1/audio/transcribe').at(-1);
    assert.equal(mcpExtended.timeoutMs, 90000);
    assert.equal(mcpExtended.deadlineMs, 180000);
    assert.ok(viaMcp.audio_base64.length > 0);
    await assert.rejects(() => speech.mcpCall('nope', {}), /unknown speech tool/);

    // Base64 in is base64 out (09:57): a plain string is already-encoded audio, wrapped once --
    // never re-encoded (which would double-encode the payload for direct and MCP callers).
    {
        const before = calls.length;
        await speech.transcribe('AQID', { mime: 'audio/wav' });
        const b64Call = calls.slice(before).find((c) => c.via === 'json');
        assert.strictEqual(b64Call.json.input.audio.data_url, 'data:audio/wav;base64,AQID', 'a base64 string is wrapped, not re-encoded');
        await speech.mcpCall('speech_transcribe', { audio_base64: 'AQID', mime: 'audio/wav' });
        const mcpB64Call = calls.slice(before).filter((c) => c.via === 'json').pop();
        assert.strictEqual(mcpB64Call.json.input.audio.data_url, 'data:audio/wav;base64,AQID', 'MCP audio_base64 is not double-encoded');
        await assert.rejects(() => speech.transcribe('not base64!!', {}), (e) => e.code === 'speech.audio_invalid', 'a non-base64 string is refused, not encoded as binary text');
    }

    // Completion + deadline (09:57): a run still going after the server-side wait is polled to
    // completion; timeoutMs reaches the underlying calls; wait:false opts out with the envelope.
    {
        let polls = 0;
        const calls2 = [];
        const client2 = {
            async json(opts) {
                calls2.push(opts);
                if (opts.method === 'POST') return { run: { id: 'run_2', status: 'running' } };
                polls++;
                return { run: { id: 'run_2', status: polls >= 2 ? 'succeeded' : 'running', output: polls >= 2 ? { text: 'polled', language: 'en', segments: [] } : undefined } };
            },
            async request() { throw new Error('unused'); },
        };
        const speech2 = createSpeechClient(client2);
        const polled = await speech2.transcribe(Buffer.from([1, 2, 3]), { wait: 10, timeoutMs: 30000 });
        assert.strictEqual(polled.text, 'polled', 'a still-running run is polled to completion');
        assert.ok(polls >= 2, 'waitFor polled the run');
        const createCall = calls2.find((c) => c.method === 'POST');
        assert.strictEqual(createCall.timeoutMs, 30000, 'timeoutMs reaches the underlying call');
        const envelope = await speech2.transcribe(Buffer.from([1]), { wait: false });
        assert.strictEqual(envelope.run.status, 'running', 'wait:false resolves the create envelope as-is');
    }

    // One deadline across creation + polling (10:07): a result landing after the budget
    // expires is late, never a success; a failed run rejects instead of resolving null.
    {
        const slowClient = {
            async json(opts) {
                if (opts.method === 'POST') return { run: { id: 'run_slow', status: 'running' } };
                await new Promise((r) => setTimeout(r, 100));
                return { run: { id: 'run_slow', status: 'succeeded', output: { text: 'late', language: 'en', segments: [] } } };
            },
            async request() { throw new Error('unused'); },
        };
        const speechSlow = createSpeechClient(slowClient);
        await assert.rejects(() => speechSlow.transcribe(Buffer.from([1]), { timeoutMs: 5 }), /still .* after \d+ ms/, 'a poll landing after the deadline is rejected as late');
        const failClient = {
            async json(opts) {
                if (opts.method === 'POST') return { run: { id: 'run_f', status: 'running' } };
                return { run: { id: 'run_f', status: 'failed', error: 'boom' } };
            },
            async request() { throw new Error('unused'); },
        };
        const speechFail = createSpeechClient(failClient);
        await assert.rejects(() => speechFail.transcribe(Buffer.from([1]), { timeoutMs: 5000 }), (e) => e.code === 'speech.transcribe_failed' && e.run && e.run.status === 'failed', 'a failed run rejects, never resolves as a transcript');
        // The remaining deadline rides each poll request (10:12), not just the loop checks.
        let pollTimeout = null;
        const timedClient = {
            async json(opts) {
                if (opts.method === 'POST') return { run: { id: 'run_t', status: 'running' } };
                pollTimeout = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : null;
                await new Promise((r) => setTimeout(r, 100));
                return { run: { id: 'run_t', status: 'succeeded', output: { text: 'late', language: 'en', segments: [] } } };
            },
            async request() { throw new Error('unused'); },
        };
        await assert.rejects(() => createSpeechClient(timedClient).transcribe(Buffer.from([1]), { timeoutMs: 5 }), /after \d+ ms/, 'late poll result rejected');
        assert.ok(pollTimeout !== null && pollTimeout >= 1 && pollTimeout <= 5, `the poll request carried the remaining deadline (got ${pollTimeout})`);
        // A batch run's last known state survives expiry (10:12), never "still unknown".
        const batchClient = {
            async json(opts) {
                if (opts.method === 'POST') return { run: { id: 'run_b', status: 'queued', latency_class: 'batch' } };
                return { run: { id: 'run_b', status: 'queued', latency_class: 'batch' } };
            },
            async request() { throw new Error('unused'); },
        };
        await assert.rejects(
            () => createSpeechClient(batchClient).transcribe(Buffer.from([1]), { timeoutMs: 30 }),
            (e) => e.code === 'speech.transcribe_pending' && e.run && e.run.status === 'queued',
            'an expired batch wait preserves the last known queued run',
        );
    }


    // Slow response through the real core transport: the route must not inherit the core client's
    // 10 s/30 s defaults (here scaled to 20 ms), and an explicit deadline must still be honoured.
    {
        const slowSrv = await stubServer(async (req, res, body) => {
            const b = JSON.parse(String(body || '{}'));
            await new Promise((r) => setTimeout(r, 80));
            return send(res, 200, { object_id: b.object_id, lang: b.lang || 'auto', language: 'en', text: 'slow object', segments: [{ start: 0, end: 1, text: 'slow object' }], run_id: 'run_slow_obj' });
        });
        try {
            const real = createSpeechClient(createClient({ baseUrls: { ai: slowSrv.url }, token: 't', timeoutMs: 20, deadlineMs: 20, retries: 0 }));
            const got = await real.transcribeObject(OBJ, { lang: 'EN', words: true });
            assert.equal(got.text, 'slow object');
            assert.equal(got.run_id, 'run_slow_obj');
            assert.deepStrictEqual(JSON.parse(String(slowSrv.requests[0].body)), { object_id: OBJ, lang: 'en', words: true });
            await assert.rejects(
                () => real.transcribeObject(OBJ, { timeoutMs: 20, deadlineMs: 20 }),
                (e) => e.code === 'sdk.timeout' || e.code === 'sdk.deadline_exceeded',
                'an explicit short timeout/deadline still wins over the route defaults',
            );
        } finally { await slowSrv.close(); }
    }

    console.log('speech client: transcribe run, tts bytes+meta, captions/describe/translate shapes, MCP dispatch');
})().catch((e) => { console.error(e); process.exitCode = 1; });
