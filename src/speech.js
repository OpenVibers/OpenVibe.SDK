/**
 * Client for OpenVibe.AI speech routes (M26, speech map steps 3-7):
 *
 *   speech.transcribe(audio, opts)  ai.transcribe run (live.stt via the router) -> {text, language, segments}
 *   speech.transcribeObject(objectId, opts)  POST /v1/audio/transcribe -> {object_id, lang, language, text, segments, run_id}
 *     (opts: lang/language, words, start_sec 0..36000, seconds 1..36000 whole, low_power, timeoutMs, deadlineMs)
 *   speech.tts(text, {voice})        POST /v1/audio/speech          -> Buffer (audio bytes), or {buffer, contentType, voice, runId} with meta
 *   speech.captions(objectId, opts)  POST /v1/audio/captions        -> the stored track ({found:false} when none built yet)
 *   speech.describe(objectId, in)    POST /v1/audio/descriptions    -> {cues, scene} (sound cues from classifier events; scene lines model-rewritten only with consent)
 *   speech.translate(objectId, lang) POST /v1/audio/translate       -> {segments with translation, runs}
 *
 * Transcription goes through the standard run (`ai.transcribe`, cache none, the audio is
 * not kept), so it carries the usual capabilities, metering and cost controls. The other
 * four are first-party audio routes on OpenVibe.AI: descriptions and translate are
 * consent-gated on the object owner, and every one needs the matching ai.* capability.
 *
 * Live captions travel the one streaming interface (M30 step 1): `speech.stream(opts)` opens
 * /v1/audio/stream on OpenVibe.AI (hello/ready, PCM16 or WAV segments in, timed cues out) — the
 * same wire protocol browser/Link engines will speak. It needs a token with ai.run.create passed
 * as { token } (a WebSocket cannot borrow the HTTP client's per-request auth), delivered as the
 * access_token query parameter.
 *
 * `object_id` is the Media object the caller already works with; the caller passes the
 * segments it has (from transcribe - or its own captions) and this client never invents
 * or drops a word: translate chunks the list as given, describe adds cues only.
 *
 * MCP: `speech.mcpTools` is the tool list for an MCP server fronting these routes and
 * `speech.mcpCall(name, args)` speaks to the same operations by their MCP names.
 * OpenVibe.AI serves no /mcp endpoint yet, so mcpCall answers from the direct routes
 * below (the same names and arguments), which keeps agents working today.
 */
'use strict';

const { createAiClient } = require('./ai');
const { OpenVibeError } = require('./core/errors');

const MIME_BY_EXT = {
    wav: 'audio/wav', wave: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/opus',
    m4a: 'audio/mp4', mp4: 'audio/mp4', webm: 'audio/webm', flac: 'audio/flac',
};

// POST /v1/audio/transcribe waits for its run server-side (AI_MAX_WAIT_MS, 60 s by default),
// while the core client defaults to 10 s per attempt and 30 s in all. The route therefore sets
// both limits itself, with room for a second attempt inside the total deadline; callers (and the
// MCP tool) can extend either one with timeoutMs/deadlineMs.
const TRANSCRIBE_TIMEOUT_MS = 65000;
const TRANSCRIBE_DEADLINE_MS = 130000;
const OBJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/;
// The route lowercases lang and forwards it to the live.media.transcribe workflow, whose schema is
// language: ^(auto|[a-z]{2})$ -- regional tags like pt-br pass the route's format check but fail
// the workflow, so the client refuses them up front instead of truncating or passing them on.
const SPEECH_LANG_RE = /^(?:auto|[a-z]{2})$/;
const inputError = (message) => new OpenVibeError({ code: 'speech.input_invalid', message });

function positiveMs(value, name) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw inputError(`transcribeObject: ${name} must be a positive finite number of milliseconds`);
    return value;
}

