'use strict';
/**
 * openvibe-sdk/routes: open a connection on a route, from the best healthy location (plan-routes-1222, piece R3).
 * Node only. A route (`relay.twitch`) names the hosts and ports it may reach and an ordered pool of locations
 * (a node, a hosted location, or `direct`: the server this code runs on). Network holds the routes; an admin changes a
 * pool there and every site follows.
 *
 *   const routes = createRoutes({ client, dial });
 *   const { socket, location } = await routes.open('relay.twitch', { host: 'chat.example.com', port: 443 });
 *   const res = await routes.fetch('relay.twitch', 'https://api.twitch.tv/helix/streams');
 *   https.get(url, { agent: routes.agent('relay.kick', { secure: true }) });
 *   const chat = routes.webSocket('relay.twitch', 'wss://chat.example.com/ws', { WebSocket, key: (m) => JSON.parse(m).id });
 *   chat.on('message', (data, location) => …); chat.send('…'); chat.roll(); chat.close();
 *
 * Strategies: failover (pool order), rolling (move on a schedule, the new connection up before the old one closes),
 * nearest (lowest connect time), sticky (one location per caller key), spread (by weight). Three failures in 10 min
 * open a location's breaker for 1 min, then 2, 4, up to 30; a success closes it. A location set to drain takes nothing new,
 * and one whose breaker Network holds open (`breaker_until`, from every site's reports) is skipped until then.
 *
 * A refusal is an answer: 401, 403 or 429 from the other side, a dial error with `refused: true`, or
 * `webSocket().refused(reason)` pauses the whole route, reports it to Network, and no other location is tried.
 * The route stays paused here until Network sends `network.route.changed` with change `resumed` (handleEvent; a late
 * or repeated one at a revision already handled lifts nothing) or `resume(name)`; a refusal stops every open already
 * under way before it tries another location, and a connection that comes up after it is closed, not handed out.
 * Network's own pause (change `paused`, or `paused: true` in its answer to a health report) pauses the route here too,
 * so it holds while Network cannot be reached; a route Network answers 401, 403, 404 or 410 for is dropped from the cache.
 * A refusal's report always says why, and no report carries the credential.
 * Signed-in traffic (an Authorization or Cookie header, a user or password in the URL, `signedIn: true`, or any traffic
 * on a route marked `official_only`) goes out through `direct` or a location labelled official only; `signedIn: false`
 * cannot unsign it, and no label is not official.
 * When Network cannot be reached the last known route (or `defaults[name]`) is used, and a route with
 * `when_none: 'direct'` connects from this process when no location can carry it. A direct connection resolves the host
 * here and refuses any address that is not public.
 *
 * `dial({ route, location, host, port, credential, relay_url, session_id, expires_at, signal })` carries a TCP stream
 * through a location and resolves a connected socket; Network's open call gives the short credential with the relay and
 * session it belongs to. A location is dialed only on Network's `mode: 'location'` answer for that very location; a
 * `wait` or `direct` answer moves on. Without `dial` only `direct` can carry.
 * `direct({ host, port })` replaces the in-process connection (tests; it then owns the public-address rule).
 */
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { OpenVibeError } = require('./core/errors');
const { isPublicLiteral } = require('./testing/apps');
const { redact } = require('./redact');
const platforms = require('./platforms');

const REFUSAL = new Set([401, 403, 429]);
const GONE = new Set([401, 403, 404, 410]);     // Network's answer to reading a route that is gone, switched off or not this caller's
const MIN = 60_000;
const DIRECT = Object.freeze({ id: 'direct', label: 'official', region: 'here' });
const enc = encodeURIComponent;
const fail = (code, message, extra = {}) => Object.assign(new OpenVibeError({ code, message }), extra);
/** A health report's detail as Network takes it: at most 500 characters, never the credential or another secret. */
function detailOf(text, credential) {
    let d = text == null ? '' : String(text);
    if (credential) d = d.split(credential).join('[redacted]');
    d = redact(d).text.trim();
    return d ? d.slice(0, 500) : null;
}

