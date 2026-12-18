'use strict';

/**
 * One registry of the ways a streaming server takes and serves media. Descriptors match
 * streaming.capabilities@1 and a conservative direct-play subset of streaming.offer@1.
 * Call offers() only after the server establishes the stream's current audience and the
 * caller's access. An authorization label is not a credential, proof, or permission to
 * serve any endpoint. Adapters must supply only approved, independently access-checked
 * endpoints, without stream keys or other secrets in the path. The registry does no I/O.
 * DVR and signed exchanges are not emitted: this API has no verified timeline or exchange.
 */
const NAME = /^[a-z][a-z0-9-]{1,23}$/;
const SERVICE = /^[a-z][a-z0-9-]{1,40}$/;
const STREAM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const CODEC = /^[a-z0-9][a-z0-9.+-]{0,31}$/;
const CONTAINER = /^[a-z0-9][a-z0-9.+-]{0,23}$/;
const MIME = /^(?:video|audio)\/[A-Za-z0-9.+-]+; *codecs="[A-Za-z0-9.,_ -]+"$/;
// Mirrors Contracts v0.475.0's allowed absolute endpoint characters. The URL parser
// alone normalizes away empty delimiters and certain malformed or ambiguous spellings.
const ENDPOINT = /^(https|wss|rtmp|rtmps|srt|rtsp|rtsps):\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?(?:\/(?:[A-Za-z0-9._~!$&'()*+,;=:@/-]|%[A-Fa-f0-9]{2})*)?$/;
const INGEST_SCHEMES = new Map([
    ['webrtc', ['https', 'wss']], ['whip', ['https']], ['rtmp', ['rtmp', 'rtmps']],
    ['srt', ['srt']], ['rtsp', ['rtsp', 'rtsps']], ['hls-pull', ['https']], ['jsmpeg', ['https', 'wss']],
]);
const OFFER_SCHEMES = new Map([['whep', ['https']], ['hls', ['https']], ['mp4', ['https']], ['jsmpeg', ['wss']]]);
const OFFER_CONTAINERS = new Map([
    ['webrtc', ['rtp']], ['whep', ['rtp']], ['hls', ['mpegts', 'fmp4', 'packed-audio', 'webvtt']],
    ['mp4', ['mp4', 'fmp4']], ['jsmpeg', ['mpegts']], ['mse', ['flv', 'mpegts', 'fmp4', 'webm']],
]);
const MSE_SUBTYPES = new Map([['flv', ['mp4']], ['mpegts', ['mp2t', 'mp4']], ['fmp4', ['mp4']], ['webm', ['webm']]]);
const LATENCY = ['realtime', 'low', 'standard'];
const PATHS = ['passthrough', 'remux', 'transcode'];
const AUDIENCE_AUTH = new Map([
    ['public', ['anonymous']], ['unlisted', ['exact_link', 'session', 'service_grant']],
    ['private', ['session', 'service_grant']],
]);
const MAX_ADAPTERS = 32;
const MAX_OFFERS = 16;

const value = (v) => (typeof v === 'function' ? v() : v);
function codecList(v, max = 16) {
    const input = value(v);
    if (input === undefined) return [];
    if (!Array.isArray(input)) throw new TypeError('streaming: codecs must be an array');
    return [...new Set(input.filter((c) => typeof c === 'string').map((c) => c.toLowerCase()).filter((c) => CODEC.test(c)))].slice(0, max);
}
function enabled(v) {
    if (v === undefined) return true;
    const on = value(v);
    if (typeof on !== 'boolean') throw new TypeError('streaming: enabled must be a boolean');
    return on;
}
function endpoint(input, schemes) {
    if (typeof input !== 'string' || input.length < 10 || input.length > 2048 || input.trim() !== input) return null;
    const m = ENDPOINT.exec(input);
    if (!m || (schemes && !schemes.includes(m[1]))) return null;
    const [, scheme, rawHost, rawPort] = m;
    if (rawPort !== undefined && (+rawPort < 1 || +rawPort > 65535)) return null;
    try {
        const url = new URL(input);
        const host = new URL('https://' + rawHost).hostname;
        const validHost = host.startsWith('[') || (host.length <= 253 && host.split('.').every(
            (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)));
        if (!validHost || url.protocol !== scheme + ':' || url.username || url.password || url.search || url.hash) return null;
        return input;
    } catch {
        return null;
    }
}

function classification(ctx) {
    if (!ctx || typeof ctx !== 'object' || !Object.hasOwn(ctx, 'audience') || !AUDIENCE_AUTH.has(ctx.audience)) {
        throw new TypeError('streaming.offers: the authorized caller must supply the current audience');
    }
    const { audience, live } = ctx;
    const authorization = Object.hasOwn(ctx, 'authorization') ? ctx.authorization : undefined;
    const mode = audience === 'public' && authorization === undefined ? 'anonymous' : authorization;
    if (!AUDIENCE_AUTH.get(audience).includes(mode)) {
        throw new TypeError('streaming.offers: explicit authorization must fit the current audience');
    }
    if (live !== undefined && typeof live !== 'boolean') throw new TypeError('streaming.offers: live must be a boolean');
    return { audience, authorization: mode, live: live !== false };
}

function makeOffer(a, o, access, allowTranscode) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    // This subset cannot assert seekability. Do not put a DVR/seek descriptor on the wire
    // until the authorized caller can supply a verified canonical object, clock and ranges.
    if (a.tech === 'dvr' || (o.dvr !== undefined && o.dvr !== false) || o.seek_ranges !== undefined) return null;
    if (o.delivery !== undefined && o.delivery !== 'direct') return null;
    if ((o.audience !== undefined && o.audience !== access.audience)
        || (o.authorization !== undefined && o.authorization !== access.authorization)) return null;
    const { path } = o;
    if (!PATHS.includes(path) || (path === 'transcode' && !allowTranscode)) return null;
    const url = endpoint(o.url, OFFER_SCHEMES.get(a.tech) || ['https', 'wss']);
    if (!url) return null;
    const latency = o.latency_class === undefined ? a.latencyClass : o.latency_class;
    if (!LATENCY.includes(latency)) return null;
    const { container, mime } = o;
    if (container !== undefined && (typeof container !== 'string' || !CONTAINER.test(container)
        || (OFFER_CONTAINERS.has(a.tech) && !OFFER_CONTAINERS.get(a.tech).includes(container)))) return null;
    if (mime !== undefined && (typeof mime !== 'string' || mime.length > 120 || !MIME.test(mime))) return null;
    if (a.tech === 'mse' && (!container || !mime || !MSE_SUBTYPES.get(container).includes(mime.split('/')[1].split(';')[0]))) return null;
    const codecs = codecList(o.codecs, 8);
    if (a.tech === 'jsmpeg' && (!codecs.length || codecs.some((c) => c !== 'mpeg1' && c !== 'mp2'))) return null;
    return {
        tech: a.tech, url, latency_class: latency, path,
        ...(container === undefined ? {} : { container }), ...(mime === undefined ? {} : { mime }),
        ...(codecs.length ? { codecs } : {}), ...(o.dvr === false ? { dvr: false } : {}),
        audience: access.audience, authorization: access.authorization, delivery: 'direct',
    };
}

function createStreamingRegistry({ service, transcode } = {}) {
    if (typeof service !== 'string' || !SERVICE.test(service)) throw new TypeError('createStreamingRegistry: service must be a lower-case name');
    const ingests = new Map(), egresses = new Map();
    // One registry policy, captured once. Per-request context and adapters cannot opt a
    // path into transcoding when the service has not configured that work.
    let policy = { allowed: false, targets: [] };
    try {
        if (transcode?.allowed === true) policy = { allowed: true, targets: codecList(transcode.targets) };
    } catch { /* An invalid policy does not enable or advertise transcoding. */ }

    function ingest(adapter) {
        const { kind, codecs, url, enabled: on } = adapter || {};
        if (typeof kind !== 'string' || !NAME.test(kind)) throw new TypeError('streaming.ingest: invalid kind');
        if (ingests.has(kind)) throw new Error(`streaming.ingest: ${kind} is already registered`);
        ingests.set(kind, { kind, codecs, url, enabled: on });
        return api;
    }

    function egress(adapter) {
        const { tech, codecs, latencyClass, enabled: on, offer } = adapter || {};
        if (typeof tech !== 'string' || !NAME.test(tech)) throw new TypeError('streaming.egress: invalid tech');
        if (!LATENCY.includes(latencyClass)) throw new TypeError(`streaming.egress: ${tech} needs latencyClass realtime, low or standard`);
        if (typeof offer !== 'function') throw new TypeError(`streaming.egress: ${tech} needs offer(stream, ctx)`);
        if (egresses.has(tech)) throw new Error(`streaming.egress: ${tech} is already registered`);
        egresses.set(tech, { tech, codecs, latencyClass, enabled: on, offer });
        return api;
    }

    function capabilities() {
        const ingest = [], egress = [];
        for (const a of ingests.values()) {
            if (ingest.length >= MAX_ADAPTERS) break;
            try {
                const on = enabled(a.enabled), codecs = codecList(a.codecs);
                const url = endpoint(value(a.url), INGEST_SCHEMES.get(a.kind));
                ingest.push({ kind: a.kind, codecs, ...(url ? { url } : {}), enabled: on });
            } catch { /* Unavailable adapter does not invalidate the rest of the descriptor. */ }
        }
        for (const a of egresses.values()) {
            if (egress.length >= MAX_ADAPTERS) break;
            // DVR is not implemented by this registry; a future verified timeline can add it.
            if (a.tech === 'dvr') continue;
            try { egress.push({ tech: a.tech, codecs: codecList(a.codecs), latency_class: a.latencyClass, enabled: enabled(a.enabled) }); }
            catch { /* Unavailable adapter does not invalidate the rest of the descriptor. */ }
        }
        return { service, ingest, egress, transcode: { allowed: policy.allowed, targets: [...policy.targets] } };
    }

    function offers(stream, ctx) {
        const access = classification(ctx);
        const id = stream?.id;
        if ((typeof id !== 'string' || !STREAM_ID.test(id))
            && !(Number.isSafeInteger(id) && id > 0)) throw new TypeError('streaming.offers: invalid stream id');
        // Hand callbacks the validated immutable access fields, plus caller-supplied context.
        const safeCtx = Object.freeze({ ...ctx, ...access });
        const list = [];
        for (const a of egresses.values()) {
            if (list.length >= MAX_OFFERS) break;
            if (a.tech === 'dvr') continue;
            try {
                if (!enabled(a.enabled)) continue;
                const item = makeOffer(a, a.offer(stream, safeCtx), access, policy.allowed);
                if (item) list.push(item);
            } catch { /* Unavailable adapter never blocks another valid offer. */ }
        }
        return { stream_id: String(id), live: access.live, audience: access.audience, offers: list };
    }

    const api = { ingest, egress, capabilities, offers, kinds: () => [...ingests.keys()], techs: () => [...egresses.keys()] };
    return api;
}

module.exports = { createStreamingRegistry };
