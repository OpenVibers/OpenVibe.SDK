'use strict';
/**
 * openvibe-sdk/agent: talk to a site's agent surfaces (plan-agent-web items 17 + §8) — discovery of what
 * a host really serves, its Markdown twins with the Content-Signal/token accounting parsed, and its
 * well-known search. Browser-safe core (fetch only; inject one with `fetch` in options): the server
 * signer of item 11 layers on later, nothing here needs it.
 *
 *   const { discover, fetchTwin, searchSite } = require the SDK's "agent" subpath;
 *   const found = await discover('openvibe.network');        // { host, manifest, catalog, mcp, searchEndpoint }
 *   const twin = await fetchTwin('https://openvibe.network/guide.md');
 *   const hits = await searchSite('openvibe.network', 'robots');
 *
 * Discovery never invents: a relation/file a host does not serve comes back null (a dead host
 * discovers as all-null, not an exception). fetchTwin and searchSite are explicit calls, so their
 * failures throw the SDK's one error type (err.code / err.status).
 */
const { OpenVibeError } = require('./core/errors');

function originOf(host) {
    const s = String(host || '').trim();
    if (!s) throw new OpenVibeError({ code: 'sdk.bad_request', message: 'agent: a host is required' });
    return (/^https?:\/\//i.test(s) ? s : `https://${s}`).replace(/\/+$/, '');
}

function fetchImplOf(options) {
    const f = (options && options.fetch) || globalThis.fetch;
    if (typeof f !== 'function') throw new OpenVibeError({ code: 'sdk.bad_request', message: 'agent: no fetch implementation available' });
    return f;
}

async function readBody(res) {
    const text = await res.text();
    try { return JSON.parse(text); } catch { return text; }
}

/** readBody that never throws raw: an interrupted error body still yields a typed HTTP error. */
async function readBodySafe(res) {
    try { return await readBody(res); } catch { return ''; }
}

/**
 * JSON at `url`, or null when the host does not serve it. Discovery is best-effort per card: a 404,
 * an unreachable host, an interrupted body, or an ordinary HTML fallback page (200 text/html, which
 * JSON.parse rejects) all read as "this card is absent" — never as losing the sibling cards that
 * did parse. A real HTTP error status still throws the typed error: the host answered, badly.
 */
async function getJsonOrNull(fetchImpl, url, options, accept) {
    let res;
    try {
        res = await fetchImpl(url, { headers: { Accept: accept, ...((options && options.headers) || {}) }, signal: options && options.signal });
    } catch { return null; }
    if (res.status === 404) return null;
    if (!res.ok) throw OpenVibeError.fromResponse({ status: res.status, body: await readBodySafe(res), method: 'GET', url });
    let text;
    try { text = await res.text(); } catch { return null; }
    try { return JSON.parse(text); } catch { return null; }
}

/** The search endpoint a host actually advertises (manifest field or catalog `search` relation), or null. */
function searchEndpointOf(origin, manifest, catalog) {
    const candidates = [];
    if (manifest && typeof manifest.search === 'string') candidates.push(manifest.search);
    if (manifest && manifest.search && typeof manifest.search === 'object') candidates.push(manifest.search.url || manifest.search.endpoint);
    const linkset = catalog && Array.isArray(catalog.linkset) ? catalog.linkset : [];
    for (const entry of linkset) {
        const links = entry && entry.search;
        if (Array.isArray(links)) for (const link of links) candidates.push(link && link.href);
    }
    for (const candidate of candidates) {
        if (!candidate) continue;
        try { return new URL(candidate, origin).href; } catch { /* keep looking */ }
    }
    return null;
}

async function discover(host, options = {}) {
    const origin = originOf(host);
    const fetchImpl = fetchImplOf(options);
    const [manifest, catalog, mcp] = await Promise.all([
        getJsonOrNull(fetchImpl, `${origin}/.well-known/agent.json`, options, 'application/json'),
        // RFC 9727 catalogs negotiate on media type: ask for the linkset type first.
        getJsonOrNull(fetchImpl, `${origin}/.well-known/api-catalog`, options, 'application/linkset+json, application/json;q=0.8'),
        getJsonOrNull(fetchImpl, `${origin}/.well-known/mcp.json`, options, 'application/json'),
    ]);
    return { host: origin, manifest, catalog, mcp, searchEndpoint: searchEndpointOf(origin, manifest, catalog) };
}

function parseFrontmatter(markdown) {
    const out = {};
    // Twins may ride on CRLF line endings; parse on LF-normalized text (the body returned to the
    // caller stays byte-identical to what the host served).
    const text = String(markdown || '').replace(/\r\n/g, '\n');
    if (!text.startsWith('---\n')) return out;
    const end = text.indexOf('\n---\n', 4);
    if (end === -1) return out;
    for (const line of text.slice(4, end).split('\n')) {
        const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (!m) continue;
        let value = m[2].trim();
        if (value.startsWith('"')) {
            // Shared writes frontmatter strings JSON-encoded: `\"` and friends are escapes, not
            // title characters. Fall back to stripping the quotes when the JSON is malformed.
            try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
        } else if (value.startsWith("'") && value.endsWith("'") && value.length > 1) value = value.slice(1, -1);
        out[m[1]] = value === 'null' ? null : value;
    }
    return out;
}

function tokenCount(value) {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : (typeof value === 'number' ? value : NaN);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function badResponse(message, status, url) {
    return new OpenVibeError({ code: 'sdk.bad_response', message, status, method: 'GET', url });
}

async function readTextOrThrow(res, url) {
    try { return await res.text(); }
    catch (e) { throw new OpenVibeError({ code: 'sdk.network_error', message: `agent: reading ${url} failed: ${e && e.message}`, cause: e, method: 'GET', url }); }
}

async function fetchTwin(url, options = {}) {
    const fetchImpl = fetchImplOf(options);
    const target = String(url || '');
    if (!target) throw new OpenVibeError({ code: 'sdk.bad_request', message: 'agent: a twin URL is required' });
    const headers = { Accept: 'text/markdown, text/plain;q=0.9', ...((options && options.headers) || {}) };
    if (options.etag) headers['If-None-Match'] = options.etag;
    let res;
    try {
        res = await fetchImpl(target, { headers, signal: options.signal });
    } catch (e) {
        throw new OpenVibeError({ code: 'sdk.network_error', message: `agent: fetching ${target} failed: ${e && e.message}`, cause: e, method: 'GET', url: target });
    }
    if (res.status === 304) return { url: target, notModified: true, etag: res.headers.get('etag') || options.etag || null, markdown: null, title: null, canonical: null, updated: null, signal: null, tokens: null, contentType: res.headers.get('content-type') };
    if (!res.ok) throw OpenVibeError.fromResponse({ status: res.status, body: await readBodySafe(res), method: 'GET', url: target });
    const contentType = res.headers.get('content-type') || '';
    if (/text\/html/i.test(contentType)) throw badResponse(`agent: ${target} answered HTML, not a Markdown twin`, res.status, target);
    const markdown = await readTextOrThrow(res, target);
    const fm = parseFrontmatter(markdown);
    return {
        url: target,
        notModified: false,
        markdown,
        title: fm.title || null,
        canonical: fm.canonical || null,
        updated: fm.updated || null,
        signal: res.headers.get('content-signal') || fm.signal || null,
        tokens: tokenCount(res.headers.get('x-markdown-tokens')) ?? tokenCount(fm.tokens),
        etag: res.headers.get('etag'),
        contentType: res.headers.get('content-type'),
    };
}

async function searchSite(host, q, options = {}) {
    const origin = originOf(host);
    const fetchImpl = fetchImplOf(options);
    const query = String(q || '');
    const url = `${origin}/.well-known/search?q=${encodeURIComponent(query)}${options.limit ? `&limit=${encodeURIComponent(options.limit)}` : ''}`;
    let res;
    try {
        res = await fetchImpl(url, { headers: { Accept: 'text/markdown', ...((options && options.headers) || {}) }, signal: options.signal });
    } catch (e) {
        throw new OpenVibeError({ code: 'sdk.network_error', message: `agent: searching ${origin} failed: ${e && e.message}`, cause: e, method: 'GET', url });
    }
    if (res.status === 503) {
        const retryAfter = Number(res.headers.get('retry-after'));
        return { host: origin, query, indexed: false, results: [], retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null };
    }
    if (!res.ok) throw OpenVibeError.fromResponse({ status: res.status, body: await readBodySafe(res), method: 'GET', url });
    if (/text\/html/i.test(res.headers.get('content-type') || '')) throw badResponse(`agent: ${origin} answered HTML, not Markdown search results`, res.status, url);
    const text = await readTextOrThrow(res, url);
    // Result headings are site paths (`## /guide (score: 0.95)`): only those start a new result.
    // An ordinary `## Heading` inside a passage stays part of that passage.
    const HEADING = /^##\s+(\/\S*)(?:\s+\(score:\s*([0-9.]+)\))?[ \t]*$/gm;
    const hits = [...text.matchAll(HEADING)];
    const results = hits.map((h, i) => {
        const start = h.index + h[0].length;
        const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
        const passage = text.slice(start, end).replace(/^\s*\n/, '').replace(/\n---\s*$/, '').trim();
        return { path: h[1], url: new URL(h[1], origin).href, score: h[2] != null ? Number(h[2]) : null, passage };
    });
    return { host: origin, query, indexed: true, results, retryAfter: null };
}

module.exports = { discover, fetchTwin, searchSite };
