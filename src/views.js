'use strict';

/**
 * openvibe-sdk/views — OpenVibe.Media's view store and OpenVibe.Report's views, for Node and the browser.
 *
 * Two counts (12-16, the owner: "two viewer counts kinda like YouTube … Only show real view counts to the creators
 * and admins"): `views` is the public number (an impression, preview, open, play or replay, or a bot); `real` (people,
 * watched, engaged, completed, watch time, by site) is the creator's, an admin's or a first-party service's.
 *
 * The module exports track, counts, aggregate, retention and report:
 *   await track(events, { token, session });                   POST /api/v1/views (splits 20 at a time)
 *   await counts(refs, { token, real: true });                 GET  /api/v1/views/counts?refs=… (splits 50 at a time)
 *   await aggregate({ scope: 'creator', id, days: 7, real: true, token });   GET /api/v1/views/aggregate
 *   await retention({ service, kind, id }, { token });        GET  /api/v1/views/retention
 *   await report.me({ token, days: 30 });                      GET  /api/v1/views/me on OpenVibe.Report
 *
 * A server or a community app reporting views of its own items puts its app id in `ref.service` (for example
 * `community`; `service` in the options fills it in when a ref leaves it out). A signed-in viewer sends their Network
 * token as `token`; a signed-out viewer's page keeps a random `session` id (8–128 characters of letters, digits,
 * `. _ ~ -`) and sends it with its events. `fetchImpl` (default globalThis.fetch) lets a server or a test pass its own
 * fetch. Browser-safe: no Node modules.
 *
 * createViewsClient(client) (an openvibe-sdk/core client, also attached as client.views) runs the same calls over the
 * core transport and the client's Media origin: record() posts up to 20 events, counts(ref, { real }) reads one item's counts,
 * aggregate(options) and retention(ref) read the same routes as the standalone functions.
 */
const { OpenVibeError } = require('./core/errors');

const MEDIA_URL = 'https://openvibe.media';
const REPORT_URL = 'https://openvibe.report';
const MAX_BATCH = 20;
const COUNTS_BATCH = 50;
const DAYS = [7, 30, 90];
const HOWS = ['impression', 'preview', 'open', 'watch', 'live', 'chat', 'bot'];
const SERVICE_RE = /^[a-z][a-z0-9-]{1,39}$/;
const KIND_RE = /^[a-z][a-z0-9_]{1,39}$/;
const SESSION_RE = /^[A-Za-z0-9._~-]{8,128}$/;
const AGENT_RE = /^[A-Za-z0-9 ._-]{1,40}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function refOf(ref) {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw new TypeError('views: ref must be { service, kind, id }');
    const service = String(ref.service || '');
    const kind = String(ref.kind || '');
    const id = ref.id == null ? '' : String(ref.id);
    if (!SERVICE_RE.test(service)) throw new TypeError('views: ref.service is a service id (media, live, network…)');
    if (!KIND_RE.test(kind)) throw new TypeError('views: ref.kind is an item type (vod, clip, recording, stream…)');
    if (!id || id.length > 200) throw new TypeError('views: ref.id is 1–200 characters');
    const out = { service, kind, id };
    if (ref.site != null) {
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(String(ref.site))) throw new TypeError('views: ref.site is a site id');
        out.site = String(ref.site);
    }
    if (ref.creator != null) {
        if (String(ref.creator).length > 200) throw new TypeError('views: ref.creator is at most 200 characters');
        out.creator = String(ref.creator);
    }
    return out;
}

