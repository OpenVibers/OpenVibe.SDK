'use strict';

const { createHmac, createSecretKey, randomUUID } = require('node:crypto');
const { METHODS } = require('node:http');
const { isIP } = require('node:net');
const { performance } = require('node:perf_hooks');
const { createClient } = require('./core/client');

const KINDS = new Set(['page', 'api', 'asset', 'websocket', 'feed', 'beacon']);
const CLIENTS = new Set(['browser', 'link', 'android', 'cli', 'api_key', 'agent', 'bot', 'unknown']);
const DEVICES = new Set(['desktop', 'mobile', 'tablet', 'other', 'unknown']);
// The ingest's own rules (OpenVibe.Network, server/analytics/p1-store.js): an event that breaks one of them is
// refused as a whole, so the SDK holds the same line before it spends the bearer on it.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VISITOR = /^[a-f0-9]{64}$/;
const COUNTRY = /^[A-Z]{2}$/;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const HTTP_METHODS = new Set(METHODS);
const UTM_KEYS = ['source', 'medium', 'campaign', 'term', 'content'];
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ROUTE = /^\/(?!\/)[A-Za-z0-9/@_.:{}*+\-]{0,199}$/;
const UTM_VALUE = /^[a-zA-Z0-9][a-zA-Z0-9_+-]{0,99}$/;
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SESSION_GAP = 30 * 60 * 1000;
const MAX_DURATION = 7 * 24 * 60 * 60 * 1000;
const MAX_URL = 8192;
const noop = () => {};
const noStats = () => ({ captured: 0, delivered: 0, dropped: 0, failedBatches: 0, buffered: 0 });

function invalid(what) {
    return new TypeError(`openvibe-sdk/analytics: invalid or missing ${what}`);
}

function limit(value, min, max, name) {
    if (!Number.isInteger(value) || value < min || value > max) throw invalid(name);
    return value;
}

function hostname(value) {
    // The ingest reads the host the way it is sent: lower case, without the terminal dot, and at most 253
    // characters of that. The length that counts is the normalized one, so a legal 253-character name stays legal
    // when it is given with a trailing dot - and a name of 254 is refused, which is what the ingest does.
    if (typeof value !== 'string' || value.length > 254) return null;
    const host = value.toLowerCase().replace(/\.$/, '');
    if (host.length > 253) return null;
    const labels = host.split('.');
    return labels.length >= 2 && /^[a-z]/.test(labels.at(-1)) && labels.every((label) => DNS_LABEL.test(label)) ? host : null;
}

function routeTemplate(value) {
    return typeof value === 'string' && ROUTE.test(value) ? value : null;
}

function endpointFor(value) {
    let url;
    try { url = new URL(value); } catch { throw invalid('ingestUrl'); }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
        url.pathname === '/' || url.username || url.password || url.search || url.hash) throw invalid('ingestUrl');
    return url;
}

function keyFor(value) {
    // A fixed 256-bit key at boot, from the service's secret store; never generated per request.
    const bytes = value instanceof Uint8Array ? value :
        typeof value === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(value) ? Buffer.from(value, 'base64url') : null;
    if (!bytes || bytes.length !== 32) throw invalid('visitorKey');
    return createSecretKey(bytes);
}

function utmConfig(value) {
    const map = {};
    for (const key of UTM_KEYS) {
        const choices = value[key] ?? [];
        if (!Array.isArray(choices) || choices.length > 100 ||
            choices.some((v) => typeof v !== 'string' || !UTM_VALUE.test(v))) throw invalid('utmAllowlist');
        if (choices.length) map[key] = new Set(choices);
    }
    return map;
}

function queryUtm(raw, allow) {
    const query = raw.indexOf('?');
    const utm = {};
    if (query < 0 || raw.length > MAX_URL || !Object.keys(allow).length) return utm;
    const params = new URLSearchParams(raw.slice(query + 1));
    for (const key of Object.keys(allow)) {
        const hits = params.getAll(`utm_${key}`);
        if (hits.length === 1 && allow[key].has(hits[0])) utm[key] = hits[0];
    }
    return utm;
}