function audioDataUrl(audio, mime) {
    if (typeof audio === 'string') {
        if (/^data:[^;,]+;base64,/.test(audio)) return audio;
        // A plain string is ALREADY base64 (the shape MCP audio_base64 and direct callers
        // pass): it is wrapped, never re-encoded -- re-encoding the base64 text double-encodes
        // the audio and the service decodes garbage (09:57).
        const clean = audio.replace(/\s+/g, '');
        if (/^[A-Za-z0-9+/]+={0,2}$/.test(clean) && clean.length >= 4) {
            const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
            return `data:${mime || 'application/octet-stream'};base64,${padded}`;
        }
        throw new OpenVibeError({ code: 'speech.audio_invalid', message: 'audio string must be base64 or a data: URL' });
    }
    if (Buffer.isBuffer(audio) || audio instanceof Uint8Array) {
        return `data:${mime || 'application/octet-stream'};base64,${Buffer.from(audio).toString('base64')}`;
    }
    throw new OpenVibeError({ code: 'speech.audio_invalid', message: 'audio must be a Buffer, Uint8Array, base64 string, or data: URL' });
}

// Translate segments as the route reads them ({from, to, text, speaker?} in seconds); start/end
// aliases from transcribe output are folded in, everything else is dropped, words untouched.
const segmentsOf = (value) => {
    const list = Array.isArray(value) ? value : (value && value.segments) || [];
    const out = [];
    for (const s of list) {
        if (!s || typeof s.text !== 'string') continue;
        const from = Number(s.from ?? s.start), to = Number(s.to ?? s.end);
        if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || from < 0) continue;
        out.push({ from, to, text: s.text.slice(0, 2000), ...(typeof s.speaker === 'string' && s.speaker ? { speaker: s.speaker.slice(0, 80) } : {}) });
    }
    return out;
};

const MCP_TOOLS = [
    { name: 'speech_transcribe', description: 'Transcribe audio to text with timestamps and the detected (or pinned) language.', inputSchema: { type: 'object', properties: { audio_base64: { type: 'string' }, mime: { type: 'string' }, language: { type: 'string' }, wait: { type: 'number' }, timeoutMs: { type: 'number' } }, required: ['audio_base64'] } },
    { name: 'speech_transcribe_object', description: 'Transcribe one Media object (audio or video) to text with timestamps, words and the detected or pinned language.', inputSchema: { type: 'object', properties: { object_id: { type: 'string' }, lang: { type: 'string', description: 'Two-letter language like en or pt, or auto (regional tags like pt-BR are not accepted)' }, words: { type: 'boolean' }, start_sec: { type: 'number' }, seconds: { type: 'number' }, low_power: { type: 'boolean' }, timeoutMs: { type: 'number' }, deadlineMs: { type: 'number' } }, required: ['object_id'] } },
    { name: 'speech_tts', description: 'Synthesize speech from text. Returns audio bytes (base64) and the voice used.', inputSchema: { type: 'object', properties: { text: { type: 'string' }, voice: { type: 'string' }, language: { type: 'string' }, speed: { type: 'number' } }, required: ['text'] } },
    { name: 'speech_captions', description: 'Read the captions or descriptions track for a Media object id.', inputSchema: { type: 'object', properties: { object_id: { type: 'string' }, lang: { type: 'string' }, kind: { type: 'string', enum: ['captions', 'descriptions'] } }, required: ['object_id'] } },
    { name: 'speech_describe', description: 'Build an audio-description track for a Media object from classifier events and scene notes. The model rewrites scene notes only with consent.', inputSchema: { type: 'object', properties: { object_id: { type: 'string' }, events: { type: 'array' }, scene_notes: { type: 'array' }, speech_spans: { type: 'array' }, duration: { type: 'number' }, consent: { type: 'boolean' } }, required: ['object_id'] } },
    { name: 'speech_translate', description: 'Translate a Media object\u2019s segments into a language, cached per object and language. Needs the owner\u2019s consent.', inputSchema: { type: 'object', properties: { object_id: { type: 'string' }, lang: { type: 'string' }, segments: { type: 'array' }, consent: { type: 'boolean' } }, required: ['object_id', 'lang'] } },
];

