/**
 * Client for OpenVibe.AI speech routes (M26, speech map steps 3-7):
 *
 *   speech.transcribe(audio, opts)  ai.transcribe run (live.stt via the router) -> {text, language, segments}
 *   speech.tts(text, opts)           POST /v1/audio/speech          -> Buffer (audio bytes), or {buffer, contentType, voice} with meta
 *   speech.captions(objectId, opts)  POST /v1/audio/captions        -> {track | segments, ...} (descriptions track by default)
 *   speech.describe(objectId, segs)  POST /v1/audio/descriptions    -> {denied, cues, explicit_removed, needs_consent (present when denied)}
 *   speech.translate(objectId, lang) POST /v1/audio/translate       -> {denied, lang, segments, cached, needs_consent}
 *
 * Transcription goes through the standard run (`ai.transcribe`, cache none, the audio is
 * not kept), so it carries the usual capabilities, metering and cost controls. The other
 * four are first-party audio routes on OpenVibe.AI: descriptions and translate are
 * consent-gated on the object owner, and every one needs the matching ai.* capability.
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

function audioDataUrl(audio, mime) {
    if (typeof audio === 'string') {
        if (/^data:[^;,]+;base64,/.test(audio)) return audio;
        return `data:${mime || 'application/octet-stream'};base64,${Buffer.from(audio, 'binary').toString('base64')}`;
    }
    if (Buffer.isBuffer(audio) || audio instanceof Uint8Array) {
        return `data:${mime || 'application/octet-stream'};base64,${Buffer.from(audio).toString('base64')}`;
    }
    throw new OpenVibeError({ code: 'speech.audio_invalid', message: 'audio must be a Buffer, Uint8Array, base64 string, or data: URL' });
}

const segmentsOf = (value) => {
    const list = Array.isArray(value) ? value : (value && (value.segments || value.cues)) || [];
    return list.filter((s) => s && typeof s.text === 'string').map((s) => ({
        ...(typeof s.start === 'number' ? { start: s.start } : {}),
        ...(typeof s.end === 'number' ? { end: s.end } : {}),
        text: String(s.text).slice(0, 10000),
    }));
};

const MCP_TOOLS = [
    { name: 'speech_transcribe', description: 'Transcribe audio to text with timestamps and the detected (or pinned) language.', inputSchema: { type: 'object', properties: { audio_base64: { type: 'string' }, mime: { type: 'string' }, language: { type: 'string' } }, required: ['audio_base64'] } },
    { name: 'speech_tts', description: 'Synthesize speech from text. Returns audio bytes (base64) and the voice used.', inputSchema: { type: 'object', properties: { text: { type: 'string' }, voice: { type: 'string' }, language: { type: 'string' }, speed: { type: 'number' } }, required: ['text'] } },
    { name: 'speech_captions', description: 'Read the captions or descriptions track for a Media object id.', inputSchema: { type: 'object', properties: { object_id: { type: 'string' }, lang: { type: 'string' }, kind: { type: 'string', enum: ['captions', 'descriptions'] } }, required: ['object_id'] } },
    { name: 'speech_describe', description: 'Build an audio-description track for a Media object from its segments and scene events. Needs the owner\u2019s consent.', inputSchema: { type: 'object', properties: { object_id: { type: 'string' }, segments: { type: 'array' }, events: { type: 'array' }, consent: { type: 'boolean' } }, required: ['object_id'] } },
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
        });
    }

    const speech = {
        /** Transcribe audio (Buffer | Uint8Array | base64 | data: URL). Resolves the ai.transcribe output {text, language, segments}. */
        async transcribe(audio, opts = {}) {
            const input = {
                audio: { data_url: audioDataUrl(audio, opts.mime), ...(opts.mime ? { mime: opts.mime } : {}) },
                ...(opts.language ? { language: String(opts.language).toLowerCase().slice(0, 8) } : {}),
                ...(opts.prompt ? { prompt: String(opts.prompt).slice(0, 1000) } : {}),
                ...(typeof opts.temperature === 'number' ? { temperature: opts.temperature } : {}),
            };
            const res = await aiClient().runs.create('ai.transcribe', input, {
                ...(typeof opts.wait === 'number' ? { wait: opts.wait } : {}),
                signal: opts.signal,
            });
            if (opts.wait === false) return res;
            return (res && res.run && res.run.output !== undefined) ? res.run.output : (res && res.output !== undefined ? res.output : res);
        },

        /** Synthesize speech. Resolves a Buffer of audio, or {buffer, contentType, voice} with {meta:true}. */
        async tts(text, opts = {}) {
            if (typeof text !== 'string' || !text.trim()) throw new OpenVibeError({ code: 'speech.text_required', message: 'tts(text): non-empty text is required' });
            const { res, data } = await client.request({
                service: 'ai', path: '/v1/audio/speech', method: 'POST',
                json: {
                    text: text.slice(0, 5000),
                    ...(opts.voice ? { voice: opts.voice } : {}),
                    ...(opts.language ? { language: String(opts.language).toLowerCase().slice(0, 8) } : {}),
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
                contentType: (res.headers.get('content-type') || '').split(';')[0].trim() || null,
                voice: res.headers.get('x-ov-voice') || null,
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

        /** Build descriptions for an object from caller segments + scene events. Consent-gated server-side. */
        async describe(objectId, segments, opts = {}) {
            if (!objectId) throw new OpenVibeError({ code: 'speech.object_required', message: 'describe(objectId, segments): an object id is required' });
            const { data } = await request('/v1/audio/descriptions', {
                object_id: String(objectId),
                segments: segmentsOf(segments),
                ...(Array.isArray(opts.events) ? { events: opts.events } : {}),
                ...(opts.consent ? { consent: true } : {}),
                ...(opts.lang ? { lang: opts.lang } : {}),
            }, opts);
            return data;
        },

        /** Translate an object's segments (caller-supplied, as read); cached per object+language server-side. */
        async translate(objectId, lang, segments, opts = {}) {
            if (!objectId || !lang) throw new OpenVibeError({ code: 'speech.object_required', message: 'translate(objectId, lang, segments): object id and language are required' });
            const { data } = await request('/v1/audio/translate', {
                object_id: String(objectId),
                lang: String(lang).toLowerCase().slice(0, 16),
                segments: segmentsOf(segments),
                ...(opts.consent ? { consent: true } : {}),
            }, opts);
            return data;
        },

        /** The MCP tool list fronting these routes, for a server that mounts them. */
        mcpTools: MCP_TOOLS,

        /** Call one of this client's operations by its MCP name, with the MCP arguments shape. */
        async mcpCall(name, args = {}) {
            switch (name) {
                case 'speech_transcribe': return speech.transcribe(args.audio_base64 || args.audio, { mime: args.mime, language: args.language });
                case 'speech_tts': {
                    const made = await speech.tts(args.text, { voice: args.voice, language: args.language, speed: args.speed, meta: true });
                    return { audio_base64: made.buffer.toString('base64'), content_type: made.contentType, voice: made.voice };
                }
                case 'speech_captions': return speech.captions(args.object_id, { lang: args.lang, kind: args.kind });
                case 'speech_describe': return speech.describe(args.object_id, args.segments || [], { events: args.events, consent: args.consent, lang: args.lang });
                case 'speech_translate': return speech.translate(args.object_id, args.lang, args.segments || [], { consent: args.consent });
                default: throw new OpenVibeError({ code: 'speech.tool_unknown', message: `unknown speech tool: ${name}` });
            }
        },
    };
    return speech;
}

module.exports = { createSpeechClient, MCP_TOOLS, MIME_BY_EXT };