function header(req, key, max) {
    const value = req.headers?.[key];
    return typeof value === 'string' && value.length <= max ? value : '';
}

function refererHost(req) {
    const ref = header(req, 'referer', 2048);
    if (!ref) return null;
    try {
        const url = new URL(ref);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
        return hostname(url.hostname);
    } catch { return null; }
}

function clientFrom(ua) {
    if (/(?:bot\b|crawler|spider|slurp|headlesschrome|facebookexternalhit|discordbot)/i.test(ua)) return 'bot';
    if (/^openvibe[ ._-]link[ /]/i.test(ua)) return 'link';
    if (/^openvibe[ ._-]android[ /]/i.test(ua)) return 'android';
    if (/^openvibe[ ._-]cli[ /]/i.test(ua)) return 'cli';
    if (/^openvibe[ ._-]agent[ /]/i.test(ua)) return 'agent';
    if (/mozilla\/5\.0|chrome\/|safari\/|firefox\//i.test(ua)) return 'browser';
    return 'unknown';
}

function deviceFrom(ua, client) {
    if (client === 'bot') return 'other';
    if (/ipad|tablet|kindle|silk\//i.test(ua) || (client === 'browser' && /android/i.test(ua) && !/mobile/i.test(ua))) return 'tablet';
    if (/mobi|iphone|ipod/i.test(ua) || client === 'android') return 'mobile';
    if (/windows nt|macintosh|x11|cros/i.test(ua) || client === 'link') return 'desktop';
    return ['cli', 'agent', 'api_key'].includes(client) ? 'other' : 'unknown';
}

function kindFrom(res, route, raw, method) {
    const mime = res?.getHeader?.('content-type');
    const type = typeof mime === 'string' ? mime.split(';', 1)[0].trim().toLowerCase() : '';
    const path = raw.split('?', 1)[0];
    const template = route || path;
    if (/\/(?:beacon)(?:\/|$)/i.test(template)) return 'beacon';
    if (/^application\/(?:rss\+xml|atom\+xml|feed\+json)$/.test(type) ||
        /\/(?:rss|atom|feed)(?:\.(?:xml|json|rss|atom)|\/|$)/i.test(template)) return 'feed';
    const api = /^\/(?:api|internal|v[0-9]+)(?:\/|$)/i;
    if (api.test(path) || api.test(template) || /(?:^application\/json$|\+json$)/.test(type)) return 'api';
    if (/^(?:image|audio|video|font)\//.test(type) || /^(?:text\/css|text\/javascript|application\/javascript|application\/wasm)$/.test(type) ||
        /\.(?:css|m?js|png|jpe?g|gif|svg|webp|avif|ico|woff2?|mp4|webm|mp3|wasm)$/i.test(path)) return 'asset';
    return type === 'text/html' || ['GET', 'HEAD'].includes(method) ? 'page' : 'api';
}

/** Don't let an injected transport ignore core's cancellation and hold the analytics lane forever. */
function withAbort(work, signal) {
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
        work.then((value) => {
            signal.removeEventListener('abort', abort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', abort);
            reject(error);
        });
    });
}

function readTrusted(fn, ...args) {
    try {
        const value = fn?.(...args);
        if (value && typeof value.then === 'function') {
            // Hooks only read state already resolved by the service. Ignore accidental async results.
            Promise.resolve(value).catch(noop);
            return undefined;
        }
        return value;
    } catch { return undefined; }
}

function canonicalIp(input) {
    if (typeof input !== 'string' || input.length > 45) return null;
    const version = isIP(input);
    if (version === 4) return input;
    if (version !== 6 || input.includes('%')) return null;
    const canonical = new URL(`http://[${input}]/`).hostname;
    const mapped = canonical.match(/^\[::ffff:([a-f0-9]+):([a-f0-9]+)\]$/);
    if (!mapped) return canonical;
    const a = parseInt(mapped[1], 16);
    const b = parseInt(mapped[2], 16);
    return [a >> 8, a & 255, b >> 8, b & 255].join('.');
}

/** Count only body bytes handed to the original ServerResponse, not shared socket counters. */
function trackBytes(res) {
    let body = 0;
    for (const name of ['write', 'end']) {
        if (typeof res[name] !== 'function') return () => null;
    }
    for (const name of ['write', 'end']) {
        const original = res[name];
        res[name] = function (chunk, encoding, ...args) {
            if (body !== null && chunk != null && typeof chunk !== 'function') {
                // Some encodings report an estimate for invalid input; leave byte count unknown.
                if (typeof chunk === 'string' && (typeof encoding !== 'string' || !/^(?:hex|base64url|base64)$/i.test(encoding))) {
                    body += Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : undefined);
                } else if (chunk instanceof Uint8Array) {
                    body += chunk.byteLength;
                } else {
                    body = null;
                }
                if (body !== null && !Number.isSafeInteger(body)) body = null;
            }
            return original.call(this, chunk, encoding, ...args);
        };
    }
    return () => body;
}

