'use strict';
/**
 * createClient(): the one HTTP client every SDK subpath uses. Browser-safe (global fetch, Web
 * Crypto, no Node modules).
 *
 *   - service origins come from explicit `baseUrls` or from the registry (`discover()`); callers
 *     name a service ('media', 'events', …) and a path, never a hard-coded host
 *   - every call has a deadline (`timeoutMs` per attempt, `deadlineMs` for the whole call)
 *   - retries only when repeating is safe: idempotent methods, or a request carrying an
 *     Idempotency-Key (one is generated for mutations when retries > 0 unless the caller opts out
 *     with `idempotencyKey: false`)
 *   - W3C traceparent + X-OpenVibe-Request-Id on every call
 *   - failures are OpenVibeError (RFC 9457 problem details mapped to code/status/detail/requestId/traceId)
 */
const { OpenVibeError } = require('./errors');
const { startSpan, contextFromHeaders } = require('./trace');
const { newIdempotencyKey, randomHex } = require('./ids');
const { satisfies } = require('./semver');
const { createFramesClient } = require('../frames');
const { createClipsClient } = require('../clips');
const { createTranscriptClient } = require('../transcript');
const { createTimelineClient } = require('../timeline');
const { createMomentsClient } = require('../moments');
const { createViewsClient } = require('../views');
const { createStreamingCapabilitiesClient } = require('../streaming-capabilities');

const DEFAULT_NETWORK = 'https://openvibe.network';
/** Contract releases this SDK version was built and tested against. */
const CONTRACTS_RANGE = '>=0.5.0 <1.0.0';
const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
const RETRY_STATUS = new Set([408, 425, 429, 502, 503, 504]);

// SDK subclients can constrain the final credentials or track whether a write reached transport.
const beforeSend = Symbol('beforeSend');
const coreClients = new WeakSet();
const isCoreClient = (client) => coreClients.has(client);

