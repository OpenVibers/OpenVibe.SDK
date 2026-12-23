'use strict';

/**
 * One registry of the ways a streaming server takes and serves media. Descriptors match
 * streaming.capabilities@1 and a conservative direct-play subset of streaming.offer@1.
 * Call offers() only after the server establishes the stream's current audience and the
 * caller's access. An authorization label is not a credential, proof, or permission to
 * serve any endpoint. Adapters must supply only approved, independently access-checked
 * endpoints, without stream keys or other secrets in the path. The registry does no I/O.
 * DVR and signed exchanges are not emitted: this API has no verified timeline or exchange.
 *
 * capabilities(origin) is the client half of the same contract
 * (streaming.capabilities@1): it fetches a server's PUBLIC discovery document
 * (GET /api/v1/streaming/capabilities, no credential — discovery is not access)
 * and strictly validates it before handing it back, so a page or agent never
 * guesses a server's ingest/egress surface from an unvalidated body.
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


const CAPABILITIES_PATH = '/api/v1/streaming/capabilities';
const CAPABILITY_KEYS = new Set(['service', 'ingest', 'egress', 'transcode']);
const INGEST_KEYS = new Set(['kind', 'codecs', 'url', 'enabled']);
const EGRESS_KEYS = new Set(['tech', 'codecs', 'latency_class', 'enabled']);
const TRANSCODE_KEYS = new Set(['allowed', 'targets']);

function capError(message) {
    return new TypeError(`streaming.capabilities: ${message}`);
}

function capabilityCodecs(value, where) {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 16) throw capError(`${where} codecs must be an array of at most 16`);
    for (const c of value) {
        if (typeof c !== 'string' || !CODEC.test(c)) throw capError(`${where} has an invalid codec`);
    }
    return [...new Set(value)];
}

function capabilityEntry(entry, where) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw capError(`${where} must be an object`);
    return entry;
}

/**
 * Strictly validate a streaming.capabilities@1 document (the wire shape a
 * server's registry emits and Live's public endpoint serves). Throws TypeError
 * on any contract violation; returns a normalized copy (codec lists deduped,
 * absent optionals omitted) so callers never mutate or trust the raw body.
 */
function validateCapabilities(doc) {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw capError('document must be an object');
    for (const key of Object.keys(doc)) {
        if (!CAPABILITY_KEYS.has(key)) throw capError(`unknown property ${key}`);
    }
    if (typeof doc.service !== 'string' || !SERVICE.test(doc.service)) throw capError('service must be a lower-case service name');
    if (!Array.isArray(doc.ingest) || doc.ingest.length > MAX_ADAPTERS) throw capError('ingest must be an array of at most 32');
    if (!Array.isArray(doc.egress) || doc.egress.length > MAX_ADAPTERS) throw capError('egress must be an array of at most 32');

    const ingest = doc.ingest.map((entry, i) => {
        const where = `ingest[${i}]`;
        capabilityEntry(entry, where);
        for (const key of Object.keys(entry)) {
            if (!INGEST_KEYS.has(key)) throw capError(`${where} has unknown property ${key}`);
        }
        if (typeof entry.kind !== 'string' || !NAME.test(entry.kind)) throw capError(`${where} kind is invalid`);
        const codecs = capabilityCodecs(entry.codecs, where);
        let url;
        if (entry.url !== undefined) {
            url = endpoint(entry.url, INGEST_SCHEMES.get(entry.kind));
            if (!url) throw capError(`${where} url is not a valid ${entry.kind} endpoint`);
        }
        if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') throw capError(`${where} enabled must be a boolean`);
        return {
            kind: entry.kind,
            ...(codecs ? { codecs } : {}),
            ...(url ? { url } : {}),
            ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
        };
    });

    const egress = doc.egress.map((entry, i) => {
        const where = `egress[${i}]`;
        capabilityEntry(entry, where);
        for (const key of Object.keys(entry)) {
            if (!EGRESS_KEYS.has(key)) throw capError(`${where} has unknown property ${key}`);
        }
        if (typeof entry.tech !== 'string' || !NAME.test(entry.tech)) throw capError(`${where} tech is invalid`);
        if (entry.latency_class !== undefined && !LATENCY.includes(entry.latency_class)) {
            throw capError(`${where} latency_class must be realtime, low or standard`);
        }
        const codecs = capabilityCodecs(entry.codecs, where);
        if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') throw capError(`${where} enabled must be a boolean`);
        return {
            tech: entry.tech,
            ...(codecs ? { codecs } : {}),
            ...(entry.latency_class !== undefined ? { latency_class: entry.latency_class } : {}),
            ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
        };
    });

    let transcode;
    if (doc.transcode !== undefined) {
        const t = capabilityEntry(doc.transcode, 'transcode');
        for (const key of Object.keys(t)) {
            if (!TRANSCODE_KEYS.has(key)) throw capError(`transcode has unknown property ${key}`);
        }
        if (t.allowed !== undefined && typeof t.allowed !== 'boolean') throw capError('transcode.allowed must be a boolean');
        const targets = capabilityCodecs(t.targets, 'transcode');
        transcode = {
            ...(t.allowed !== undefined ? { allowed: t.allowed } : {}),
            ...(targets ? { targets } : {}),
        };
    }

    return { service: doc.service, ingest, egress, ...(transcode ? { transcode } : {}) };
}

