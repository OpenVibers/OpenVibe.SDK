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

/** JSON at `url`, or null when the host does not serve it (404) or cannot be reached (discovery is best-effort). */
async function getJsonOrNull(fetchImpl, url, options) {
    let res;
    try {
        res = await fetchImpl(url, { headers: { Accept: 'application/json', ...((options && options.headers) || {}) }, signal: options && options.signal });
    } catch { return null; }
    if (res.status === 404) return null;
    if (!res.ok) throw OpenVibeError.fromResponse({ status: res.status, body: await readBody(res), method: 'GET', url });
    return res.json();
}

async function discover(host, options = {}) {
    const origin = originOf(host);
    const fetchImpl = fetchImplOf(options);
    const [manifest, catalog, mcp] = await Promise.all([
        getJsonOrNull(fetchImpl, `${origin}/.well-known/agent.json`, options),
        getJsonOrNull(fetchImpl, `${origin}/.well-known/api-catalog`, options),
        getJsonOrNull(fetchImpl, `${origin}/.well-known/mcp.json`, options),
    ]);
    return { host: origin, manifest, catalog, mcp, searchEndpoint: `${origin}/.well-known/search` };
}

function parseFrontmatter(markdown) {
    const out = {};
    const text = String(markdown || '');
    if (!text.startsWith('---\n')) return out;
    const end = text.indexOf('\n---\n', 4);
    if (end === -1) return out;
    for (const line of text.slice(4, end).split('\n')) {
        const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (!m) continue;
        let value = m[2].trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
        out[m[1]] = value;
    }
    return out;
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
    if (!res.ok) throw OpenVibeError.fromResponse({ status: res.status, body: await readBody(res), method: 'GET', url: target });
    const markdown = await res.text();
    const fm = parseFrontmatter(markdown);
    const headerTokens = Number(res.headers.get('x-markdown-tokens'));
    return {
        url: target,
        notModified: false,
        markdown,
        title: fm.title || null,
        canonical: fm.canonical || null,
        updated: fm.updated || null,
        signal: res.headers.get('content-signal') || fm.signal || null,
        tokens: Number.isFinite(headerTokens) && res.headers.get('x-markdown-tokens') ? headerTokens : (fm.tokens != null && fm.tokens !== '' ? Number(fm.tokens) : null),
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
    if (!res.ok) throw OpenVibeError.fromResponse({ status: res.status, body: await readBody(res), method: 'GET', url });
    const text = await res.text();
    const results = [];
    for (const chunk of text.split(/^##\s+/m).slice(1)) {
        const nl = chunk.indexOf('\n');
        const head = (nl === -1 ? chunk : chunk.slice(0, nl)).trim();
        const m = /^(\S+)(?:\s+\(score:\s*([0-9.]+)\))?$/.exec(head);
        if (!m) continue;
        const passage = (nl === -1 ? '' : chunk.slice(nl + 1)).replace(/\n---\s*$/, '').trim();
        results.push({ path: m[1], url: new URL(m[1], origin).href, score: m[2] != null ? Number(m[2]) : null, passage });
    }
    return { host: origin, query, indexed: true, results };
}

module.exports = { discover, fetchTwin, searchSite };
