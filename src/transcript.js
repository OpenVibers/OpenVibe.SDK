'use strict';

const { OpenVibeError } = require('./core/errors');

const READ = 'media.timeline.read';
const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const FORMATS = new Set(['vtt', 'srt']);
const MAX = Number.MAX_SAFE_INTEGER;

const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isObjectId = (value) => typeof value === 'string' && MEDIA_ID.exec(value)?.[0] === value;
const isOffset = (value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX;
const isLanguage = (value) => value === null || (typeof value === 'string' && value.length >= 1 && value.length <= 35 && LANGUAGE.test(value));
function canonicalLanguage(value) {
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    if (!raw || raw.length > 35) return null;
    try {
        const [tag] = Intl.getCanonicalLocales(raw);
        return tag && LANGUAGE.test(tag) ? tag : null;
    } catch { return null; }
}

function objectId(value) {
    if (!isObjectId(value)) throw new TypeError('transcript requires a canonical Media object ID');
    return value;
}

function language(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (!raw || raw.length > 35) throw new TypeError('language must be a BCP 47 tag like "es" or "pt-BR"');
    let canonical;
    try { [canonical] = Intl.getCanonicalLocales(raw); } catch { throw new TypeError('language must be a BCP 47 tag like "es" or "pt-BR"'); }
    if (!canonical || !LANGUAGE.test(canonical)) throw new TypeError('language must be a BCP 47 tag like "es" or "pt-BR"');
    return canonical;
}

function format(value) {
    if (!FORMATS.has(value)) throw new TypeError('format must be "vtt" or "srt"');
    return value;
}

function invalid(response, what) {
    throw new OpenVibeError({
        code: 'sdk.bad_response',
        message: `Media returned an invalid ${what}`,
        status: response && response.status,
        requestId: response && response.requestId,
        traceId: response && response.traceId,
    });
}

function typeOf(response) {
    return String((response.headers && response.headers.get && response.headers.get('content-type')) || '').split(';')[0].trim().toLowerCase();
}

function readJson(response, what) {
    if (response.status !== 200 || typeOf(response) !== 'application/json' || !record(response.data)) invalid(response, what);
    return response.data;
}

function readText(response, what, mediaType) {
    if (response.status !== 200 || typeOf(response) !== mediaType || typeof response.data !== 'string') invalid(response, what);
    return response.data;
}

function exact(value, required, optional = []) {
    if (!record(value)) return false;
    const allowed = new Set([...required, ...optional]);
    return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.has(key));
}

function validSegment(segment, translated) {
    return exact(segment, ['start_ms', 'end_ms', 'text', 'speaker'], translated ? ['source_text'] : [])
        && isOffset(segment.start_ms) && isOffset(segment.end_ms) && segment.end_ms >= segment.start_ms
        && typeof segment.text === 'string' && segment.text.length > 0
        && (segment.speaker === null || (typeof segment.speaker === 'string' && segment.speaker.length <= 80))
        && (!translated || !Object.hasOwn(segment, 'source_text') || (typeof segment.source_text === 'string' && segment.source_text.length > 0));
}

function validSoundEvent(event) {
    return exact(event, ['start_ms', 'end_ms', 'label'], ['confidence', 'text'])
        && isOffset(event.start_ms) && isOffset(event.end_ms) && event.end_ms >= event.start_ms
        && typeof event.label === 'string' && event.label.length > 0
        && (!Object.hasOwn(event, 'confidence') || (typeof event.confidence === 'number' && Number.isFinite(event.confidence) && event.confidence >= 0 && event.confidence <= 1))
        && (!Object.hasOwn(event, 'text') || (typeof event.text === 'string' && event.text.length > 0));
}

function validHead(doc, object, keys) {
    return exact(doc, keys)
        && doc.object_id === object
        && typeof doc.app_id === 'string' && doc.app_id.length >= 1 && doc.app_id.length <= 64
        && typeof doc.kind === 'string' && doc.kind.length >= 1 && doc.kind.length <= 64
        && isOffset(doc.duration_ms)
        && isLanguage(doc.language);
}