const trimSlash = (s) => String(s).replace(/\/+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Use the same caller cancellation error in preparation and during an active fetch. */
function clientAbortError(signal, meta, label) {
    const where = `${meta.method} ${(meta.url || '').split('?')[0]}`;
    const reason = signal && signal.reason !== undefined ? signal.reason : new Error('aborted');
    return new OpenVibeError({ ...meta, code: 'sdk.aborted', message: label ? `${where}: aborted during ${label}` : `${where}: aborted`, cause: reason });
}

function createClient(options = {}) {
    const shared = { discovery: null, discoveredAt: 0, inflight: null, warned: false };
    return build(normalize(options), shared, {});
}

function normalize(o) {
    const fetchImpl = o.fetch || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    if (!fetchImpl) throw new TypeError('openvibe-sdk: no fetch available; pass options.fetch');
    const sources = [o.token != null, typeof o.getToken === 'function', Boolean(o.tokenProvider)].filter(Boolean).length;
    if (sources > 1) throw new TypeError('openvibe-sdk: pass only one of token, getToken, tokenProvider');
    const network = trimSlash(o.network || DEFAULT_NETWORK);
    let getToken = null;
    if (typeof o.getToken === 'function') getToken = o.getToken;
    else if (o.tokenProvider) getToken = (ctx) => o.tokenProvider.getToken(ctx);
    let invalidateToken = null;
    if (o.tokenProvider && typeof o.tokenProvider.invalidate === 'function') invalidateToken = (ctx) => o.tokenProvider.invalidate(ctx);
    else if (typeof o.invalidateToken === 'function') invalidateToken = o.invalidateToken;
    return Object.freeze({
        network,
        discoveryUrl: o.discoveryUrl || `${network}/.well-known/openvibe`,
        baseUrls: Object.freeze(Object.fromEntries(Object.entries(o.baseUrls || {}).map(([k, v]) => [k, trimSlash(v)]))),
        audiences: Object.freeze({ ...o.audiences }),
        fetch: fetchImpl,
        timeoutMs: o.timeoutMs ?? 10000,
        deadlineMs: o.deadlineMs ?? 30000,
        retries: o.retries ?? 2,
        retryDelayMs: o.retryDelayMs ?? 250,
        maxRetryDelayMs: o.maxRetryDelayMs ?? 5000,
        token: o.token ?? null,
        getToken,
        invalidateToken,
        headers: Object.freeze({ ...o.headers }),
        credentials: o.credentials,
        discoveryTtlMs: o.discoveryTtlMs ?? 5 * 60 * 1000,
        autoDiscover: o.autoDiscover !== false,
        contractsRange: o.contractsRange || CONTRACTS_RANGE,
        strictContracts: Boolean(o.strictContracts),
        traceparent: o.traceparent || null,
        onWarning: typeof o.onWarning === 'function' ? o.onWarning : (msg) => { if (typeof console !== 'undefined') console.warn(`[openvibe-sdk] ${msg}`); },
    });
}

function build(cfg, shared, ctx) {
    const audienceOf = (service) => (Object.hasOwn(cfg.audiences, service) && cfg.audiences[service]) || `openvibe.${service}`;

    function cachedDiscovery() {
        return shared.discovery && Date.now() - shared.discoveredAt < cfg.discoveryTtlMs ? shared.discovery : null;
    }

    /**
     * Read the platform descriptor (GET <network>/.well-known/openvibe) and cache it: service
     * origins, token/JWKS endpoints, and the contracts release the network runs. Concurrent
     * callers share one request.
     */
    async function discover({ force = false } = {}) {
        const fresh = cachedDiscovery();
        if (fresh && !force) return fresh;
        if (!shared.inflight) {
            shared.inflight = (async () => {
                const { data } = await request({ url: cfg.discoveryUrl, auth: false, credentials: 'omit', stripHeaders: ['authorization', 'cookie'] });
                if (!data || typeof data !== 'object' || !Array.isArray(data.services)) {
                    throw new OpenVibeError({ code: 'sdk.bad_response', message: `${cfg.discoveryUrl} is not an OpenVibe platform descriptor` });
                }
                const version = (data.contracts && data.contracts.version) || null;
                const compatible = Boolean(version) && satisfies(version, cfg.contractsRange);
                const origins = {};
                for (const s of data.services) if (s && s.id && s.origin) origins[s.id] = trimSlash(s.origin);
                const out = Object.freeze({
                    issuer: data.issuer || null,
                    tokenEndpoint: data.token_endpoint || null,
                    jwksUri: data.jwks_uri || null,
                    registry: data.registry || null,
                    services: data.services,
                    origins: Object.freeze(origins),
                    contractsVersion: version,
                    contractsRange: cfg.contractsRange,
                    compatible,
                    fetchedAt: new Date().toISOString(),
                    raw: data,
                });
                if (!compatible) {
                    const msg = `network runs openvibe-contracts ${version || '(unknown)'}, this SDK supports ${cfg.contractsRange}`;
                    if (cfg.strictContracts) throw new OpenVibeError({ code: 'sdk.incompatible_contracts', message: msg });
                    if (!shared.warned) { shared.warned = true; cfg.onWarning(msg); }
                }
                shared.discovery = out;
                shared.discoveredAt = Date.now();
                return out;
            })().finally(() => { shared.inflight = null; });
        }
        return shared.inflight;
    }

    /** Origin for a service: explicit baseUrls win, then the registry. Only own entries count: 'constructor' is no origin. */
    async function origin(service) {
        if (Object.hasOwn(cfg.baseUrls, service) && cfg.baseUrls[service]) return cfg.baseUrls[service];
        if (service === 'network') return cfg.network;
        let d = cachedDiscovery();
        if (!d && cfg.autoDiscover) d = await discover();
        if (d && Object.hasOwn(d.origins, service) && d.origins[service]) return d.origins[service];
        throw new OpenVibeError({ code: 'sdk.unknown_service', message: `no base URL for service "${service}" (pass baseUrls.${service} or let discover() find it)` });
    }

    /** Is the service registered and running (alpha or later)? Uses the cached descriptor. */
    async function supports(service) {
        const d = await discover();
        const s = d.services.find((x) => x && x.id === service);
        return Boolean(s && ['alpha', 'beta', 'stable', 'degraded'].includes(s.status));
    }

    async function buildUrl({ url, service, baseUrl, path = '', query } = {}) {
        let u;
        if (url) u = String(url);
        else {
            const base = baseUrl ? trimSlash(baseUrl) : await origin(service || 'network');
            u = `${base}${path.startsWith('/') ? '' : '/'}${path}`;
        }
        if (query) {
            const qs = new URLSearchParams();
            for (const [k, v] of Object.entries(query)) {
                if (v === undefined || v === null || v === false) continue;
                qs.set(k, v === true ? '1' : Array.isArray(v) ? v.join(',') : String(v));
            }
            const s = qs.toString();
            if (s) u += (u.includes('?') ? '&' : '?') + s;
        }
        return u;
    }

    async function tokenFor(service, audience, scope) {
        if (cfg.token != null) return cfg.token;
        if (cfg.getToken) return (await cfg.getToken({ service, audience, ...(scope !== undefined ? { scope } : {}) })) || null;
        return null;
    }

    function currentTraceparent() {
        if (ctx.traceparent) return ctx.traceparent;
        return typeof cfg.traceparent === 'function' ? cfg.traceparent() : cfg.traceparent;
    }

    function backoff(attempt) {
        const base = Math.min(cfg.maxRetryDelayMs, cfg.retryDelayMs * 2 ** (attempt - 1));
        return Math.round(base / 2 + Math.random() * base / 2);
    }

    /** Pre-aborted signals throw BEFORE preparation starts (10:40): no discovery, no token call. */
    function throwIfAborted(signal, meta, label) {
        if (signal && signal.aborted) throw clientAbortError(signal, meta, label);
    }

    /**
     * Race a preparation promise against this call's deadline and the caller's signal
     * (10:29): discovery, the token provider and token invalidation spend the SAME budget
     * as the request itself. Without this a 140 ms token provider stretches a 30 ms wait
     * to 145 ms, and an abort at 10 ms still waits for the provider to answer. The raced
     * promise keeps running in the background; its late result is dropped and its
     * rejection is handled here, so nothing rejects unobserved.
     */
    function boundedPrep(promise, deadline, signal, meta, label) {
        const where = `${meta.method} ${(meta.url || '').split('?')[0]}`;
        // Observe the raced promise FIRST (10:40): whichever side wins, its rejection is
        // handled here -- a pre-aborted race must never leave the loser unobserved.
        const observed = Promise.resolve(promise).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (fn, v) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', onAbort);
                fn(v);
            };
            const onAbort = () => finish(reject, clientAbortError(signal, meta, label));
            const timer = setTimeout(() => finish(reject, new OpenVibeError({ ...meta, code: 'sdk.deadline_exceeded', message: `${where}: deadline exceeded during ${label}` })), Math.max(0, deadline - Date.now()));
            if (signal) {
                if (signal.aborted) { onAbort(); return; }
                signal.addEventListener('abort', onAbort, { once: true });
            }
            observed.then((r) => { if (r.ok) finish(resolve, r.v); else finish(reject, r.e); });
        });
    }

    function retryAfterMs(headers) {
        const v = headers && headers.get('retry-after');
        if (!v) return null;
        const s = Number(v);
        const ms = Number.isFinite(s) ? s * 1000 : Date.parse(v) - Date.now();
        return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, cfg.maxRetryDelayMs) : null;
    }

    /**
     * request({ service | baseUrl | url, path, method, query, json | form | urlencoded | body,
     *           headers, token, auth, audience, idempotencyKey, idempotent, retries, timeoutMs,
     *           deadlineMs, signal, traceparent, requestId, responseType, stripHeaders, scope })
     *   -> { status, headers, data, requestId, traceId, traceparent, attempts }
     *
     * responseType 'response' (streams, downloads): a 2xx resolves with `data` and `response` set
     * to the raw fetch Response, body unread. The timeout then covers the response headers only,
     * and `signal` still cancels the body afterwards. An error status is read and thrown as
     * usual, so the body you get is always a success.
     */
    async function request(opts = {}) {
        const method = String(opts.method || 'GET').toUpperCase();
        const retries = Math.max(0, opts.retries ?? cfg.retries);
        let idem = opts.idempotencyKey;
        if (idem === undefined && !IDEMPOTENT.has(method) && !opts.idempotent && retries > 0) idem = newIdempotencyKey();
        if (idem === false || idem === undefined) idem = null;
        const canRetry = IDEMPOTENT.has(method) || Boolean(idem) || opts.idempotent === true;
        const span = startSpan(opts.traceparent || currentTraceparent());
        const requestId = opts.requestId || ctx.requestId || `req_${randomHex(12)}`;
        const timeoutMs = opts.timeoutMs ?? cfg.timeoutMs;
        const deadline = Date.now() + (opts.deadlineMs ?? cfg.deadlineMs);
        const service = opts.service;
        const audience = opts.audience || (service ? audienceOf(service) : undefined);
        const scope = opts.scope;
        const meta0 = { method, requestId, traceId: span.traceId };
        // Preparation (discovery via buildUrl, then auth per attempt) runs inside the same
        // deadline and caller cancellation as the request proper (10:29).
        throwIfAborted(opts.signal, meta0, 'preparation');
        const url = await boundedPrep(buildUrl(opts), deadline, opts.signal, meta0, 'preparation');
        const meta = { ...meta0, url };

        let attempt = 0;
        let reauthed = false;
        const stripHeaders = new Set(Array.isArray(opts.stripHeaders) ? opts.stripHeaders.map((h) => String(h).toLowerCase()) : []);
        for (;;) {
            const headers = new Headers({ Accept: 'application/json' });
            for (const src of [cfg.headers, ctx.headers, opts.headers]) {
                for (const [k, v] of Object.entries(src || {})) {
                    if (v === undefined || v === null || stripHeaders.has(k.toLowerCase())) continue;
                    headers.set(k, String(v));
                }
            }
            headers.set('traceparent', span.traceparent);
            headers.set('X-OpenVibe-Request-Id', requestId);
            if (idem) headers.set('Idempotency-Key', idem);
            if (opts.auth !== false && !headers.has('authorization')) {
                if (opts.token === undefined) throwIfAborted(opts.signal, meta, 'authentication');
                const t = opts.token !== undefined ? opts.token : await boundedPrep(tokenFor(service, audience, scope), deadline, opts.signal, meta, 'authentication');
                if (t) headers.set('Authorization', `Bearer ${t}`);
            }
            const body = encodeBody(opts, headers);
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new OpenVibeError({ ...meta, code: 'sdk.deadline_exceeded', message: `${method} ${url.split('?')[0]}: deadline exceeded after ${attempt} attempt(s)` });

            if (opts[beforeSend]) opts[beforeSend](headers);

            let out;
            try {
                out = await attemptOnce(cfg.fetch, url, { method, headers, body, credentials: opts.credentials ?? cfg.credentials, redirect: opts.redirect, signal: opts.signal, responseType: opts.responseType }, Math.min(timeoutMs, remaining), meta);
            } catch (err) {
                if (err.code === 'sdk.aborted' || !canRetry || attempt >= retries) throw err;
                const wait = backoff(attempt + 1);
                if (Date.now() + wait >= deadline) throw err;
                attempt++;
                await boundedPrep(sleep(wait), deadline, opts.signal, meta, 'backoff');
                continue;
            }
            const { res, data } = out;
            if (res.status === 401 && opts.auth !== false && opts.token === undefined && cfg.invalidateToken) {
                // Every refusal drops the token it refused, so no later request starts with it; only the first is tried once more.
                const invalidated = Promise.resolve().then(() => cfg.invalidateToken({ service, audience, ...(scope !== undefined ? { scope } : {}) }));
                invalidated.catch(() => {});      // observed here too: an aborted call below never waits for it
                if (!reauthed) {
                    reauthed = true;     // a rejected token was never acted on: refresh it and try once more
                    throwIfAborted(opts.signal, meta, 'token refresh');
                    await boundedPrep(invalidated, deadline, opts.signal, meta, 'token refresh');
                    continue;
                }
                // Retries exhausted: the caller gets the 401 below, whether or not the cache could be told.
                await boundedPrep(invalidated, deadline, opts.signal, meta, 'token refresh').catch(() => {});
            }
            const retryable = RETRY_STATUS.has(res.status);
            if (!res.ok && retryable && canRetry && attempt < retries) {
                const wait = retryAfterMs(res.headers) ?? backoff(attempt + 1);
                if (Date.now() + wait < deadline) {
                    attempt++;
                    await boundedPrep(sleep(wait), deadline, opts.signal, meta, 'backoff');
                    continue;
                }
            }
            const rid = res.headers.get('x-openvibe-request-id') || requestId;
            if (!res.ok) throw OpenVibeError.fromResponse({ status: res.status, body: data, requestId: rid, traceId: span.traceId, method, url, retryable });
            const result = { status: res.status, headers: res.headers, data, requestId: rid, traceId: span.traceId, traceparent: span.traceparent, attempts: attempt + 1 };
            if (opts.responseType === 'response') result.response = res;
            return result;
        }
    }

    const client = {
        request,
        /** Bind the Media on-demand frames API to one canonical object. */
        frames: (objectId) => createFramesClient(client, objectId),
        /** Timeline clip jobs on Media: create one clip from a verified window, read it back by clip object ID. */
        clips: () => createClipsClient(client),
        /** Bind the Media transcript, translated captions and audio events API to one canonical object. */
        transcript: (objectId) => createTranscriptClient(client, objectId),
        /** Bind the Media canonical timeline snapshot, playback text and creator markers to one canonical object. */
        timeline: (objectId) => createTimelineClient(client, objectId),
        /** Bind the Media automatic highlight moments API (GET /v1/moments/:objectId) to one canonical object. */
        moments: (objectId) => createMomentsClient(client, objectId),
        /** Read a streaming service's capabilities (ingest, egress, transcode) under contracts/streaming/capabilities.v1.json. */
        streamingCapabilities: () => createStreamingCapabilitiesClient(client),
        /** Bind every Media object API (timeline, frames, transcript) to one canonical object at once. */
        media: (objectId) => {
            const timeline = createTimelineClient(client, objectId);
            return Object.freeze({
                objectId: timeline.objectId,
                timeline,
                frames: createFramesClient(client, objectId),
                transcript: createTranscriptClient(client, objectId),
            });
        },
        /** request() but resolves to the parsed body only. */
        async json(opts) { return (await request(opts)).data; },
        discover,
        discovery: () => cachedDiscovery(),
        origin,
        supports,
        url: buildUrl,
        audienceOf,
        traceparent: currentTraceparent,
        /** A client that continues an incoming request's trace ({ traceparent, requestId, headers }). */
        withContext(c = {}) {
            const next = { ...ctx };
            if (c.traceparent) next.traceparent = c.traceparent;
            if (c.requestId) next.requestId = c.requestId;
            if (c.headers) next.headers = { ...ctx.headers, ...c.headers };
            return build(cfg, shared, next);
        },
        /** withContext() from an incoming request's headers (Node req.headers or a Fetch Headers). */
        fromRequest(req) {
            return client.withContext(contextFromHeaders(req && req.headers ? req.headers : req));
        },
        options: cfg,
    };
    client.views = createViewsClient(client);
    coreClients.add(client);
    return client;
}

