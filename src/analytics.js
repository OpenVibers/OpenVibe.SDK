'use strict';

const { createHmac, createSecretKey, randomUUID } = require('node:crypto');
const { METHODS } = require('node:http');
const { isIP } = require('node:net');
const { performance } = require('node:perf_hooks');
const { createClient } = require('./core/client');

const KINDS = new Set(['page', 'api', 'asset', 'websocket', 'feed', 'beacon']);
const CLIENTS = new Set(['browser', 'link', 'android', 'cli', 'api_key', 'agent', 'bot', 'unknown']);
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
    if (typeof value !== 'string' || value.length > 254) return null;
    const host = value.toLowerCase().replace(/\.$/, '');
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
    const stopMs = options.stopMs === undefined ? null : limit(options.stopMs, 1, 30000, 'stopMs');
    const invalidateToken = options.invalidateServiceToken;
    if (invalidateToken !== undefined && typeof invalidateToken !== 'function') throw invalid('invalidateServiceToken');
    const fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    let tokenPending = false, fetchPending = false;
    const client = createClient({
        autoDiscover: false, retries: 0, timeoutMs, deadlineMs: timeoutMs,
        // Ingest answered 401: the cached token was revoked. The client drops it and sends this batch once more with a new one.
        ...(invalidateToken ? { invalidateToken: async () => { invalidateToken(); } } : {}),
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
            if (late) throw invalid('ingest send (stopped)');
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
    let late = false;   // the shutdown deadline has passed: no send starts any more, whatever was waiting for a token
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
        const end = () => {
            dropped += queue.length;
            queue.length = 0;
            sessions.clear();
            dailyKey = undefined;
        };
        const work = (async () => {
            await inFlight;
            if (late) return;
            await flush(true);
            if (!late) end();
            late = true;
        })();
        if (stopMs === null) return (stopPromise = work);
        // Past the deadline nothing new is sent. A batch already on its way stays "buffered" until it is answered, then counts as
        // delivered or dropped: captured is always delivered + dropped + buffered.
        stopPromise = new Promise((resolve) => {
            const timeout = setTimeout(() => { late = true; end(); resolve(); }, stopMs);
            work.then(() => { clearTimeout(timeout); resolve(); });
        });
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

// What a mounted router's prefix may say without a declaration: words that are the same for everybody. Express gives the prefix as
// it was requested ("/u/alex/clips"), so any other segment could be a name or an id and is written ":mount".
const FIXED = /^(?:api|v\d{1,2}|auth|oauth|internal|admin|docs|help|hooks|webhooks|feed|feeds|mcp|embed|frame|public|legal|shared|settings|account|search|status)$/i;
// Files every site has at one address; usually served by middleware, which leaves no route behind.
const FILES = /^\/(?:openapi\.json|llms(?:-full)?\.txt|robots\.txt|sitemap(?:-index)?\.xml|(?:feed|atom|rss)\.(?:xml|json)|favicon\.ico|site\.webmanifest|manifest\.json|index\.html\.md)$/;

/** Where the "(" at `i` ends; -1 when it never does. */
function closing(path, i) {
    for (let depth = 0; i < path.length; i++) {
        if (path[i] === '\\') i++;
        else if (path[i] === '(') depth++;
        else if (path[i] === ')' && --depth === 0) return i;
    }
    return -1;
}

/**
 * An Express 4 path as { label, matches }: "/:id(\\d+)" is labelled "/:id" (the pattern is not a label) and matches as Express
 * does: constraints, optional parameters, suffixes ("/:slug.txt"), "*", any case, an optional trailing slash.
 */
const compiled = new Map();
function template(path) {
    const known = compiled.get(path);
    if (known) return known;
    let label = '', source = '';
    for (let i = 0; i < path.length; i++) {
        const c = path[i];
        const name = c === ':' ? /^:\w+/.exec(path.slice(i))?.[0] : null;
        if (name || c === '(') {
            i += name ? name.length - 1 : 0;
            const from = name ? i + 1 : i;
            const end = path[from] === '(' ? closing(path, from) : -1;
            const inner = end > 0 ? path.slice(from, end + 1) : '(?:[^/]+?)';
            if (end > 0) i = end;
            label += name || '';
            if (path[i + 1] === '?') {
                i++;
                source = source.endsWith('\\/') ? `${source.slice(0, -2)}(?:\\/${inner})?` : `${source}${inner}?`;
            } else source += inner;
        } else if (c === '*') { label += '*'; source += '.*'; }
        else if (c === '?') source += '?';
        else { label += c; source += c.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'); }
    }
    let pattern = null;
    try { pattern = new RegExp(`^${source.replace(/\\\/$/, '')}\\/?$`, 'i'); } catch { /* not one we can read: it labels nothing */ }
    const made = { label, matches: (value) => !!pattern && pattern.test(value) };
    if (compiled.size < 5000) compiled.set(path, made);
    return made;
}

const segments = (path) => path.split('/').filter(Boolean);

/**
 * The full template a request matched, its mount prefix included: "/api/v1/items/:id". `mounts` are the prefixes the app mounts
 * routers at, as it wrote them ("/u/:name"). Null when nothing matched (never a guess from the address).
 */
function routeOf(req, mounts = []) {
    const input = req.originalUrl ?? req.url;
    const path = typeof input === 'string' && input.length <= MAX_URL ? input.split('?', 1)[0] : '';
    let own = req.route?.path;
    const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
    if (own == null) return FILES.test(path) ? path : null;
    if (Array.isArray(own)) {
        const rest = path.slice(base.length) || '/';
        own = own.find((one) => typeof one === 'string' && template(one).matches(rest)) ?? null;
    }
    if (typeof own !== 'string') return null;
    const declared = base ? mounts.find((one) => template(one).matches(base)) : undefined;
    const prefix = declared ? segments(template(declared).label) : segments(base).map((part) => (FIXED.test(part) ? part.toLowerCase() : ':mount'));
    return `/${[...prefix, ...segments(template(own).label)].join('/')}`;
}

/** The visitor's address only when the app's own `trust proxy` accepted one. The socket's peer is our nginx, the same for everybody. */
function proxiedIp(req) {
    return Array.isArray(req.ips) && req.ips.length && typeof req.ip === 'string' && req.ip ? req.ip : null;
}

/**
 * Everything a service needs to count its own requests, in one call:
 *
 *   const traffic = analytics.forService({ service: 'Tips', baseUrl, networkUrl, clientId, clientSecret, mounts: ['/u/:name'] });
 *   if (traffic) app.use(traffic);                    // before the routes
 *   close: [() => db.close(), () => traffic?.stop()]  // never longer than stopMs
 *
 * Null, and nothing mounted, when ANALYTICS_INGEST_URL is unset, in a restore drill, or when a credential or the visitor key is
 * missing (said once in the log: counting never stops a service from starting).
 */
function forService(options = {}) {
    const { service, baseUrl, networkUrl, clientId, clientSecret, env = process.env, log = console, drill = false, mounts = [], stopMs = 1000,
        clientIp = proxiedIp, describe, fetch: fetchImpl, ...rest } = options;
    const ingestUrl = options.ingestUrl ?? env.ANALYTICS_INGEST_URL;
    if (!ingestUrl || drill) return null;
    const off = (why) => { log.warn(`[${service || 'analytics'}] request analytics is off: ${why}`); return null; };
    if (!networkUrl || !clientId || !clientSecret) return off(`no ${!networkUrl ? 'Network address' : 'service credentials'} to send with`);
    limit(stopMs, 1, 5000, 'stopMs');
    try {
        const { serviceAuth } = require('openvibe-contracts');
        const tokens = serviceAuth.createTokenClient({
            tokenUrl: `${String(networkUrl).replace(/\/+$/, '')}/oauth/token`, clientId, clientSecret,
            audience: 'openvibe.network', scope: 'network.analytics.ingest', ...(fetchImpl ? { fetchImpl } : {}),
        });
        return collect({
            ...rest, ingestUrl, clientIp, stopMs, invalidateServiceToken: () => tokens.invalidate(), visitorKey: options.visitorKey ?? env.ANALYTICS_VISITOR_KEY ?? '',
            site: options.site ?? new URL(baseUrl).hostname, ...(fetchImpl ? { fetch: fetchImpl } : {}),
            describeRequest: (req, res) => ({ route: routeOf(req, mounts), ...readTrusted(describe, req, res) }),
            getServiceToken: async () => /^Bearer (\S+)$/.exec((await tokens.authHeaders()).Authorization || '')?.[1],
        });
    } catch (err) {
        return off(err.message);
    }
}

module.exports = { collect, forService };