function readDocument(response, object) {
    const doc = readJson(response, 'transcript document');
    if (!validHead(doc, object, ['object_id', 'app_id', 'kind', 'duration_ms', 'language', 'segments', 'text', 'sound_events'])
        || typeof doc.text !== 'string'
        || !Array.isArray(doc.segments) || !doc.segments.every((segment) => validSegment(segment, false))
        || !Array.isArray(doc.sound_events) || !doc.sound_events.every(validSoundEvent)) invalid(response, 'transcript document');
    return doc;
}

function readTranslation(response, object, expectedLanguage) {
    const doc = readJson(response, 'translation document');
    if (!validHead(doc, object, ['object_id', 'app_id', 'kind', 'duration_ms', 'language', 'source_language', 'segments', 'text'])
        || canonicalLanguage(doc.language) !== expectedLanguage
        || !isLanguage(doc.source_language)
        || typeof doc.text !== 'string'
        || !Array.isArray(doc.segments) || !doc.segments.every((segment) => validSegment(segment, true))) invalid(response, 'translation document');
    return doc;
}

function readAudioEvents(response, object) {
    const doc = readJson(response, 'audio events');
    if (!validHead(doc, object, ['object_id', 'app_id', 'kind', 'duration_ms', 'language', 'sound_events'])
        || !Array.isArray(doc.sound_events) || !doc.sound_events.every(validSoundEvent)) invalid(response, 'audio events');
    return doc;
}

/** Transcript, caption, translation and sound-event reads for one canonical Media object. */
function createTranscriptClient(client, sourceId) {
    if (!client || typeof client.request !== 'function') throw new TypeError('createTranscriptClient requires an OpenVibe client');
    const source = objectId(sourceId);
    const base = `/v1/transcripts/${source}`;
    const call = (opts) => client.request({
        service: 'media', audience: 'openvibe.media', scope: READ, redirect: 'manual', ...opts,
    });
    return Object.freeze({
        objectId: source,
        /** Normalised speech segments and sound events (JSON). */
        async get({ signal } = {}) {
            const response = await call({ path: base, signal });
            return readDocument(response, source);
        },
        /** WebVTT or SubRip captions for the object (speech cues and sound descriptions). */
        async captions(chosen = 'vtt', { signal } = {}) {
            const fmt = format(chosen);
            const response = await call({
                path: `${base}.${fmt}`, responseType: 'text', signal,
                headers: { Accept: fmt === 'vtt' ? 'text/vtt' : 'application/x-subrip' },
            });
            return readText(response, fmt === 'vtt' ? 'WebVTT captions' : 'SubRip captions', fmt === 'vtt' ? 'text/vtt' : 'application/x-subrip');
        },
        /** A stored translated caption track (JSON) for the target language. */
        async translation(lang, { signal } = {}) {
            const tag = language(lang);
            const response = await call({ path: `${base}/translations/${encodeURIComponent(tag)}`, signal });
            return readTranslation(response, source, tag);
        },
        /** WebVTT or SubRip captions for a stored translated caption track. */
        async translatedCaptions(lang, chosen = 'vtt', { signal } = {}) {
            const tag = language(lang);
            const fmt = format(chosen);
            const response = await call({
                path: `${base}/translations/${encodeURIComponent(tag)}.${fmt}`, responseType: 'text', signal,
                headers: { Accept: fmt === 'vtt' ? 'text/vtt' : 'application/x-subrip' },
            });
            return readText(response, fmt === 'vtt' ? 'WebVTT captions' : 'SubRip captions', fmt === 'vtt' ? 'text/vtt' : 'application/x-subrip');
        },
        /** Sound descriptions alone (JSON), without speech segments or text. */
        async audioEvents({ signal } = {}) {
            const response = await call({ path: `/v1/audio-events/${source}`, signal });
            return readAudioEvents(response, source);
        },
    });
}

module.exports = { createTranscriptClient };