function encodeBody(opts, headers) {
    if (opts.json !== undefined) {
        if (!headers.has('content-type')) headers.set('Content-Type', 'application/json');
        return JSON.stringify(opts.json);
    }
    if (opts.form !== undefined) return opts.form;     // FormData: fetch sets the multipart boundary
    if (opts.urlencoded !== undefined) {
        headers.set('Content-Type', 'application/x-www-form-urlencoded');
        const p = opts.urlencoded instanceof URLSearchParams ? opts.urlencoded : new URLSearchParams(Object.entries(opts.urlencoded).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
        return p.toString();
    }
    return opts.body;
}

/** One fetch with its own timeout, covering the body read too. */
async function attemptOnce(fetchImpl, url, { method, headers, body, credentials, redirect, signal, responseType }, ms, meta) {
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, ms);
    const onAbort = () => ctrl.abort();
    let keepSignal = false;
    if (signal) {
        if (signal.aborted) ctrl.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
        const init = { method, headers, body, signal: ctrl.signal };
        if (credentials) init.credentials = credentials;
        if (redirect) init.redirect = redirect;
        const res = await fetchImpl(url, init);
        if (responseType === 'response' && res.ok) {
            keepSignal = true;       // the caller reads the body later: its signal must still cancel it
            return { res, data: res };
        }
        return { res, data: await parseBody(res, responseType === 'response' ? undefined : responseType) };
    } catch (err) {
        if (signal && signal.aborted) throw clientAbortError(signal, meta);
        if (timedOut) throw new OpenVibeError({ ...meta, code: 'sdk.timeout', retryable: true, message: `${method} ${url.split('?')[0]}: no response within ${ms} ms`, cause: err });
        if (err && err.name === 'OpenVibeError') throw err;
        throw new OpenVibeError({ ...meta, code: 'sdk.network_error', retryable: true, message: `${method} ${url.split('?')[0]}: ${err && err.message ? err.message : 'network error'}`, cause: err });
    } finally {
        clearTimeout(timer);
        if (signal && !keepSignal) signal.removeEventListener('abort', onAbort);
    }
}

async function parseBody(res, responseType) {
    if (res.status === 204 || res.status === 205 || res.status === 304) return null;
    if (responseType === 'text') return res.text();
    // Binary bodies are only decoded on success; error bodies stay text/JSON so problem codes and details survive.
    if (responseType === 'arrayBuffer' && res.ok) return res.arrayBuffer();
    const text = await res.text();
    if (!text) return null;
    const type = res.headers.get('content-type') || '';
    if (responseType === 'json' || /[/+]json\b/.test(type)) {
        try { return JSON.parse(text); } catch { return text; }
    }
    return text;
}

module.exports = { createClient, CONTRACTS_RANGE, DEFAULT_NETWORK, IDEMPOTENT_METHODS: IDEMPOTENT, RETRY_STATUS, beforeSend, isCoreClient };