function eventOf(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw new TypeError('views.track: each event is an object');
    const how = String(event.how || '');
    if (!HOWS.includes(how)) throw new TypeError(`views.track: how is ${HOWS.join(', ')}`);
    const seconds = Number(event.seconds);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) throw new TypeError('views.track: seconds is 0–86400');
    const out = { ref: refOf(event.ref), how, seconds };
    if (event.start === true) out.start = true;
    if (event.of_seconds != null) {
        const of = Number(event.of_seconds);
        if (!Number.isFinite(of) || of <= 0 || of > 86400) throw new TypeError('views.track: of_seconds is 1–86400');
        out.of_seconds = of;
    }
    if (event.agent != null) {
        const agent = String(event.agent);
        if (!AGENT_RE.test(agent)) throw new TypeError('views.track: agent is 1–40 letters, digits, space, . _ or -');
        out.agent = agent;
    }
    if (event.session != null) {
        if (!SESSION_RE.test(String(event.session))) throw new TypeError('views.track: session is 8–128 letters, digits, . _ ~ or -');
        out.session = String(event.session);
    }
    if (event.subject != null) {
        if (!SUBJECT_RE.test(String(event.subject))) throw new TypeError('views.track: subject is a person subject (usr_…)');
        out.subject = String(event.subject);
    }
    return out;
}

const trimSlash = (s) => String(s || '').replace(/\/+$/, '');

async function bearer(token) {
    const t = typeof token === 'function' ? await token() : token;
    return t ? String(t) : null;
}