function statusCode(value) {
    return Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

function elapsed(value) {
    return Number.isFinite(value) && value >= 0 ? Math.min(MAX_DURATION, Math.round(value)) : null;
}

function bytesFor(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * One finished request → one bounded event. Ingest is opt-in and independent of the response.
 * No request/response objects or raw identifiers enter the async queue.
 */
function collect(options = {}) {
    const ingestUrl = options.ingestUrl ?? process.env.ANALYTICS_INGEST_URL;
    if (!ingestUrl) {
        return Object.assign((_req, _res, next) => next(), {
            recordUpgrade: () => false, stats: noStats, flush: async () => {}, stop: async () => {},
        });
    }

    const endpoint = endpointFor(ingestUrl);
    const ingestPath = endpoint.pathname.toLowerCase().replace(/\/$/, '');
    const site = hostname(options.site);
    if (!site) throw invalid('site');
    const rootKey = keyFor(options.visitorKey ?? process.env.ANALYTICS_VISITOR_KEY);
    const getServiceToken = options.getServiceToken;
    if (typeof getServiceToken !== 'function') throw invalid('getServiceToken');
    const countryHeader = options.countryHeader;
    if (countryHeader !== undefined &&
        (typeof options.isTrustedEdge !== 'function' || typeof countryHeader !== 'string' || !/^[a-z0-9-]{1,64}$/.test(countryHeader))) {
        throw invalid('trusted countryHeader');
    }
    const { describeRequest, identify, clientIp, isTrustedEdge, now = Date.now } = options;
    const utmAllowlist = utmConfig(options.utmAllowlist || {});
    const maxBuffered = limit(options.maxBuffered ?? 1000, 1, 10000, 'maxBuffered');
    const batchSize = limit(options.batchSize ?? Math.min(50, maxBuffered), 1, Math.min(100, maxBuffered), 'batchSize');
    const intervalMs = limit(options.flushIntervalMs ?? 1000, 1, 60000, 'flushIntervalMs');
    const timeoutMs = limit(options.timeoutMs ?? 3000, 1, 30000, 'timeoutMs');
    const maxSessions = limit(options.maxSessions ?? 10000, 1, 100000, 'maxSessions');
    const fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    let tokenPending = false, fetchPending = false;
    const client = createClient({
        autoDiscover: false, retries: 0, timeoutMs, deadlineMs: timeoutMs,
        async getToken() {
            if (tokenPending) throw invalid('service token (previous lookup still pending)');
            tokenPending = true;
            try {
                const token = await getServiceToken();
                if (typeof token !== 'string' || !token || /\s/.test(token)) throw invalid('service token');
                return token;
            } finally { tokenPending = false; }
        },
        fetch(url, init) {
            if (fetchPending) throw invalid('ingest transport (previous send still pending)');
            if (init.signal.aborted) throw init.signal.reason;
            fetchPending = true;
            const work = (async () => {
                try {
                    const response = await fetch(url, init);
                    // Ingest's body isn't needed, even on error. Never parse, retain, or log it.
                    response.body?.cancel().catch(noop);
                    return new Response(null, { status: response.status });
                } finally { fetchPending = false; }
            })();
            return withAbort(work, init.signal);
        },
    });

    const queue = [];
    const sessions = new Map();
    const observed = new WeakSet();
    let keyDate, dailyKey;
    let inFlight = null;
    let sending = 0;
    let stopped = false;
    let stopPromise;
    let immediate;
    let retryNotBefore = 0;
    let captured = 0, delivered = 0, dropped = 0, failedBatches = 0;
    const timer = setInterval(() => { flush(); }, intervalMs);
    timer.unref();

    function stats() {
        return { captured, delivered, dropped, failedBatches, buffered: queue.length + sending };
    }

    function schedule() {
        if (immediate || inFlight || stopped || queue.length < batchSize || performance.now() < retryNotBefore) return;
        immediate = setImmediate(() => {
            immediate = undefined;
            flush();
        });
        immediate.unref();
    }

    function flush(shutdown = false) {
        if (inFlight) return inFlight;
        if (!queue.length || (stopped && !shutdown)) return Promise.resolve();
        const events = queue.splice(0, batchSize);
        sending = events.length;
        inFlight = Promise.resolve().then(async () => {
            try {
                const response = await client.request({ url: endpoint.href, method: 'POST', json: { events }, redirect: 'error', idempotencyKey: false });
                if (response.status !== 202) throw invalid('ingest acknowledgement');
                delivered += events.length;
            } catch {
                dropped += events.length;
                failedBatches++;
                retryNotBefore = performance.now() + intervalMs;
            } finally {
                sending = 0;
                inFlight = null;
                schedule();
            }
        });
        return inFlight;
    }

    function stop() {
        if (stopPromise) return stopPromise;
        stopped = true;
        clearInterval(timer);
        clearImmediate(immediate);
        stopPromise = (async () => {
            await inFlight;
            await flush(true);
            dropped += queue.length;
            queue.length = 0;
            sessions.clear();
            dailyKey = undefined;
        })();
        return stopPromise;
    }

    function visitorAt(req, ua, date) {
        const ip = canonicalIp(clientIp ? readTrusted(clientIp, req) : req.socket?.remoteAddress);
        if (!ip) return null;
        if (date !== keyDate) {
            dailyKey = createHmac('sha256', rootKey).update(`OpenVibe analytics visitor / ${date}`).digest();
            keyDate = date;
            sessions.clear();
        }
        return createHmac('sha256', dailyKey).update(ip).update('\x00').update(ua).digest('hex');
    }

    function sessionAt(visitor, at) {
        if (!visitor) return null;
        const previous = sessions.get(visitor);
        const id = previous && at >= previous.at && at - previous.at < SESSION_GAP ? previous.id : randomUUID();
        sessions.delete(visitor);
        sessions.set(visitor, { id, at });
        while (sessions.size) {
            const oldest = sessions.keys().next().value;
            if (sessions.size <= maxSessions && at - sessions.get(oldest).at < SESSION_GAP) break;
            sessions.delete(oldest);
        }
        return id;
    }

    function wantsAnonymous(req) {
        return header(req, 'dnt', 8).trim() === '1' || header(req, 'sec-gpc', 8).trim() === '1';
    }

    function capture(req, res, status, duration, bytes, upgrade) {
        if (stopped || status == null || duration == null) return false;
        const input = req.originalUrl ?? req.url;
        const raw = typeof input === 'string' && input.length <= MAX_URL ? input : '';
        // Otherwise mounting on Network also records the collector's own uploads in a loop.
        if (raw.split('?', 1)[0].toLowerCase().replace(/\/$/, '') === ingestPath) return false;
        captured++;
        if (queue.length + sending >= maxBuffered) { dropped++; return false; }
        try {
            const at = now();
            const time = new Date(at).toISOString();
            const desc = readTrusted(describeRequest, req, res);
            const template = upgrade ? upgrade.route : desc && Object.hasOwn(desc, 'route') ? desc.route : req.route?.path;
            const route = routeTemplate(template);
            const anonymous = wantsAnonymous(req);
            const id = anonymous ? null : readTrusted(identify, req, res);
            const ua = header(req, 'user-agent', 512);
            const hint = clientFrom(ua);
            const client_class = CLIENTS.has(id?.clientClass) ? id.clientClass : hint;
            const method = HTTP_METHODS.has(req.method) ? req.method : 'OTHER';
            const countryText = countryHeader && readTrusted(isTrustedEdge, req) === true ? header(req, countryHeader, 2).toUpperCase() : '';
            const visitor = anonymous ? null : visitorAt(req, ua, time.slice(0, 10));
            queue.push({
                id: randomUUID(), time, site, route, method, status, duration_ms: duration, bytes,
                kind: upgrade ? 'websocket' : KINDS.has(desc?.kind) ? desc.kind : kindFrom(res, route, raw, method),
                client_class, device_class: deviceFrom(ua, client_class), anonymous,
                referrer_host: anonymous ? null : refererHost(req),
                utm: anonymous ? {} : queryUtm(raw, utmAllowlist),
                country: /^[A-Z]{2}$/.test(countryText) && countryText !== 'XX' ? countryText : null,
                visitor, session: anonymous ? null : sessionAt(visitor, at),
                account: typeof id?.account === 'string' && SUBJECT.test(id.account) ? id.account : null,
            });
            schedule();
            return true;
        } catch {
            dropped++;
            return false;
        }
    }

    const middleware = (req, res, next) => {
        if (!stopped && !observed.has(req)) {
            observed.add(req);
            try {
                const start = performance.now();
                const bodyBytes = trackBytes(res);
                res.once('finish', () => {
                    const status = statusCode(res.statusCode);
                    const noBody = req.method === 'HEAD' || status < 200 || status === 204 || status === 205 || status === 304;
                    capture(req, res, status, elapsed(performance.now() - start), noBody ? 0 : bodyBytes(), null);
                });
            } catch { /* An unsupported response adapter must not interfere with the application. */ }
        }
        return next();
    };
    return Object.assign(middleware, {
        recordUpgrade(req, result = {}) {
            if (stopped || observed.has(req)) return false;
            observed.add(req);
            const status = statusCode(result.status);
            return capture(req, null, status, elapsed(result.durationMs), status === 101 ? 0 : bytesFor(result.bytes), result);
        },
        stats, flush: () => flush(), stop,
    });
}

/**
 * One analytics event, in the same shape the server collector sends (plan-analytics-1219, P2). The
 * caller says what happened; this builds the event and posts it to the same ingest endpoint. Nothing
 * is kept here: no token, no visitor id, no address.
 *
 *   await report({ site, serviceToken, kind, clientClass, route, method, status, durationMs, bytes,
 *     deviceClass, country, referrerHost, utm, visitor, session, account, anonymous })
 *     -> { delivered: boolean, status: number }
 *
 * **The bearer is the service's own.** The ingest grant belongs to a service principal, so the token
 * here is that service's bearer for the `network.analytics.ingest` grant, and the site is one of
 * that service's own sites. An app or an agent has no such grant of its own: it is reported by the
 * service that runs it, with that service's token.
 *
 * The ingest accepts OTHER as the method for a client that is not making an HTTP request (a
 * command line, an agent turn), and it counts bots apart, so the caller says which it is.
 */
async function report(options = {}) {
    const ingestUrl = options.ingestUrl ?? process.env.ANALYTICS_INGEST_URL;
    if (!ingestUrl) return { delivered: false, status: 0 };
    // The same check the collector makes before it asks the network for anything: https, or http on an
    // explicit loopback host. A bearer never travels to an address that is not one of those.
    const endpoint = endpointFor(ingestUrl);
    const serviceToken = options.serviceToken;
    if (typeof serviceToken !== 'string' || !serviceToken || /\s/.test(serviceToken)) throw invalid('service token');
    const site = hostname(options.site);
    if (!site) throw invalid('site');
    const kind = options.kind ?? 'api';
    if (!KINDS.has(kind)) throw invalid('kind');
    const clientClass = options.clientClass ?? 'unknown';
    if (!CLIENTS.has(clientClass)) throw invalid('client class');
    const deviceClass = options.deviceClass ?? 'unknown';
    if (!DEVICES.has(deviceClass)) throw invalid('device class');
    const method = options.method ?? 'POST';
    if (!HTTP_METHODS.has(method) && method !== 'OTHER') throw invalid('method');
    const status = options.status ?? 200;
    if (!Number.isInteger(status) || status < 100 || status > 599) throw invalid('status');
    // The ingest reads the fields as they are: a route that is an array is not a route, and a host, a visitor,
    // a session, an account, a country or an id that is not a string is not one either.
    const route = options.route ?? null;
    if (route != null && (typeof route !== 'string' || !ROUTE.test(route))) throw invalid('route');
    const id = options.id ?? randomUUID();
    if (typeof id !== 'string' || !UUID_V4.test(id)) throw invalid('id');
    // The ingest counts whole milliseconds; a fractional one is rounded here, never refused for it.
    const durationMs = options.durationMs ?? 0;
    if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > MAX_DURATION_MS) throw invalid('duration');
    const bytes = options.bytes ?? null;
    if (bytes != null && (!Number.isSafeInteger(bytes) || bytes < 0)) throw invalid('bytes');
    const country = options.country ?? null;
    if (country != null && (typeof country !== 'string' || !COUNTRY.test(country) || country === 'XX')) throw invalid('country');
    // An anonymous event carries no attribution at all: the data is stripped before it is looked at, so a
    // caller that sends an account with an anonymous event does not have it refused for what it is not.
    const anonymous = options.anonymous === true;
    const account = anonymous ? null : (options.account ?? null);
    if (account != null && (typeof account !== 'string' || !SUBJECT.test(account))) throw invalid('account');
    const visitor = anonymous ? null : (options.visitor ?? null);
    if (visitor != null && (typeof visitor !== 'string' || !VISITOR.test(visitor))) throw invalid('visitor');
    const session = anonymous ? null : (options.session ?? null);
    if (session != null && (typeof session !== 'string' || !UUID_V4.test(session))) throw invalid('session');
    // The host is sent the way the ingest reads it: lower case and without a trailing dot.
    const referrerHost = anonymous || options.referrerHost == null ? null : hostname(options.referrerHost);
    if (!anonymous && options.referrerHost != null && !referrerHost) throw invalid('referrer host');
    const utm = anonymous ? {} : (options.utm ?? {});
    if (!utm || typeof utm !== 'object' || Array.isArray(utm)) throw invalid('utm');
    // The ingest knows five utm keys: a map with more is refused before its keys are read one by one.
    const keys = Object.keys(utm);
    if (keys.length > UTM_KEYS.length) throw invalid('utm');
    for (const key of keys) {
        const value = utm[key];
        if (!UTM_KEYS.includes(key) || typeof value !== 'string' || !UTM_VALUE.test(value)) throw invalid('utm');
    }
    const clock = Date.now();
    const at = options.now ?? clock;
    if (typeof at !== 'number' || !Number.isFinite(at)) throw invalid('time');
    const moment = new Date(at);
    if (Number.isNaN(moment.getTime())) throw invalid('time');
    // The ingest keeps thirty days and takes five minutes of the future: an event outside that window is refused
    // as a whole, so it is refused here too.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const from = Math.floor(clock / DAY_MS) * DAY_MS - 29 * DAY_MS;
    if (moment.getTime() < from || moment.getTime() > clock + 5 * 60 * 1000) throw invalid('time');
    const event = {
        id,
        time: moment.toISOString(),
        site,
        route,
        method,
        status,
        duration_ms: Math.round(durationMs),
        bytes,
        kind,
        client_class: clientClass,
        device_class: deviceClass,
        referrer_host: referrerHost,
        utm,
        country,
        visitor,
        session,
        account,
        anonymous,
    };
    const fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    const timeoutMs = limit(options.timeoutMs ?? 3000, 1, 30000, 'timeoutMs');
    const response = await fetch(endpoint.href, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + serviceToken },
        body: JSON.stringify({ events: [event] }),
        signal: AbortSignal.timeout(timeoutMs),
    });
    response.body?.cancel().catch(noop);
    return { delivered: response.status === 202, status: response.status };
}
module.exports = { collect, report };