const MAX_CAPABILITIES_BYTES = 256 * 1024;

/**
 * Read a discovery body under a hard byte cap, streamed where the response
 * offers a reader, so a hostile or broken server cannot make the client
 * buffer an arbitrarily large document before the entry caps apply.
 */
async function readCappedJson(res, onReader) {
    const declared = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : NaN;
    if (Number.isFinite(declared) && declared > MAX_CAPABILITIES_BYTES) throw capError('response too large');
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        if (onReader) onReader(reader);
        const decoder = new TextDecoder();
        let total = 0;
        const parts = [];
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength) {
                total += value.byteLength;
                if (total > MAX_CAPABILITIES_BYTES) {
                    try { await reader.cancel(); } catch { /* already failing closed */ }
                    throw capError('response too large');
                }
                parts.push(decoder.decode(value, { stream: true }));
            }
        }
        parts.push(decoder.decode());
        try {
            return JSON.parse(parts.join(''));
        } catch {
            throw capError('response is not JSON');
        }
    }
    if (typeof res.text === 'function') {
        const text = await res.text();
        if (new TextEncoder().encode(text).length > MAX_CAPABILITIES_BYTES) throw capError('response too large');
        try {
            return JSON.parse(text);
        } catch {
            throw capError('response is not JSON');
        }
    }
    try {
        return await res.json();
    } catch {
        throw capError('response is not JSON');
    }
}

/**
 * Fetch and validate one streaming server's public capabilities document.
 * `origin` is the server origin only (https://host[:port]); the fixed
 * discovery path is appended here, never taken from the caller or the body.
 * No credential is sent: capabilities discovery is public and is not access.
 */
async function capabilities(origin, { fetchImpl, timeoutMs = 10000 } = {}) {
    if (typeof origin !== 'string' || !origin || origin.trim() !== origin) throw capError('origin must be a server origin string');
    let url;
    try {
        url = new URL(origin);
    } catch {
        throw capError('origin must be a server origin string');
    }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password
        || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
        throw capError('origin must be an http(s) origin with no path, query or credentials');
    }
    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== 'function') throw capError('no fetch implementation available');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    // The deadline is enforced here, not delegated to the transport: a fetch,
    // reader, text() or json() that ignores the abort signal must not keep the
    // call open past timeoutMs, and whatever it produces afterwards is dropped.
    let reader = null;
    let expired = false;
    const work = (async () => {
        const res = await doFetch(url.origin + CAPABILITIES_PATH, {
            method: 'GET',
            headers: { accept: 'application/json' },
            credentials: 'omit',
            redirect: 'manual',
            ...(controller ? { signal: controller.signal } : {}),
        });
        if (expired) throw capError('deadline exceeded');
        if (!res || typeof res.ok !== 'boolean') throw capError('fetch returned no response');
        if (!res.ok) throw new Error(`streaming.capabilities: HTTP ${res.status}`);
        return readCappedJson(res, (r) => {
            reader = r;
            if (expired) { try { Promise.resolve(r.cancel()).catch(() => {}); } catch { /* best effort */ } }
        });
    })();
    let doc;
    if (timeoutMs > 0) {
        let timer;
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => {
                expired = true;
                if (controller) controller.abort();
                if (reader) { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* best effort */ } }
                reject(capError(`deadline of ${timeoutMs}ms exceeded`));
            }, timeoutMs);
        });
        work.catch(() => {}); // a late failure after the deadline is not an unhandled rejection
        try {
            doc = await Promise.race([work, deadline]);
        } finally {
            clearTimeout(timer);
        }
    } else {
        doc = await work;
    }
    return validateCapabilities(doc);
}

module.exports = { createStreamingRegistry, capabilities, validateCapabilities, CAPABILITIES_PATH };