function createSpeechClient(client, defaults = {}) {
    if (!client || typeof client.request !== 'function') {
        throw new TypeError('createSpeechClient(client): a core client from openvibe-sdk/core is required');
    }
    let ai = null;
    const aiClient = () => (ai ||= createAiClient(client, defaults));

    async function request(path, body, opts = {}) {
        return client.request({
            service: 'ai', path, method: 'POST', json: body,
            ...(opts.signal ? { signal: opts.signal } : {}),
            ...(opts.audience ? { audience: opts.audience } : {}),
            ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
            ...(opts.deadlineMs ? { deadlineMs: opts.deadlineMs } : {}),
        });
    }

    const speech = {
        /**
         * Transcribe audio (Buffer | Uint8Array | base64 | data: URL). Resolves the ai.transcribe
         * output {text, language, segments} once the run finishes: `wait` (ms) is the server-side
         * hold on create; a run still going after it is polled to completion, bounded overall by
         * `timeoutMs` (default 120 s). `wait: false` opts out and resolves the create answer
         * ({run}) as-is. `timeoutMs` also bounds the underlying calls.
         */
        async transcribe(audio, opts = {}) {
            const input = {
                audio: { data_url: audioDataUrl(audio, opts.mime), ...(opts.mime ? { mime: opts.mime } : {}) },
                ...(opts.language ? { language: String(opts.language).toLowerCase().slice(0, 8) } : {}),
                ...(opts.prompt ? { prompt: String(opts.prompt).slice(0, 1000) } : {}),
                ...(typeof opts.temperature === 'number' ? { temperature: opts.temperature } : {}),
            };
            const startedAt = Date.now();
            const totalMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 120000;
            const res = await aiClient().runs.create('ai.transcribe', input, {
                ...(typeof opts.wait === 'number' ? { wait: opts.wait } : {}),
                ...(typeof opts.timeoutMs === 'number' ? { timeoutMs: opts.timeoutMs, deadlineMs: opts.timeoutMs } : {}),
                signal: opts.signal,
            });
            if (opts.wait === false) return res;
            const run = res && res.run;
            // A failed/cancelled run is a failed transcript (10:07), never a null-output success.
            const rejected = (r) => {
                const err = new OpenVibeError({ code: 'speech.transcribe_failed', message: `transcription run ${r && r.id ? `${r.id} ` : ''}${(r && r.status) || 'failed'}${r && r.error ? `: ${r.error}` : ''}` });
                err.run = r;
                return err;
            };
            if (run && (run.status === 'failed' || run.status === 'cancelled')) throw rejected(run);
            if (run && (run.status === 'queued' || run.status === 'running')) {
                const remaining = Math.max(0, totalMs - (Date.now() - startedAt));
                const done = await aiClient().runs.waitFor(run.id, { timeoutMs: remaining, signal: opts.signal, initialRun: run });
                if (done && done.status === 'succeeded') return done.output !== undefined ? done.output : done;
                if (done && (done.status === 'failed' || done.status === 'cancelled')) throw rejected(done);
                // A batch run outlived the wait: its output does not exist yet -- say so with
                // the run attached instead of resolving null as a transcript.
                const err = new OpenVibeError({ code: 'speech.transcribe_pending', message: `transcription run ${done && done.id ? `${done.id} ` : ''}still ${(done && done.status) || 'running'} after the wait` });
                err.run = done;
                throw err;
            }
            return (run && run.output !== undefined) ? run.output : (res && res.output !== undefined ? res.output : res);
        },

        /**
         * Transcribe one Media object (audio or video) through POST /v1/audio/transcribe: the caller's
         * access is checked by AI before the run and again at processing time. Resolves
         * {object_id, lang, language, text, segments, run_id}. opts: { lang (or language), words,
         * start_sec, seconds (whole 1-36000), low_power, signal, timeoutMs }.
         */
        async transcribeObject(objectId, opts = {}) {
            if (!objectId) throw new OpenVibeError({ code: 'speech.object_required', message: 'transcribeObject(objectId, opts): an object id is required' });
            if (typeof objectId !== 'string' || !OBJECT_ID_RE.test(objectId)) {
                throw inputError('transcribeObject: objectId must be a Media object id');
            }
            const body = { object_id: objectId };
            const rawLang = opts.lang ?? opts.language;
            if (rawLang != null && rawLang !== '') {
                if (typeof rawLang !== 'string') throw inputError('transcribeObject: lang must be a string');
                const lang = rawLang.toLowerCase();
                if (lang.length > 20 || !SPEECH_LANG_RE.test(lang)) {
                    throw inputError('transcribeObject: lang must be a two-letter language like "en" or "pt", or "auto"');
                }
                body.lang = lang;
            }
            if (opts.words !== undefined) {
                if (typeof opts.words !== 'boolean') throw inputError('transcribeObject: words must be true or false');
                body.words = opts.words;
            }
            if (opts.start_sec !== undefined && opts.start_sec !== null) {
                if (typeof opts.start_sec !== 'number' || !Number.isFinite(opts.start_sec) || opts.start_sec < 0 || opts.start_sec > 36000) {
                    throw inputError('transcribeObject: start_sec must be a finite number from 0 to 36000');
                }
                body.start_sec = opts.start_sec;
            }
            if (opts.seconds !== undefined && opts.seconds !== null) {
                if (typeof opts.seconds !== 'number' || !Number.isInteger(opts.seconds) || opts.seconds < 1 || opts.seconds > 36000) {
                    throw inputError('transcribeObject: seconds must be a whole number from 1 to 36000');
                }
                body.seconds = opts.seconds;
            }
            if (opts.low_power !== undefined) {
                if (typeof opts.low_power !== 'boolean') throw inputError('transcribeObject: low_power must be true or false');
                body.low_power = opts.low_power;
            }
            const timeoutMs = positiveMs(opts.timeoutMs, 'timeoutMs') ?? TRANSCRIBE_TIMEOUT_MS;
            const deadlineMs = positiveMs(opts.deadlineMs, 'deadlineMs') ?? Math.max(TRANSCRIBE_DEADLINE_MS, timeoutMs);
            const { data } = await request('/v1/audio/transcribe', body, { ...opts, timeoutMs, deadlineMs });
            return data;
        },

        /**
         * Synthesize speech through POST /v1/audio/speech (OpenAI shape: model + input + voice,
         * all required by the route). Resolves a Buffer of audio, or {buffer, contentType, voice,
         * runId} with {meta:true}. An unknown voice id is refused by AI (404), never substituted.
         */
        async tts(text, opts = {}) {
            if (typeof text !== 'string' || !text.trim()) throw new OpenVibeError({ code: 'speech.text_required', message: 'tts(text): non-empty text is required' });
            if (!opts.voice) throw new OpenVibeError({ code: 'speech.voice_required', message: 'tts(text, { voice }): a voice id is required (the route has no default voice)' });
            const { headers, data } = await client.request({
                service: 'ai', path: '/v1/audio/speech', method: 'POST',
                json: {
                    model: opts.model || 'tts-1',
                    input: text.slice(0, 4096),
                    voice: opts.voice,
                    response_format: opts.format || 'mp3',
                    ...(opts.speed ? { speed: opts.speed } : {}),
                    ...(opts.on_behalf_of ? { on_behalf_of: opts.on_behalf_of } : {}),
                },
                responseType: 'arrayBuffer',
                ...(opts.signal ? { signal: opts.signal } : {}),
                ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
            });
            const buffer = Buffer.from(data);
            if (!opts.meta) return buffer;
            return {
                buffer,
                // The raw client answers {headers, data} (core/client.js): metadata rides headers.
                contentType: (headers.get('content-type') || '').split(';')[0].trim() || null,
                voice: opts.voice,
                runId: headers.get('x-openvibe-run-id') || null,
            };
        },

        /** Read a captions/descriptions track: POST /v1/audio/captions -> the cached track (or an empty one). */
        async captions(objectId, opts = {}) {
            if (!objectId) throw new OpenVibeError({ code: 'speech.object_required', message: 'captions(objectId): an object id is required' });
            const { data } = await request('/v1/audio/captions', {
                object_id: String(objectId),
                ...(opts.lang ? { lang: String(opts.lang).toLowerCase().slice(0, 16) } : {}),
                ...(opts.kind ? { kind: opts.kind } : {}),
            }, opts);
            return data;
        },

        /**
         * Build descriptions for an object: grounded sound cues from the caller's classifier events
         * ({start_sec, end_sec, label, confidence}) plus scene notes fitted into speech silences.
         * The model rewrites scene notes only with consent:true; without it they pass through.
         */
        async describe(objectId, input = {}, opts = {}) {
            if (!objectId) throw new OpenVibeError({ code: 'speech.object_required', message: 'describe(objectId, input): an object id is required' });
            const src = input && typeof input === 'object' ? input : {};
            const { data } = await request('/v1/audio/descriptions', {
                object_id: String(objectId),
                ...(Array.isArray(src.events) ? { events: src.events } : {}),
                ...(Array.isArray(src.scene_notes) ? { scene_notes: src.scene_notes } : {}),
                ...(Array.isArray(src.speech_spans) ? { speech_spans: src.speech_spans } : {}),
                ...(Number.isFinite(Number(src.duration)) && Number(src.duration) > 0 ? { duration: Number(src.duration) } : {}),
                ...(opts.consent || src.consent ? { consent: true } : {}),
                ...(opts.lang || src.lang ? { lang: String(opts.lang || src.lang).toLowerCase().slice(0, 20) } : {}),
            }, opts);
            return data;
        },

        /** Translate an object's segments (caller-supplied, as read); cached per object+language server-side. */
        async translate(objectId, lang, segments, opts = {}) {
            if (!objectId || !lang) throw new OpenVibeError({ code: 'speech.object_required', message: 'translate(objectId, lang, segments): object id and language are required' });
            const { data } = await request('/v1/audio/translate', {
                object_id: String(objectId),
                lang: String(lang).toLowerCase().slice(0, 20),
                ...(opts.source_lang ? { source_lang: String(opts.source_lang).toLowerCase().slice(0, 20) } : {}),
                segments: segmentsOf(segments),
                ...(opts.consent ? { consent: true } : {}),
            }, opts);
            return data;
        },

        /**
         * stream(opts) -> handle { ready, cues, sendPcm(buf), sendWav(buf), flush(), close(), socket }
         * Opens the live-caption socket on OpenVibe.AI (/v1/audio/stream). opts: { token (required,
         * ai.run.create), url (full ws(s) URL; default: defaults.baseUrl with ws scheme +
         * /v1/audio/stream), language (pinned), engine ('auto'|'whisper'|'deepgram'), format
         * ('pcm16' default | 'wav'), sampleRate (16000), segmentMs (10000), onCue(cue), onReady(frame),
         * onError(frame|Error), webSocketImpl }. Cues collect into handle.cues as they arrive;
         * flush() resolves on the server's flushed frame; close() sends bye.
         */
        stream(opts = {}) {
            const Impl = opts.webSocketImpl || globalThis.WebSocket;
            if (typeof Impl !== 'function') {
                throw new OpenVibeError({ code: 'speech.stream_unsupported', message: 'stream(): no WebSocket implementation available (Node >= 22 global WebSocket, or pass { webSocketImpl })' });
            }
            if (!opts.token) throw new OpenVibeError({ code: 'speech.token_required', message: 'stream({ token }): a token with ai.run.create is required' });
            const base = opts.url || (defaults.baseUrl ? `${String(defaults.baseUrl).replace(/^http/, 'ws').replace(/\/+$/, '')}/v1/audio/stream` : null);
            if (!base) throw new OpenVibeError({ code: 'speech.stream_url', message: 'stream(): pass { url } or construct the client with { baseUrl }' });
            const url = `${base}${base.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(opts.token)}`;
            const format = opts.format === 'wav' ? 'wav' : 'pcm16';
            const socket = new Impl(url);
            const cues = [];
            const errors = [];
            let readyResolve; let readyReject;
            const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
            ready.catch(() => { /* awaited by callers who care; never an unhandled rejection */ });
            let flushedResolve = null;
            const onFrame = (frame) => {
                if (!frame || typeof frame !== 'object') return;
                if (frame.type === 'ready') { readyResolve(frame); if (opts.onReady) opts.onReady(frame); }
                else if (frame.type === 'cue') { cues.push(frame); if (opts.onCue) opts.onCue(frame); }
                else if (frame.type === 'flushed') { if (flushedResolve) { const r = flushedResolve; flushedResolve = null; r(frame); } }
                else if (frame.type === 'error') {
                    const err = new OpenVibeError({ code: frame.code || 'speech.stream_error', message: frame.message || 'audio stream error' });
                    errors.push(err);
                    readyReject(err);
                    if (opts.onError) opts.onError(frame);
                }
            };
            const onMessage = (ev) => {
                const data = ev && ev.data !== undefined ? ev.data : ev;
                try { onFrame(JSON.parse(typeof data === 'string' ? data : String(data))); } catch { /* binary/other frames are server cues only as JSON */ }
            };
            const onErrorEvent = (ev) => {
                const err = ev instanceof Error ? ev : new OpenVibeError({ code: 'speech.stream_error', message: 'audio stream socket error' });
                errors.push(err);
                readyReject(err);
                if (opts.onError) opts.onError(err);
            };
            if (typeof socket.addEventListener === 'function') {
                socket.addEventListener('open', () => socket.send(JSON.stringify({
                    type: 'hello',
                    ...(opts.language ? { language: String(opts.language).toLowerCase().slice(0, 16) } : {}),
                    ...(opts.engine ? { engine: opts.engine } : {}),
                    format,
                    ...(format === 'pcm16' ? { sampleRate: opts.sampleRate || 16000 } : {}),
                    ...(opts.segmentMs ? { segmentMs: opts.segmentMs } : {}),
                })));
                socket.addEventListener('message', onMessage);
                socket.addEventListener('error', onErrorEvent);
            } else {
                socket.onopen = () => socket.send(JSON.stringify({
                    type: 'hello',
                    ...(opts.language ? { language: String(opts.language).toLowerCase().slice(0, 16) } : {}),
                    ...(opts.engine ? { engine: opts.engine } : {}),
                    format,
                    ...(format === 'pcm16' ? { sampleRate: opts.sampleRate || 16000 } : {}),
                    ...(opts.segmentMs ? { segmentMs: opts.segmentMs } : {}),
                }));
                socket.onmessage = onMessage;
                socket.onerror = onErrorEvent;
            }
            const sendAudio = (buf) => {
                if (!buf || !buf.length) return;
                socket.send(buf);
            };
            return {
                ready, cues, errors, socket,
                sendPcm: sendAudio,
                sendWav: sendAudio,
                flush: () => new Promise((resolve) => { flushedResolve = resolve; socket.send(JSON.stringify({ type: 'flush' })); }),
                close: () => new Promise((resolve) => {
                    let done = false;
                    const finish = () => { if (!done) { done = true; resolve(); } };
                    try {
                        if (typeof socket.addEventListener === 'function') socket.addEventListener('close', finish);
                        else socket.onclose = finish;
                        socket.send(JSON.stringify({ type: 'bye' }));
                        setTimeout(() => { try { socket.close(); } catch { /* */ } finish(); }, 500).unref?.();
                    } catch { finish(); }
                }),
            };
        },

        /** The MCP tool list fronting these routes, for a server that mounts them. */
        mcpTools: MCP_TOOLS,

        /** Call one of this client's operations by its MCP name, with the MCP arguments shape. */
        async mcpCall(name, args = {}) {
            switch (name) {
                case 'speech_transcribe': return speech.transcribe(args.audio_base64 || args.audio, { mime: args.mime, language: args.language, wait: args.wait, timeoutMs: args.timeoutMs });
                case 'speech_transcribe_object': return speech.transcribeObject(args.object_id, { lang: args.lang, words: args.words, start_sec: args.start_sec, seconds: args.seconds, low_power: args.low_power, timeoutMs: args.timeoutMs, deadlineMs: args.deadlineMs });
                case 'speech_tts': {
                    const made = await speech.tts(args.text, { voice: args.voice, language: args.language, speed: args.speed, meta: true });
                    return { audio_base64: made.buffer.toString('base64'), content_type: made.contentType, voice: made.voice };
                }
                case 'speech_captions': return speech.captions(args.object_id, { lang: args.lang, kind: args.kind });
                case 'speech_describe': return speech.describe(args.object_id, { events: args.events, scene_notes: args.scene_notes, speech_spans: args.speech_spans, duration: args.duration }, { consent: args.consent, lang: args.lang });
                case 'speech_translate': return speech.translate(args.object_id, args.lang, args.segments || [], { consent: args.consent });
                default: throw new OpenVibeError({ code: 'speech.tool_unknown', message: `unknown speech tool: ${name}` });
            }
        },
    };
    return speech;
}

module.exports = { createSpeechClient, MCP_TOOLS, MIME_BY_EXT };
