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
    // A page URL is fine as input: discovery and search probe at the site ROOT (scheme+host+port),
    // never beneath the page's own path.
    try { return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).origin; }
    catch { throw new OpenVibeError({ code: 'sdk.bad_request', message: 'agent: a valid host or URL is required' }); }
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
        let quoted = false;
        if (value.startsWith('"')) {
            // Shared writes frontmatter strings JSON-encoded: `\"` and friends are escapes, not
            // title characters. Fall back to stripping the quotes when the JSON is malformed.
            quoted = true;
            try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
        } else if (value.startsWith("'") && value.endsWith("'") && value.length > 1) { quoted = true; value = value.slice(1, -1); }
        // Only an UNQUOTED null is JSON null: a real title of "null" (quoted by Shared) survives.
        out[m[1]] = !quoted && value === 'null' ? null : value;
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

/** HTML, XHTML and JSON answers are not Markdown, whatever the status said: refuse them by type. */
function isNotMarkdown(contentType) {
    return /text\/html|application\/xhtml\+xml|application\/json\b|\+json\b/.test(String(contentType || '').toLowerCase());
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
    if (isNotMarkdown(contentType)) throw badResponse(`agent: ${target} answered ${contentType}, not a Markdown twin`, res.status, target);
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

// The companion renderers clip each passage at this many characters, before escaping < and >.
const PASSAGE_MAX = 1000;
// A result heading names an absolute URL or a root-relative path, then an optional `(score: n)`. The renderers write
// the score with toFixed(2), so a heading scored any other way (`(score: 1)`) is passage text, not a result.
const RESULT_HEADING = /^##[ \t]+([A-Za-z][A-Za-z0-9+.-]*:\/\/\S+|\/\S*)(?:[ \t]+\(score:[ \t]*(\d+\.\d{2}|\d+(?:\.\d+)?e\+\d+)\))?[ \t]*$/;
const SEPARATOR = /^---[ \t]*$/;
const WEB_HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?)$/;

const isBlank = (line) => line === undefined || line.trim() === '';

/** A CommonMark fence opener (up to three spaces, then three or more backticks or tildes), or null. */
function fenceOpener(line) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m || (m[1][0] === '`' && m[2].includes('`'))) return null;
    return { char: m[1][0], size: m[1].length };
}

/** Only a run of the same character, at least as long, with nothing after it, closes a fence. */
function closesFence(fence, line) {
    const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    return Boolean(m && m[1][0] === fence.char && m[1].length >= fence.size);
}

/**
 * The shortest and longest passage the renderer could have been given for these lines. It writes < and > as
 * entities but leaves a literal `&lt;` as it is, so each entity stood for one character or for four.
 */
function sourceLengths(lines) {
    const text = lines.join('\n');
    return { min: text.replace(/&lt;|&gt;/g, '<').length, max: text.length };
}

/** A heading's target as a web URL, or null when it is a placeholder or not http(s). */
function resultUrl(head, origin) {
    let url;
    try { url = new URL(head, origin); } catch { return null; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return WEB_HOST.test(url.hostname) ? url : null;
}

/**
 * Parse a /.well-known/search Markdown answer. The companion renderers (OpenVibe.Shared, OpenVibe.Network and
 * OpenVibe.Search) write, after the `# Search results` header, one block per result:
 *
 *     ## <URL or /path>[ (score: n)]
 *     <blank>  [**title**  <blank>]  [passage  <blank>]
 *     ---
 *     <blank>
 *
 * Passages are free text, clipped at 1,000 characters, and may carry their own headings, URL headings, separators
 * and fences. So a result heading counts only where the layout puts one: the first heading line after the header,
 * then only after a blank line, a `---` separator and a blank line, followed by a blank line, with no score or a
 * two-decimal one. A `---` straight under a text line (a thematic rule under a heading, a setext underline) or a
 * heading scored `(score: 1)` is passage text. A fence opened in a passage hides a heading only when the same fence
 * closes within the 1,000 characters that passage could hold, and the passage before the heading cannot have been
 * clipped: when its source could have been exactly 1,000 characters (each `&lt;`/`&gt;` read as `<` or as literal
 * text), the clip may have cut the fence open, and the fence ends with its passage. A heading whose target is not a
 * web URL (a documentation placeholder such as https://<host>/docs) still ends the result before it, but is dropped
 * instead of thrown. Text that repeats the whole layout (blank, `---`, blank, a scoreless or two-decimal URL heading,
 * blank) outside a fence is byte for byte a sibling result and reads as one: only the renderers can mark it apart.
 */
function parseSearchMarkdown(text, origin) {
    const lines = String(text).split(/\r\n|\r|\n/);
    // Every renderer block ends `<blank>`, `---`, `<blank>`: the line before the separator is always blank.
    const atHeading = (i, first) => RESULT_HEADING.test(lines[i]) && isBlank(lines[i + 1])
        && (first ? i === 0 || isBlank(lines[i - 1]) : i >= 3 && isBlank(lines[i - 1]) && SEPARATOR.test(lines[i - 2]) && isBlank(lines[i - 3]));
    const passageStartOf = (i) => {
        let j = i + 1;
        while (j < lines.length && isBlank(lines[j])) j++;
        if (/^\*\*.*\*\*$/.test(lines[j] || '') && isBlank(lines[j + 1])) for (j++; j < lines.length && isBlank(lines[j]); j++);
        return j;
    };
    const closedWithinPassage = (fence, from, at) => {
        for (let j = at + 1; j < lines.length; j++) {
            if (closesFence(fence, lines[j])) return sourceLengths(lines.slice(from, j + 1)).min <= PASSAGE_MAX;
        }
        return false;
    };
    // The passage before a heading at `at` (it ends before the blank, `---`, blank) could be one the clip cut.
    const mayBeClipped = (from, at) => {
        const { min, max } = sourceLengths(lines.slice(from, Math.max(from, at - 3)));
        return min <= PASSAGE_MAX && max >= PASSAGE_MAX;
    };
    const starts = [];
    let fence = null;
    let passageStart = 0;
    for (let i = 0; i < lines.length; i++) {
        if (atHeading(i, starts.length === 0) && !(fence && closedWithinPassage(fence, passageStart, i) && !mayBeClipped(passageStart, i))) {
            starts.push(i);
            fence = null;
            passageStart = passageStartOf(i);
            continue;
        }
        if (!starts.length) continue;
        if (fence) { if (closesFence(fence, lines[i])) fence = null; } else fence = fenceOpener(lines[i]);
    }
    const results = [];
    starts.forEach((start, k) => {
        const [, head, score] = RESULT_HEADING.exec(lines[start]);
        const url = resultUrl(head, origin);
        if (!url) return;
        const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
        const passage = lines.slice(start + 1, end).join('\n').replace(/\n---\s*$/, '').trim();
        results.push({ path: url.pathname + url.search, url: url.href, score: score != null ? Number(score) : null, passage });
    });
    return results;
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
    if (isNotMarkdown(res.headers.get('content-type'))) throw badResponse(`agent: ${origin} answered ${res.headers.get('content-type')}, not Markdown search results`, res.status, url);
    const results = parseSearchMarkdown(await readTextOrThrow(res, url), origin);
    return { host: origin, query, indexed: true, results, retryAfter: null };
}

module.exports = { discover, fetchTwin, searchSite };