/** Only `direct` (this server) and a location Network labels official carry signed-in traffic; no label is not official. */
const official = (l) => l.id === 'direct' || l.label === 'official';
/** The location a caller may see: never the address or the person behind it. */
const shown = (l) => ({ id: l.id, label: l.label || (l.id === 'direct' ? 'official' : null), region: l.region || null });
/** A request carries a sign-in when it has an Authorization or Cookie header, or a user or password in its URL. */
function signsIn(headers, url) {
    if (url && (url.username || url.password)) return true;
    if (!headers) return false;
    if (typeof headers.has === 'function') return headers.has('authorization') || headers.has('cookie');
    const pairs = Array.isArray(headers) ? headers : Object.entries(headers);
    return pairs.some(([k, v]) => v != null && /^(authorization|cookie)$/i.test(String(k)));
}

function hostAllowed(route, host, port) {
    const h = String(host).toLowerCase();
    return (route.allow || []).some((a) => {
        const p = String(a.host || '').toLowerCase();
        const okHost = p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p;
        return okHost && (!Array.isArray(a.ports) || a.ports.includes(Number(port)));
    });
}

function hash(s) {
    let h = 2166136261;
    for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 16777619) >>> 0;
    return h;
}

function createRoutes({ client, dial = null, direct = null, lookup = dns.promises.lookup, defaults = {}, cacheMs = MIN, connectTimeoutMs = 10_000,
    slowMs = 2_000, overlapMs = 2_000, now = Date.now, random = Math.random } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createRoutes: pass a client from openvibe-sdk/core');
    const network = (o) => client.json({ service: 'network', audience: 'openvibe.network', ...o });
    const cache = new Map(), paused = new Map(), health = new Map(), pauseRevision = new Map();

    async function config(name) {
        const hit = cache.get(name);
        if (hit && now() - hit.at < cacheMs) return hit.route;
        try {
            const { route } = await network({ path: `/api/v1/routes/${enc(name)}` });
            cache.set(name, { route, at: now() });
            return route;
        } catch (e) {
            if (e && e.status && e.status < 500) {
                // Network said this route is gone or not ours: the last known one must not carry it later, when Network is out of reach.
                if (GONE.has(e.status)) cache.delete(name);
                throw e;
            }
            if (hit) return hit.route;
            if (defaults[name]) return { name, ...defaults[name] };
            throw fail('routes.unreachable', `${name}: Network cannot be reached and no route is known`, { cause: e });
        }
    }

    function stateOf(name, id) {
        const k = `${name}\n${id}`;
        if (!health.has(k)) health.set(k, { state: 'ok', fails: [], level: 0, openUntil: 0, networkUntil: 0, connectMs: null, lastGood: null });
        return health.get(k);
    }
    function report(name, id, h, detail, credential) {
        let d = detailOf(detail, credential);
        if (h.state === 'refused' && !d) d = 'the other side said stop';     // Network takes a refusal only with a why
        network({ method: 'POST', path: `/api/v1/routes/${enc(name)}/health`, retries: 0, idempotencyKey: false,
            json: { location: id, state: h.state, connect_ms: h.connectMs, detail: d } }).then((answer) => heard(name, answer), () => {});
    }
    /** Network's answer to a health report (network.route-health-result@1): the route paused elsewhere, the location's shared breaker. */
    function heard(name, answer) {
        if (!answer || typeof answer !== 'object' || (answer.route && answer.route !== name)) return;
        if (answer.paused === true && !paused.has(name)) paused.set(name, { reason: 'Network paused the route', at: now() });
        const until = answer.breaker_until ? Date.parse(answer.breaker_until) : NaN;
        if (typeof answer.location === 'string' && until > now()) stateOf(name, answer.location).networkUntil = until;
    }
    function broke(name, loc, err, credential) {
        const h = stateOf(name, loc.id), t = now();
        h.fails = h.fails.filter((at) => t - at < 10 * MIN).concat(t);
        if (h.fails.length >= 3 || h.level > 0) {     // a breaker that opened before and saw no success reopens at once
            h.openUntil = t + Math.min(2 ** h.level, 30) * MIN;
            h.level++;
            h.fails = [];
        }
        if (h.state !== 'down') { h.state = 'down'; report(name, loc.id, h, err && err.message, credential); }
    }
    function refuse(name, loc, reason, credential) {
        paused.set(name, { reason: detailOf(reason, credential) || 'the other side said stop', at: now() });
        const h = stateOf(name, loc ? loc.id : 'direct');
        h.state = 'refused';
        report(name, loc ? loc.id : 'direct', h, reason, credential);
    }

    function order(route, pool, key) {
        if (!pool.length) return pool;
        const rot = (i) => pool.slice(i % pool.length).concat(pool.slice(0, i % pool.length));
        switch (route.strategy) {
            case 'rolling': return rot(Math.floor(now() / ((route.roll_minutes || 30) * MIN)));
            case 'nearest': return pool.slice().sort((a, b) => (stateOf(route.name, a.id).connectMs || 0) - (stateOf(route.name, b.id).connectMs || 0));
            case 'sticky': return key == null ? pool : rot(hash(key));
            case 'spread': {
                const total = pool.reduce((s, l) => s + (l.weight > 0 ? l.weight : 1), 0);
                let r = random() * total, i = 0;
                while (i < pool.length - 1 && (r -= pool[i].weight > 0 ? pool[i].weight : 1) >= 0) i++;
                return rot(i);
            }
            default: return pool;
        }
    }

    async function dialDirect({ host, port }) {
        const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
        if (!addresses.length || !addresses.every((a) => isPublicLiteral(a.address))) {
            throw fail('routes.not_public', `${host} does not resolve to public addresses only`, { final: true });
        }
        return new Promise((resolve, reject) => {
            const s = net.connect({ host: addresses[0].address, port });
            s.once('connect', () => resolve(s)).once('error', reject);
        });
    }

    function stopIfPaused(name) {
        if (paused.has(name)) throw fail('routes.paused', `${name} is paused: ${paused.get(name).reason || 'the other side said stop'}`, { final: true });
    }

    async function attempt(route, loc, target, opts) {
        let carriage = { credential: null };
        stopIfPaused(route.name);     // a refusal seen by another open while this one moved on stops this one too
        if (loc.id !== 'direct') {
            if (!dial) throw fail('routes.no_carriage', `${loc.id}: nothing here can carry a connection to a location`, { skip: true });
            let answer;
            try {
                answer = await network({ method: 'POST', path: `/api/v1/routes/${enc(route.name)}/open`, retries: 0, idempotencyKey: false,
                    json: { location: loc.id, host: target.host, port: target.port } });
            } catch (e) {
                if (e && e.status && e.status < 500) throw Object.assign(e, { final: true });
                throw Object.assign(e || new Error('Network cannot be reached'), { skip: true });
            }
            // Only a location answer for this very location carries (network.route-open-result@1); wait, direct or
            // another location's credential is no carriage here, and nothing is dialed without a credential.
            if (!answer || answer.mode !== 'location' || typeof answer.credential !== 'string' || !answer.credential
                || (answer.location && answer.location.id !== loc.id)) {
                throw fail('routes.no_credential', `${loc.id}: Network gave no credential for this location${answer && answer.mode ? ` (${answer.mode})` : ''}`, { skip: true });
            }
            carriage = { credential: answer.credential, relay_url: answer.relay_url || null, session_id: answer.session_id || null,
                expires_at: answer.expires_at || null };
            stopIfPaused(route.name);
        }
        const { credential } = carriage;
        const ac = new AbortController(), t0 = now();
        let timer;
        const pending = (loc.id === 'direct' ? direct || dialDirect : dial)({ route: route.name, location: shown(loc), ...target, ...carriage, signal: ac.signal });
        const late = new Promise((_, reject) => { timer = setTimeout(() => { ac.abort(); reject(fail('routes.slow', `${loc.id} did not connect within ${connectTimeoutMs} ms`)); }, connectTimeoutMs); });
        let socket;
        try {
            socket = await Promise.race([pending, late]);
        } catch (e) {
            pending.then((s) => s && s.destroy && s.destroy(), () => {});
            if (e && (e.refused === true || REFUSAL.has(e.status))) {
                refuse(route.name, loc, e.message, credential);
                throw fail('routes.refused', `${route.name}: ${loc.id} was refused (${detailOf(e.message, credential) || 'no reason given'}); the route is paused`, { final: true, cause: e });
            }
            if (e && e.final) throw e;
            broke(route.name, loc, e, credential);
            throw e;
        } finally { clearTimeout(timer); }
        if (paused.has(route.name)) {     // refused while this one connected: the other side said stop, so it carries nothing
            if (socket && socket.destroy) socket.destroy();
            stopIfPaused(route.name);
        }
        const h = stateOf(route.name, loc.id), was = h.state;
        Object.assign(h, { fails: [], level: 0, openUntil: 0, networkUntil: 0, connectMs: now() - t0, lastGood: now() });
        h.state = h.connectMs > slowMs ? 'slow' : 'ok';
        if (h.state !== was) report(route.name, loc.id, h);
        return { socket, location: shown(loc) };
    }

    /** A TCP stream to host:port on the route: { socket, location }. */
    async function open(name, { host: rawHost, port: rawPort, signedIn = false, key = null, exclude = [] } = {}) {
        // A chat relay route (relay.<platform>) is only for a place whose chat OpenVibe may read (openvibe-sdk/platforms).
        const place = /^relay\./.test(String(name)) ? platforms.get(String(name).slice(6)) : null;
        if (place && !place.can.chat_read) throw fail('routes.not_allowed', `${name}: OpenVibe does not read ${place.name} chat`, { final: true });
        const route = { ...(await config(name)), name };
        if (route.enabled === false) throw fail('routes.disabled', `${name} is switched off`);
        if (paused.has(name) || route.paused) throw fail('routes.paused', `${name} is paused: ${(paused.get(name) || route.paused || {}).reason || 'the other side said stop'}`);
        const host = String(rawHost == null ? '' : rawHost).toLowerCase(), port = Number(rawPort);     // as Network takes them
        if (!hostAllowed(route, host, port)) throw fail('routes.not_allowed', `${name} does not allow ${rawHost}:${rawPort}`);
        const t = now();
        const officialOnly = signedIn || route.official_only === true;     // a route that carries tokens or stream keys
        const pool = (route.locations || []).filter((l) => !l.drain && (!officialOnly || official(l))
            && !exclude.includes(l.id) && stateOf(name, l.id).openUntil <= t && stateOf(name, l.id).networkUntil <= t
            && !(l.breaker_until && Date.parse(l.breaker_until) > t));     // Network's breaker, from every site's reports
        let last = null;
        for (const loc of order(route, pool, key)) {
            try { return await attempt(route, loc, { host, port }, { key }); } catch (e) { if (e.final) throw e; last = e; }
        }
        if (route.when_none === 'direct' && !pool.some((l) => l.id === 'direct') && !exclude.includes('direct')) return attempt(route, DIRECT, { host, port }, {});
        throw fail('routes.none', `${name}: no location can carry this now`, { cause: last });
    }

    /** An http.Agent (https.Agent with secure) whose every new connection goes out on the route; TLS stays end to end. */
    function agent(name, { secure = false, signedIn = false, key = null, exclude = [], onLocation = null } = {}) {
        const a = new (secure ? https.Agent : http.Agent)({ keepAlive: false });
        a.createConnection = (o, cb) => {
            const host = o.host || o.hostname, port = Number(o.port) || (secure ? 443 : 80);
            const signed = signedIn || Boolean(o.auth) || signsIn(o.headers);
            open(name, { host, port, signedIn: signed, key, exclude }).then(({ socket, location }) => {
                a.location = location;
                if (onLocation) onLocation(location);
                cb(null, secure ? tls.connect({ socket, servername: o.servername || host, ALPNProtocols: ['http/1.1'] }) : socket);
            }, cb);
        };
        return a;
    }

    /** fetch() on the route: a WHATWG Response; redirects are not followed. A refusal status pauses the route. */
    function fetch(name, input, init = {}) {
        const url = new URL(String(input));
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return Promise.reject(new TypeError(`routes.fetch: ${url.protocol} is not http or https`));
        const headers = new Headers(init.headers);
        const signedIn = init.signedIn === true || signsIn(headers, url);     // signedIn: false cannot unsign a credential
        const method = String(init.method || 'GET').toUpperCase();
        const via = agent(name, { secure: url.protocol === 'https:', signedIn, key: init.key });
        return new Promise((resolve, reject) => {
            const req = (url.protocol === 'https:' ? https : http).request(url, { method, headers: Object.fromEntries(headers), agent: via, signal: init.signal }, (res) => {
                if (REFUSAL.has(res.statusCode)) refuse(name, via.location, `the other side answered ${res.statusCode}`);
                const out = new Headers();
                for (const [k, v] of Object.entries(res.headers)) for (const one of [].concat(v)) out.append(k, one);
                const empty = method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;
                if (empty) res.resume();
                resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage, headers: out }));
            });
            req.on('error', reject);
            req.end(init.body == null ? undefined : (init.body instanceof URLSearchParams ? init.body.toString() : init.body));
        });
    }

    /**
     * A WebSocket that survives its location: WebSocket is a class like `ws` (new WebSocket(url, { agent, headers })).
     * key(data) names a message (for chat, the platform's message id): while two connections are up, a message that
     * arrives on both is delivered once. Emits 'open', 'message' (data, location), 'location' (moved), 'stopped' (err).
     */
    function webSocket(name, url, { WebSocket, key = null, headers, signedIn = false, stickyKey = null, rollMs = null, remember = 5000, options = {} } = {}) {
        if (typeof WebSocket !== 'function') throw new TypeError('routes.webSocket: pass a WebSocket class (for example from ws)');
        const secure = new URL(url).protocol === 'wss:';
        signedIn = signedIn === true || signsIn(headers, new URL(url));
        const conn = new EventEmitter();
        const seen = new Set(), recent = [];
        let current = null, closing = false, timer = null;
        const live = new Set();

        const stop = (err) => {
            closing = true; clearInterval(timer);
            for (const e of live) e.ws.close();
            conn.emit('stopped', err);
        };
        function deliver(data, location) {
            const k = key ? key(data) : null;
            if (k != null) {
                if (seen.has(k)) return;
                seen.add(k); recent.push(k);
                if (recent.length > remember) seen.delete(recent.shift());
            }
            conn.emit('message', data, location);
        }
        function start(exclude) {
            return new Promise((resolve, reject) => {
                const entry = { ws: null, location: null, open: false };
                const via = agent(name, { secure, signedIn, key: stickyKey, exclude, onLocation: (l) => { entry.location = l; } });
                entry.ws = new WebSocket(url, { ...options, headers, agent: via });
                live.add(entry);
                entry.ws.on('open', () => { entry.open = true; resolve(entry); });
                entry.ws.on('message', (data) => deliver(data, entry.location));
                entry.ws.on('unexpected-response', (req, res) => {
                    if (REFUSAL.has(res.statusCode)) refuse(name, entry.location, `the other side answered ${res.statusCode}`);
                    res.resume();
                    if (req && req.destroy) req.destroy();
                    reject(fail(REFUSAL.has(res.statusCode) ? 'routes.refused' : 'routes.failed', `the WebSocket was answered ${res.statusCode}`));
                });
                entry.ws.on('error', (e) => { if (!entry.open) reject(e); });
                entry.ws.on('close', () => {
                    live.delete(entry);
                    if (!entry.open) return reject(fail('routes.failed', 'the WebSocket closed before it opened'));
                    if (entry === current && !closing) {
                        current = null;
                        if (entry.location) broke(name, entry.location, new Error('the connection dropped'));
                        start(entry.location ? [entry.location.id] : []).then(use, stop);
                    }
                });
            });
        }
        function use(entry) {
            if (closing) return entry.ws.close();
            current = entry;
            conn.location = entry.location;
            conn.emit('location', entry.location);
        }

        /** Open the next location, then close the old one after the overlap. Resolves true when it moved. */
        conn.roll = async () => {
            const old = current;
            if (!old || closing) return false;
            let next;
            try { next = await start([old.location.id]); } catch (e) { if (e && e.code === 'routes.refused') stop(e); return false; }
            use(next);
            setTimeout(() => old.ws.close(), overlapMs);
            return true;
        };
        conn.send = (data) => {
            if (!current) throw fail('routes.not_open', `${name}: the WebSocket is not open`);
            current.ws.send(data);
        };
        /** The other side said stop (a ban, a stop message): pause the route and close. */
        conn.refused = (reason) => { refuse(name, current && current.location, reason); stop(fail('routes.refused', `${name}: ${reason}`)); };
        conn.close = () => { closing = true; clearInterval(timer); for (const e of live) e.ws.close(); };

        config(name).then(async (route) => {
            const entry = await start([]);
            use(entry);
            conn.emit('open', entry.location);
            const every = rollMs || (route.strategy === 'rolling' ? (route.roll_minutes || 30) * MIN : 0);
            if (every && !closing) { timer = setInterval(conn.roll, every); timer.unref(); }
        }).catch(stop);
        return conn;
    }

    return {
        open, fetch, agent, webSocket,
        /**
         * Wire Events here: network.route.changed reads the route again (the last known one stays for when Network cannot
         * be reached, unless it was deleted); change paused pauses it here and only change resumed lifts the pause, in revision order.
         * network.route.refused pauses it. Takes an Events envelope ({ event_type, source, payload }, or { event: … }), which counts only when its
         * source is network, or the short { type, data } form. Returns true when the event was used.
         */
        handleEvent(event) {
            const e = event && event.event && event.event.event_type ? event.event : event;
            if (!e) return false;
            let type = e.event_type, data = e.payload;
            const envelope = type != null;
            if (envelope) { if (e.source !== 'network') return false; } else { type = e.type; data = e.data; }
            type = String(type || '').replace(/^network\./, '');
            data = data && typeof data === 'object' ? data : {};
            const name = data.name || data.route || (e.subject && e.subject.type === 'route' && e.subject.id);
            if (!name || typeof name !== 'string') return false;
            if (type === 'route.changed') {
                const change = data.change, revision = Number.isInteger(data.revision) ? data.revision : null;
                // Read the route again, keeping the last known one in case Network cannot be reached then.
                if (change === 'deleted') cache.delete(name); else if (cache.has(name)) cache.get(name).at = -Infinity;
                // Only a resume lifts a pause (the short { type, data } form, which names no change, still does), and a pause
                // pauses here at once, so it holds when Network cannot be reached to read the route again. A late or repeated
                // pause or resume at a revision already handled changes nothing: the route may have been refused again since.
                const resumes = envelope ? change === 'resumed' : (change == null || change === 'resumed');
                if (resumes || change === 'paused') {
                    const last = pauseRevision.get(name);
                    if (revision != null && last != null && revision <= last) return true;
                    if (revision != null) pauseRevision.set(name, revision);
                    if (resumes) paused.delete(name);
                    else if (!paused.has(name)) paused.set(name, { reason: 'Network paused the route', at: now() });
                }
                return true;
            }
            if (type === 'route.refused') { paused.set(name, { reason: data.reason || data.code || 'the other side said stop', at: now() }); return true; }
            return false;
        },
        /** An operator resumed the route. */
        resume(name) { paused.delete(name); },
        /** Each location's state on a route: ok, slow, down or refused, with the breaker. */
        health(name) {
            return [...health.entries()].filter(([k]) => k.startsWith(`${name}\n`)).map(([k, h]) => ({
                location: k.slice(name.length + 1), state: h.state, connect_ms: h.connectMs, failures: h.fails.length,
                open_until: h.openUntil || null, last_good: h.lastGood,
            }));
        },
        paused: (name) => (paused.has(name) ? { ...paused.get(name) } : null),
    };
}

module.exports = { createRoutes };