async function requestJson({ fetchImpl = globalThis.fetch, url, method = 'GET', token, body, signal }) {
    if (typeof fetchImpl !== 'function') throw new TypeError('views: no fetch available; pass fetchImpl');
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const t = await bearer(token);
    if (t) headers.Authorization = `Bearer ${t}`;
    let res;
    try {
        res = await fetchImpl(url, {
            method, headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            ...(signal ? { signal } : {}),
        });
    } catch (err) {
        if (err && (err.name === 'AbortError' || err.code === 20)) {
            throw new OpenVibeError({ code: 'sdk.aborted', message: `${method} ${url}: aborted`, cause: err });
        }
        throw new OpenVibeError({ code: 'sdk.network_error', message: `${method} ${url.split('?')[0]}: ${err && err.message ? err.message : 'network error'}`, cause: err });
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw OpenVibeError.fromResponse({ status: res.status, body: data, method, url });
    if (data == null || typeof data !== 'object') {
        throw new OpenVibeError({ code: 'sdk.bad_response', status: res.status, message: `${method} ${url.split('?')[0]}: bad response` });
    }
    return data;
}

/**
 * Record view events at POST /api/v1/views. Up to 20 events a call; more are split in order into calls of 20 and the
 * answers' `results` are joined. `session` is the default session for events that carry none; `service` fills in
 * `ref.service` when a ref leaves it out. `token` is the signed-in person's (or a service's) Network token.
 */
async function track(events, { token, session, fetchImpl = globalThis.fetch, baseUrl = MEDIA_URL, service, signal } = {}) {
    const list = Array.isArray(events) ? events : [events];
    if (!list.length) throw new TypeError('views.track: send at least one event');
    if (session != null && !SESSION_RE.test(String(session))) throw new TypeError('views.track: session is 8–128 letters, digits, . _ ~ or -');
    const normalized = list.map((raw) => {
        const input = service && raw && typeof raw === 'object' && raw.ref && !raw.ref.service
            ? { ...raw, ref: { ...raw.ref, service } } : raw;
        const ev = eventOf(input);
        if (!ev.session && session != null) ev.session = String(session);
        return ev;
    });
    const base = trimSlash(baseUrl || MEDIA_URL);
    const results = [];
    for (let i = 0; i < normalized.length; i += MAX_BATCH) {
        const answer = await requestJson({
            fetchImpl, url: `${base}/api/v1/views`, method: 'POST', token, signal,
            body: { events: normalized.slice(i, i + MAX_BATCH) },
        });
        if (Array.isArray(answer.results)) results.push(...answer.results);
    }
    return { results };
}

/**
 * Read counts at GET /api/v1/views/counts?refs=<JSON>. One ref or an array; more than 50 are split into calls of 50
 * and their `counts` joined. With `real: true` and a token (the creator's, an admin's or a service token) each count
 * carries `real` as well as the public `views`.
 */
async function counts(refs, { token, real = false, fetchImpl = globalThis.fetch, baseUrl = MEDIA_URL, signal } = {}) {
    const list = (Array.isArray(refs) ? refs : [refs]).map(refOf);
    if (!list.length) return { counts: {} };
    const base = trimSlash(baseUrl || MEDIA_URL);
    const out = {};
    for (let i = 0; i < list.length; i += COUNTS_BATCH) {
        const q = new URLSearchParams();
        q.set('refs', JSON.stringify(list.slice(i, i + COUNTS_BATCH)));
        if (real) q.set('real', '1');
        const answer = await requestJson({ fetchImpl, url: `${base}/api/v1/views/counts?${q.toString()}`, token, signal });
        if (answer.counts && typeof answer.counts === 'object') Object.assign(out, answer.counts);
    }
    return { counts: out };
}

/**
 * Read Media's aggregate at GET /api/v1/views/aggregate: per item, creator or site over `days`, with `real: true`
 * and a token (a service, an admin, or the creator for their own scope) for the real numbers. `creator`, `service`,
 * `kind`, `item_id`, `limit`, `offset_days`, `by_day`, `by_agent`, `by_hour`, `by_kind` and `people` are Media's aggregate filters
 * (`by_agent`: which crawlers looked, `bots: [{ agent, views }]`; `by_hour`: the last 48 UTC hours, `hours`; `by_kind`:
 * views by service and kind, `by_kind: [{ service, kind, views, …real }]`; `people`: new vs returning people for the
 * window, `people`, real answers only for one item or one creator).
 */
function aggregateQuery(options = {}) {
    const { scope, id, days, real = false, creator, service, kind, item_id, limit, offset_days, by_day = false, by_agent = false,
        by_hour = false, by_kind = false, people = false } = options;
    const s = scope == null ? 'item' : String(scope);
    if (!['item', 'creator', 'site'].includes(s)) throw new TypeError('views.aggregate: scope is item, creator or site');
    const q = new URLSearchParams();
    q.set('scope', s);
    if (id != null && id !== '') q.set('id', String(id));
    if (days != null) {
        const d = Number(days);
        if (!Number.isInteger(d) || d < 1 || d > 365) throw new TypeError('views.aggregate: days is 1–365');
        q.set('days', String(d));
    }
    if (real) q.set('real', '1');
    if (creator != null && creator !== '') q.set('creator', String(creator));
    if (service != null && service !== '') q.set('service', String(service));
    if (kind != null && kind !== '') q.set('kind', String(kind));
    if (item_id != null && item_id !== '') q.set('item_id', String(item_id));
    if (limit != null) {
        const n = Number(limit);
        if (!Number.isInteger(n) || n < 1 || n > 500) throw new TypeError('views.aggregate: limit is 1–500');
        q.set('limit', String(n));
    }
    if (offset_days != null) {
        const n = Number(offset_days);
        if (!Number.isInteger(n) || n < 0) throw new TypeError('views.aggregate: offset_days is 0 or more');
        q.set('offset_days', String(n));
    }
    if (by_day) q.set('by_day', '1');
    if (by_agent) q.set('by_agent', '1');
    if (by_hour) q.set('by_hour', '1');
    if (by_kind) q.set('by_kind', '1');
    if (people) q.set('people', '1');
    return q;
}

async function aggregate(options = {}) {
    const q = aggregateQuery(options);
    const { token, fetchImpl = globalThis.fetch, baseUrl = MEDIA_URL, signal } = options;
    const base = trimSlash(baseUrl || MEDIA_URL);
    return await requestJson({ fetchImpl, url: `${base}/api/v1/views/aggregate?${q.toString()}`, token, signal });
}

/**
 * Read one item's watch-through curve at GET /api/v1/views/retention: 20 mutually exclusive 5 % buckets, each the
 * people whose furthest point fell in that span of the item (not cumulative). A creator's own token, an admin's or
 * a first-party service token is required; Media answers 403 to anyone else (an OpenVibeError with the problem code).
 */
async function retention(ref, { token, fetchImpl = globalThis.fetch, baseUrl = MEDIA_URL, signal } = {}) {
    const r = refOf(ref);
    const q = new URLSearchParams();
    q.set('service', r.service); q.set('kind', r.kind); q.set('id', r.id);
    const base = trimSlash(baseUrl || MEDIA_URL);
    return await requestJson({ fetchImpl, url: `${base}/api/v1/views/retention?${q.toString()}`, token, signal });
}

/** OpenVibe.Report's views routes: `report.me({ token, days })` reads the signed-in creator's own numbers. */
const report = {
    async me({ token, days, fetchImpl = globalThis.fetch, baseUrl = REPORT_URL, signal } = {}) {
        const q = new URLSearchParams();
        if (days != null) {
            const d = Number(days);
            if (!DAYS.includes(d)) throw new TypeError(`views.report.me: days is one of ${DAYS.join(', ')}`);
            q.set('days', String(d));
        }
        const base = trimSlash(baseUrl || REPORT_URL);
        const suffix = q.toString() ? `?${q.toString()}` : '';
        return await requestJson({ fetchImpl, url: `${base}/api/v1/views/me${suffix}`, token, signal });
    },
};

/**
 * The views client over an openvibe-sdk/core client. With no `baseUrl` each call goes to the client's own Media
 * origin (`baseUrls.media`, else discovery), so a staging, local or self-hosted client never sends its token to
 * production Media; an explicit `baseUrl` still wins for existing callers.
 */
function createViewsClient(client, { baseUrl } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createViewsClient: pass an openvibe-sdk/core client');
    const base = baseUrl ? trimSlash(baseUrl) : undefined;
    return {
        /**
         * Record one event or up to 20 at once. → { results: [{ accepted, counted, engaged, public, reason? }] }
         * `session` is required by the service for a signed-out viewer; a signed-in viewer sends their token instead.
         */
        record(events, { signal } = {}) {
            const list = Array.isArray(events) ? events : [events];
            if (!list.length) throw new TypeError('views.record: send at least one event');
            if (list.length > MAX_BATCH) throw new TypeError(`views.record: at most ${MAX_BATCH} events in one call`);
            return client.json({
                baseUrl: base, path: '/api/v1/views', method: 'POST',
                json: { events: list.map(eventOf) }, signal, service: 'media',
            });
        },
        /**
         * One item's counts: the public views and live peak. With `real: true` it asks for `counts.real` too (people,
         * watched, engaged…), which Media answers for this client's token when it is the creator's, an admin's or a
         * first-party service's (Media's rules); anyone else still gets the public numbers.
         */
        counts(ref, { real = false, signal } = {}) {
            const r = refOf(ref);
            const query = { service: r.service, kind: r.kind, id: r.id };
            if (real) query.real = '1';
            return client.json({
                baseUrl: base, path: '/api/v1/views/counts',
                query, signal, service: 'media',
            });
        },
        /** The same aggregate read as the standalone `aggregate()`, over this client's transport. */
        aggregate(options = {}) {
            const q = aggregateQuery(options);
            const { signal, timeoutMs, deadlineMs } = options || {};
            return client.json({
                baseUrl: base, path: '/api/v1/views/aggregate',
                query: Object.fromEntries(q), signal, timeoutMs, deadlineMs, service: 'media',
            });
        },
        /** One item's watch-through curve (20 buckets), over this client's transport. */
        retention(ref, { signal } = {}) {
            const r = refOf(ref);
            return client.json({
                baseUrl: base, path: '/api/v1/views/retention',
                query: { service: r.service, kind: r.kind, id: r.id }, signal, service: 'media',
            });
        },
    };
}

module.exports = {
    createViewsClient, track, counts, aggregate, retention, report,
    refOf, eventOf, MEDIA_URL, REPORT_URL, MAX_BATCH, COUNTS_BATCH, DAYS, HOWS,
};
