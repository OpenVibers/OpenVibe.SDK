'use strict';
/**
 * Route walker for security fixtures: crawlRoutes(app, { identities, fixtures, secrets, writes }).
 *
 * Lists every mounted route x method of an Express 4 app (nested routers, mount prefixes, router.all,
 * wrapped handlers, path/mount arrays and RegExp paths), expands its parameters with `fixtures`, asks
 * every concrete cell as every identity, and reports what happened in every cell:
 *
 *   answered   complete HTTP response (including any HTTP refusal status) was read; redirects are
 *              never followed (Location is checked and reported); SSE bodies are read only up to
 *              streamLimitBytes / streamLimitMs and then closed.
 *   refused    the request failed before any HTTP response (connection refused/reset).
 *   timed_out  no complete response/body arrived before timeoutMs (or an SSE stream yielded no bytes).
 *   unreadable headers arrived but the body was cut short, failed, or was a redirect without a valid
 *              Location.
 *   missed     the cell was not actually asked (commonly a route parameter has no fixture value);
 *              report.ok is false and failures names every such cell. `report.assert()` throws.
 *
 * Secret values are only ever scanned in memory; a cell reports leaked secret names and where they
 * were seen, never the values. This module uses only Node builtins and does not import Express.
 */
const http = require('node:http');
const { URL } = require('node:url');

const STANDARD_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_STREAM_BYTES = 64 * 1024;
const DEFAULT_STREAM_MS = 250;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function flattenPaths(value, out = []) {
    if (Array.isArray(value)) for (const item of value) flattenPaths(item, out);
    else if (value !== undefined && value !== null) out.push(value);
    return out;
}

function joinPath(prefix, routePath) {
    let p = String(routePath == null ? '' : routePath);
    if (!p) p = '/';
    const base = String(prefix || '');
    if (!base || base === '/') return p.startsWith('/') ? p : `/${p}`;
    const left = base.endsWith('/') ? base.slice(0, -1) : base;
    return `${left}${p.startsWith('/') ? p : `/${p}`}`;
}

function splitTopLevelAlternatives(source) {
    const out = [];
    let start = 0, depth = 0, inClass = false;
    for (let i = 0; i < source.length; i++) {
        const c = source[i];
        if (c === '\\') { i++; continue; }
        if (inClass) { if (c === ']') inClass = false; continue; }
        if (c === '[') { inClass = true; continue; }
        if (c === '(') depth++;
        else if (c === ')') depth = Math.max(0, depth - 1);
        else if (c === '|' && depth === 0) { out.push(source.slice(start, i)); start = i + 1; }
    }
    out.push(source.slice(start));
    return out;
}

/** A concrete matching path for a RegExp route or mount: common patterns become a real URL path. */
function sampleFromRegexp(input) {
    const source = input instanceof RegExp ? input.source : String(input || '');
    const flags = input instanceof RegExp ? input.flags.replace(/[gy]/g, '') : '';
    let i = 0;

    function readQuantifier() {
        const c = source[i];
        if (c === '*') { i++; if (source[i] === '?') i++; return { min: 0 }; }
        if (c === '+') { i++; if (source[i] === '?') i++; return { min: 1 }; }
        if (c === '?') { i++; if (source[i] === '?') i++; return { min: 0 }; }
        if (c === '{') {
            const m = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(i));
            if (!m) return null;
            i += m[0].length;
            if (source[i] === '?') i++;
            return { min: Number(m[1]) };
        }
        return null;
    }

    function escapeSample(ch) {
        if (ch === 'd') return '1';
        if (ch === 'D') return 'a';
        if (ch === 'w') return 'a';
        if (ch === 'W') return '-';
        if (ch === 's') return '';
        if (ch === 'S') return 'a';
        if (ch === 'n') return '\n';
        if (ch === 'r') return '\r';
        if (ch === 't') return '\t';
        if (ch === 'b' || ch === 'B') return '';
        if (ch === 'x') {
            const h = /^[0-9a-fA-F]{2}/.exec(source.slice(i));
            if (h) { i += 2; return String.fromCharCode(parseInt(h[0], 16)); }
        }
        if (ch === 'u') {
            const h = /^[0-9a-fA-F]{4}/.exec(source.slice(i));
            if (h) { i += 4; return String.fromCharCode(parseInt(h[0], 16)); }
        }
        if (/[0-9]/.test(ch)) return 'x';
        return ch;
    }

    function parseClass() {
        i++;   // [
        let negated = false;
        if (source[i] === '^') { negated = true; i++; }
        const candidates = [];
        while (i < source.length && source[i] !== ']') {
            let ch;
            if (source[i] === '\\') { i++; ch = escapeSample(source[i++] || ''); }
            else ch = source[i++];
            if (source[i] === '-' && source[i + 1] !== ']' && i + 1 < source.length) {
                i++;
                let end;
                if (source[i] === '\\') { i++; end = escapeSample(source[i++] || ''); }
                else end = source[i++];
                if (ch && end) {
                    for (let c = ch.charCodeAt(0); c <= end.charCodeAt(0) && candidates.length < 32; c++) candidates.push(String.fromCharCode(c));
                }
            } else if (ch) candidates.push(ch);
        }
        if (source[i] === ']') i++;
        if (!candidates.length) return 'a';
        if (!negated) return candidates[0];
        const disallowed = new Set(candidates);
        for (const c of ['a', '0', '/', '_', '-', 'x']) if (!disallowed.has(c)) return c;
        return 'z';
    }

    function skipToGroupEnd(untilParen) {
        let depth = 0;
        while (i < source.length) {
            const c = source[i];
            if (c === '\\') { i += 2; continue; }
            if (c === '[') { parseClass(); continue; }
            if (c === '(') { depth++; i++; continue; }
            if (c === ')') {
                if (depth === 0) { if (untilParen) i++; return; }
                depth--; i++; continue;
            }
            i++;
        }
    }

    function parseSequence(untilParen) {
        let out = '';
        while (i < source.length) {
            const c = source[i];
            if (c === ')' && untilParen) { i++; return out; }
            if (c === '|') {
                i++;
                skipToGroupEnd(untilParen);
                return out;
            }
            let atom = parseAtom();
            if (atom === null) break;
            const q = readQuantifier();
            if (q) {
                if (q.min === 0) atom = '';
                else if (q.min > 1) atom = atom.repeat(Math.min(q.min, 4));
            }
            out += atom;
        }
        return out;
    }

    function parseAtom() {
        const c = source[i];
        if (c === '^' || c === '$') { i++; return ''; }
        if (c === '\\') {
            i++;
            return escapeSample(source[i++] || '');
        }
        if (c === '[') return parseClass();
        if (c === '.') { i++; return 'a'; }
        if (c === '(') {
            i++;
            let lookaround = false;
            if (source[i] === '?') {
                i++;
                if (source[i] === ':') i++;
                else if (source[i] === '=' || source[i] === '!') { i++; lookaround = true; }
                else if (source[i] === '<') {
                    i++;
                    if (source[i] === '=' || source[i] === '!') { i++; lookaround = true; }
                    else { while (i < source.length && source[i] !== '>') i++; if (source[i] === '>') i++; }
                } else {
                    while (i < source.length && source[i] !== ':' && source[i] !== ')') i++;
                    if (source[i] === ':') i++;
                }
            }
            const inner = parseSequence(true);
            return lookaround ? '' : inner;
        }
        if (c === ')' || c === '|') return null;
        if (c === '*' || c === '+' || c === '?') { i++; return ''; }
        i++;
        return c;
    }

    let sample = parseSequence(false);
    if (!sample.startsWith('/')) sample = `/${sample}`;
    try {
        if (!new RegExp(source, flags).test(sample)) {
            // A regexp can allow an empty prefix or prefer another spelling; try one bare slash.
            if (!new RegExp(source, flags).test(`/${sample}`)) return null;
            sample = `/${sample}`;
        }
    } catch { return null; }
    return sample;
}

/** Templates a router/middleware layer is mounted at (Express 4 stores strings in regexp + keys). */
function mountPrefixes(layer) {
    const re = layer.regexp;
    if (!re || re.fast_slash) return [''];
    const source = String(re.source || '');
    const keys = Array.isArray(layer.keys) ? layer.keys : [];
    let keyIndex = 0;
    const alts = splitTopLevelAlternatives(source);
    const prefixes = [];
    for (const rawAlt of alts) {
        let s = rawAlt.replace(/^\^/, '');
        s = s.replace(/\\\/\?\(\?=\\\/\|\$\)$/, '');
        s = s.replace(/\(\?:\\\/\(((?:\\.|[^()])+)\)\)(\?)?/g, (_m, _cap, optional) => {
            const key = keys[keyIndex++] || {};
            return `/:${key.name != null ? key.name : 'param'}${optional ? '?' : ''}`;
        });
        s = s.replace(/\\(.)/g, '$1');
        // Anything left with regexp syntax (or a non-slash start) is a RegExp mount: synthesize one.
        if (/[\\^$()\[\]{}*+|]/.test(s) || !(s === '' || s.startsWith('/'))) {
            const sample = sampleFromRegexp(re);
            if (sample) prefixes.push(sample);
            continue;
        }
        if (!s) s = '';
        else if (!s.startsWith('/')) s = `/${s}`;
        prefixes.push(s);
    }
    const unique = [...new Set(prefixes)];
    if (!unique.length) {
        const sample = sampleFromRegexp(re);
        return sample ? [sample] : [];
    }
    return unique;
}

function routerStacksOf(handle) {
    if (!handle) return [];
    const out = [];
    if (Array.isArray(handle.stack)) out.push(handle.stack);
    if (handle._router && Array.isArray(handle._router.stack)) out.push(handle._router.stack);
    if (handle.router && Array.isArray(handle.router.stack)) out.push(handle.router.stack);
    if (handle.handle && Array.isArray(handle.handle.stack)) out.push(handle.handle.stack);
    return [...new Set(out)];
}

function rootStacksOf(app) {
    const out = [];
    const add = (stack) => { if (Array.isArray(stack) && !out.includes(stack)) out.push(stack); };
    if (app) {
        add(app._router && app._router.stack);
        add(app.stack);
        if (typeof app.listeners === 'function') {
            const fn = app.listeners('request').find((f) => f && f._router);
            if (fn) add(fn._router.stack);
        }
    }
    return out;
}

function methodList(route) {
    const methods = Object.keys((route && route.methods) || {}).filter((m) => route.methods[m]);
    const out = [];
    for (const m of methods) {
        const list = m === '_all' ? STANDARD_METHODS : [m.toUpperCase()];
        for (const method of list) if (!out.includes(method)) out.push(method);
    }
    return out;
}

function fixtureValues(fixtures, name, route) {
    let value;
    if (typeof fixtures.params === 'function') value = fixtures.params(name, route);
    else if (fixtures.params && Object.prototype.hasOwnProperty.call(fixtures.params, name)) value = fixtures.params[name];
    if (value === undefined || value === null) return null;
    if (Array.isArray(value)) {
        const list = value.filter((v) => v !== undefined && v !== null).map((v) => String(v));
        return list.length ? list : null;
    }
    const text = String(value);
    return text === '' ? null : [text];
}

/** Expand `:name` / `:name?` / `:name(regexp)` template params from fixtures; optional params may omit. */
function expandTemplate(template, fixtures, route) {
    const norm = template.replace(/\*/g, 'x');
    const matches = [];
    const re = /:([A-Za-z0-9_]+)(?:\((?:\\.|[^()])*\))?(\?)?/g;
    let m;
    while ((m = re.exec(norm))) matches.push({ start: m.index, end: re.lastIndex, name: m[1], optional: !!m[2] });
    if (!matches.length) return { paths: [norm], missing: null };
    const lists = matches.map((p) => fixtureValues(fixtures, p.name, route));
    const missing = matches.find((p, idx) => !p.optional && !lists[idx]);
    if (missing) return { paths: [], missing: `no fixture for :${missing.name}` };
    const width = Math.max(...lists.map((l) => (l ? l.length : 1)));
    const paths = [];
    for (let variant = 0; variant < width; variant++) {
        let out = '';
        let cursor = 0;
        for (let idx = 0; idx < matches.length; idx++) {
            const p = matches[idx];
            out += norm.slice(cursor, p.start);
            const list = lists[idx];
            if (!list) {
                // Omit an optional segment including its leading slash.
                if (out.endsWith('/')) out = out.slice(0, -1);
            } else {
                const value = list[Math.min(variant, list.length - 1)];
                out += encodeURIComponent(String(value));
            }
            cursor = p.end;
        }
        out += norm.slice(cursor);
        paths.push(out || '/');
    }
    return { paths: [...new Set(paths)], missing: null };
}

function normalizeFixtures(raw) {
    if (raw == null) return { params: {}, query: undefined, headers: {}, body: undefined };
    if (typeof raw === 'function') return { params: raw, query: undefined, headers: {}, body: undefined };
    if (!isObject(raw)) throw new TypeError('crawlRoutes: fixtures must be an object or function');
    const structured = ['params', 'query', 'headers', 'body'].some((k) => Object.prototype.hasOwnProperty.call(raw, k));
    if (structured) {
        return {
            params: raw.params || {},
            query: raw.query,
            headers: raw.headers && isObject(raw.headers) ? raw.headers : {},
            body: raw.body,
        };
    }
    return { params: raw, query: undefined, headers: {}, body: undefined };
}

function appendQuery(p, query) {
    if (query == null || query === '') return p;
    let q;
    if (typeof query === 'string') q = query.startsWith('?') ? query.slice(1) : query;
    else if (isObject(query)) {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) params.append(k, String(v));
        q = params.toString();
    } else q = String(query);
    if (!q) return p;
    return `${p}${p.includes('?') ? '&' : '?'}${q}`;
}

function normalizeIdentity(value) {
    if (value == null) return {};
    if (typeof value === 'string') return { authorization: `Bearer ${value}` };
    if (!isObject(value)) return {};
    const headers = {};
    for (const [k, v] of Object.entries(value.headers || {})) {
        if (v !== undefined && v !== null) headers[k.toLowerCase()] = v;
    }
    if (typeof value.token === 'string' && value.token && !headers.authorization) headers.authorization = `Bearer ${value.token}`;
    if (typeof value.cookie === 'string' && value.cookie && !headers.cookie) headers.cookie = value.cookie;
    return headers;
}

function secretMapFor(secrets, identity) {
    if (!secrets) return {};
    if (typeof secrets === 'function') {
        const found = secrets(identity);
        return isObject(found) ? found : {};
    }
    if (!isObject(secrets)) return {};
    const values = Object.values(secrets);
    if (values.some((v) => isObject(v))) {
        const found = secrets[identity];
        const globals = {};
        for (const [k, v] of Object.entries(secrets)) if (!isObject(v)) globals[k] = v;
        return isObject(found) ? { ...globals, ...found } : globals;
    }
    return secrets;
}

function secretForms(value) {
    const text = String(value);
    if (!text) return [];
    const forms = new Set([text, encodeURIComponent(text)]);
    if (text.length >= 8) {
        forms.add(Buffer.from(text, 'utf8').toString('base64'));
        forms.add(Buffer.from(text, 'utf8').toString('base64url'));
    }
    return [...forms].filter(Boolean);
}

function allSecretForms(secrets, identities) {
    const maps = identities.map((name) => secretMapFor(secrets, name));
    const forms = [];
    for (const map of maps) {
        for (const [name, value] of Object.entries(map || {})) {
            for (const form of secretForms(value)) forms.push({ name, form });
        }
    }
    forms.sort((a, b) => b.form.length - a.form.length);
    return forms;
}

function redactor(forms) {
    return (text) => {
        let out = String(text == null ? '' : text);
        for (const { name, form } of forms) {
            if (form && out.includes(form)) out = out.split(form).join(`[secret:${name}]`);
        }
        return out;
    };
}

function scanLeaks(bodyText, headerText, secretsMap) {
    const details = [];
    const names = [];
    for (const [name, value] of Object.entries(secretsMap || {})) {
        if (!value) continue;
        let bodyHit = false, headerHit = false;
        for (const form of secretForms(value)) {
            if (!bodyHit && bodyText && bodyText.includes(form)) bodyHit = true;
            if (!headerHit && headerText && headerText.includes(form)) headerHit = true;
        }
        if (bodyHit) details.push({ name, where: 'body' });
        if (headerHit) details.push({ name, where: 'headers' });
        if (bodyHit || headerHit) names.push(name);
    }
    return { names, details };
}

function headerTextOf(rawHeaders, headers) {
    if (Array.isArray(rawHeaders) && rawHeaders.length) {
        const lines = [];
        for (let i = 0; i + 1 < rawHeaders.length; i += 2) lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
        return lines.join('\n');
    }
    return Object.entries(headers || {}).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`).join('\n');
}

function redirectInfo(base, status, headers) {
    if (!(status >= 300 && status < 400) || status === 304 || status === 305) return null;
    const raw = headers && headers.location;
    const location = Array.isArray(raw) ? raw[0] : raw;
    if (typeof location !== 'string' || !location) return { location: null, sameOrigin: false, malformed: true };
    try {
        const target = new URL(location, base);
        return { location, sameOrigin: target.origin === new URL(base).origin, malformed: false };
    } catch {
        return { location, sameOrigin: false, malformed: true };
    }
}

function httpRequest(base, { method, path, headers, body, timeoutMs, streamLimitBytes, streamLimitMs }) {
    return new Promise((resolve) => {
        let finished = false;
        let responseStarted = false;
        let requested = false;
        let status = null;
        let responseHeaders = {};
        let rawHeaders = [];
        let req;
        let timer = null;
        let streamTimer = null;
        const chunks = [];
        let bodyBytes = 0;
        let streamInfo = null;
        let redirect = null;
        let errorMessage = null;

        const cleanup = () => {
            if (timer) { clearTimeout(timer); timer = null; }
            if (streamTimer) { clearTimeout(streamTimer); streamTimer = null; }
        };
        const finish = (outcome, extra = {}) => {
            if (finished) return;
            finished = true;
            cleanup();
            const out = {
                outcome,
                status,
                headers: responseHeaders,
                rawHeaders,
                text: Buffer.concat(chunks).toString('utf8'),
                asked: requested,
                redirect: extra.redirect !== undefined ? extra.redirect : redirect,
                stream: extra.stream !== undefined ? extra.stream : streamInfo,
                error: extra.error || errorMessage,
                timedOut: outcome === 'timed_out',
            };
            try { req && req.destroy(); } catch { /* already gone */ }
            resolve(out);
        };

        let url;
        try { url = new URL(`${base}${path}`); } catch (err) {
            errorMessage = `invalid request path: ${err.message}`;
            finish('missed', { error: errorMessage });
            return;
        }

        const requestHeaders = { ...headers };
        let payload;
        if (body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD') {
            if (Buffer.isBuffer(body) || typeof body === 'string') payload = body;
            else payload = JSON.stringify(body);
            requestHeaders['content-length'] = String(Buffer.byteLength(payload));
            if (!requestHeaders['content-type']) requestHeaders['content-type'] = typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json';
        }

        try {
            req = http.request(url, { method, headers: requestHeaders, agent: false }, (res) => {
                responseStarted = true;
                status = res.statusCode;
                responseHeaders = res.headers || {};
                rawHeaders = res.rawHeaders || [];
                const contentType = String(res.headers && res.headers['content-type'] || '').toLowerCase();
                const isStream = contentType.includes('text/event-stream');

                if (isStream) {
                    if (timer) { clearTimeout(timer); timer = null; }
                    let streamDone = false;
                    const stopStream = (outcome, extra = {}) => {
                        if (streamDone || finished) return;
                        streamDone = true;
                        finish(outcome, extra);
                        try { res.destroy(); } catch { /* closed */ }
                    };
                    streamTimer = setTimeout(() => {
                        if (streamDone || finished) return;
                        if (bodyBytes > 0) stopStream('answered', { stream: { bounded: true, truncated: true, bytes: bodyBytes } });
                        else stopStream('timed_out', { error: 'stream produced no bytes before the limit' });
                    }, streamLimitMs);
                    res.on('data', (chunk) => {
                        if (streamDone || finished) return;
                        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        chunks.push(buf);
                        bodyBytes += buf.length;
                        if (bodyBytes >= streamLimitBytes) {
                            stopStream('answered', { stream: { bounded: true, truncated: true, bytes: bodyBytes } });
                        }
                    });
                    res.on('end', () => {
                        if (streamDone || finished) return;
                        if (!res.complete) { stopStream('unreadable', { error: 'stream ended incomplete' }); return; }
                        stopStream('answered', { stream: { bounded: false, truncated: false, bytes: bodyBytes } });
                    });
                    res.on('aborted', () => stopStream('unreadable', { error: 'stream aborted' }));
                    res.on('error', (err) => stopStream('unreadable', { error: err && err.message }));
                    return;
                }

                res.on('data', (chunk) => {
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    chunks.push(buf);
                    bodyBytes += buf.length;
                });
                res.on('end', () => {
                    if (finished) return;
                    if (!res.complete) { finish('unreadable', { error: 'response body ended incomplete' }); return; }
                    const info = redirectInfo(base, status, responseHeaders);
                    if (info && (info.malformed || info.location == null)) {
                        finish('unreadable', { redirect: info, error: info.location == null ? 'redirect without Location' : 'redirect with malformed Location' });
                        return;
                    }
                    finish('answered', { redirect: info });
                });
                res.on('aborted', () => finish('unreadable', { error: 'response aborted' }));
                res.on('error', (err) => finish('unreadable', { error: err && err.message }));
            });
        } catch (err) {
            errorMessage = err && err.message;
            finish('missed', { error: errorMessage });
            return;
        }

        req.on('error', (err) => {
            if (finished) return;
            errorMessage = err && err.message;
            finish(responseStarted ? 'unreadable' : (requested ? 'refused' : 'missed'), { error: errorMessage });
        });
        timer = setTimeout(() => finish('timed_out', { error: `timed out after ${timeoutMs}ms` }), timeoutMs);

        requested = true;
        if (payload !== undefined) req.write(payload);
        req.end();
    });
}

function collectRoutes(app, fixtures, writesEnabled) {
    const routes = [];
    const seenRoutes = new Set();
    const addRoute = (method, template, source, expanded) => {
        if (!writesEnabled && !SAFE_METHODS.has(method)) return;
        const key = `${method} ${template} ${expanded.paths.join('\u0000')}`;
        if (seenRoutes.has(key)) return;
        seenRoutes.add(key);
        routes.push({
            method,
            path: template,
            source,
            paths: expanded.paths,
            missing: expanded.missing || null,
        });
    };

    const walk = (stack, prefixes, ancestors, depth) => {
        if (!Array.isArray(stack) || depth > 40 || ancestors.has(stack)) return;
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(stack);
        for (const layer of stack) {
            if (!layer) continue;
            if (layer.route) {
                const methods = methodList(layer.route);
                const specs = flattenPaths(layer.route.path);
                for (const method of methods) {
                    for (const spec of specs) {
                        for (const prefix of prefixes) {
                            if (typeof spec === 'string') {
                                const template = joinPath(prefix, spec);
                                const expanded = expandTemplate(template, fixtures, { method, path: template, source: spec });
                                addRoute(method, template, spec, { ...expanded, paths: expanded.paths.map((p) => appendQuery(p, fixtures.query)) });
                            } else if (spec instanceof RegExp) {
                                const sample = sampleFromRegexp(spec);
                                const source = String(spec);
                                if (!sample) {
                                    addRoute(method, source, source, { paths: [], missing: 'no sample path for RegExp route' });
                                } else {
                                    const template = joinPath(prefix, sample);
                                    addRoute(method, template, source, {
                                        paths: [appendQuery(template, fixtures.query)],
                                        missing: null,
                                    });
                                }
                            }
                        }
                    }
                }
                continue;
            }
            const childStacks = routerStacksOf(layer.handle);
            if (childStacks.length) {
                const mounts = mountPrefixes(layer);
                for (const mount of mounts) {
                    for (const prefix of prefixes) {
                        const next = joinPath(prefix, mount);
                        for (const child of childStacks) walk(child, [next], nextAncestors, depth + 1);
                    }
                }
                continue;
            }
            if (Array.isArray(layer.handle)) {
                for (const handle of layer.handle) {
                    const stacks = routerStacksOf(handle);
                    if (!stacks.length) continue;
                    const mounts = mountPrefixes(layer);
                    for (const mount of mounts) {
                        for (const prefix of prefixes) {
                            const next = joinPath(prefix, mount);
                            for (const child of stacks) walk(child, [next], nextAncestors, depth + 1);
                        }
                    }
                }
            }
        }
    };

    for (const stack of rootStacksOf(app)) walk(stack, [''], new Set(), 0);

    // Drop duplicate concrete paths that might arrive from aliases while preserving route inventory order.
    return routes.map((r) => ({ ...r }));
}

/**
 * Walk every mounted Express 4 route x method as every identity and report each cell.
 * See the module comment above and README "Testing your app" for the public contract.
 */
async function crawlRoutes(app, options = {}) {
    if (!app) throw new TypeError('crawlRoutes(app, ...): an Express 4 app is required');
    const opts = isObject(options) ? options : {};
    const fixtures = normalizeFixtures(opts.fixtures);
    const writesEnabled = opts.writes !== false;
    const writes = isObject(opts.writes) ? opts.writes : {};
    const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const streamLimitBytes = Number.isFinite(opts.streamLimitBytes) && opts.streamLimitBytes > 0 ? Number(opts.streamLimitBytes) : DEFAULT_STREAM_BYTES;
    const streamLimitMs = Number.isFinite(opts.streamLimitMs) && opts.streamLimitMs > 0 ? Number(opts.streamLimitMs) : DEFAULT_STREAM_MS;

    const rawIdentities = isObject(opts.identities) && Object.keys(opts.identities).length ? opts.identities : { anonymous: null };
    const identities = Object.keys(rawIdentities).map((name) => ({
        name,
        headers: normalizeIdentity(rawIdentities[name]),
    }));
    const allSecrets = opts.secrets;
    const redact = redactor(allSecretForms(allSecrets, identities.map((i) => i.name)));

    const routes = collectRoutes(app, fixtures, writesEnabled);
    const baseHeaders = {};
    for (const [k, v] of Object.entries(fixtures.headers || {})) {
        if (v !== undefined && v !== null) baseHeaders[k.toLowerCase()] = String(v);
    }

    const handler = typeof app === 'function' ? app : (app.handle || app.callback || app);
    if (typeof handler !== 'function') throw new TypeError('crawlRoutes(app, ...): app must be an Express 4 app or router');
    const server = http.createServer(handler);
    const sockets = new Set();
    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
        const onError = (err) => { server.removeListener('listening', onListening); reject(err); };
        const onListening = () => { server.removeListener('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(0, '127.0.0.1');
    });

    const base = `http://127.0.0.1:${server.address().port}`;
    const writeOrigin = typeof writes.origin === 'string' && writes.origin ? writes.origin : base;

    try {
        const cells = [];
        const failures = [];
        const leaked = [];
        const seenCell = new Set();

        for (const route of routes) {
            const concretePaths = route.paths.length ? route.paths : [null];
            for (const concrete of concretePaths) {
                for (const identity of identities) {
                    const cellKey = `${identity.name}\u0000${route.method}\u0000${concrete}\u0000${route.path}`;
                    if (seenCell.has(cellKey)) continue;
                    seenCell.add(cellKey);
                    const shownRoute = redact(route.path);
                    const shownPath = concrete === null ? null : redact(concrete);
                    const cell = {
                        identity: identity.name,
                        method: route.method,
                        route: shownRoute,
                        path: shownPath,
                        outcome: 'missed',
                        status: null,
                        asked: false,
                        leaks: [],
                        leakDetails: [],
                        redirect: null,
                        stream: null,
                        error: null,
                    };
                    if (concrete === null) {
                        cell.error = redact(route.missing || 'no concrete path for route');
                        failures.push(`${identity.name} ${route.method} ${shownRoute}: missed (${cell.error})`);
                        cells.push(cell);
                        continue;
                    }

                    const headers = { ...baseHeaders, ...identity.headers, ...(writes.headers && isWriteMethod(route.method) ? lowerHeaders(writes.headers) : {}) };
                    if (isWriteMethod(route.method)) {
                        // A browser write carries the site's own Origin (plus the same-origin fetch marker).
                        headers.origin = writeOrigin;
                        if (!headers['sec-fetch-site']) headers['sec-fetch-site'] = 'same-origin';
                    }
                    let body;
                    if (isWriteMethod(route.method)) {
                        const configured = writes.body !== undefined ? writes.body : fixtures.body;
                        body = typeof configured === 'function' ? configured(route, identity.name) : configured;
                        if (body === undefined) body = {};
                    }

                    const sent = await httpRequest(base, {
                        method: route.method,
                        path: concrete,
                        headers,
                        body,
                        timeoutMs,
                        streamLimitBytes,
                        streamLimitMs,
                    });
                    cell.asked = sent.asked === true;
                    cell.outcome = sent.outcome;
                    cell.status = sent.status;
                    cell.redirect = sent.redirect ? {
                        location: sent.redirect.location == null ? null : redact(sent.redirect.location),
                        sameOrigin: !!sent.redirect.sameOrigin,
                        malformed: !!sent.redirect.malformed,
                    } : null;
                    cell.stream = sent.stream || null;
                    cell.error = sent.error ? redact(sent.error) : null;
                    if (!cell.asked || cell.outcome === 'missed') {
                        cell.outcome = 'missed';
                        failures.push(redact(`${identity.name} ${route.method} ${shownPath}: missed (${cell.error || 'request was not sent'})`));
                    }

                    const secretsMap = secretMapFor(allSecrets, identity.name);
                    const headerText = headerTextOf(sent.rawHeaders, sent.headers);
                    const found = scanLeaks(sent.text, headerText, secretsMap);
                    cell.leaks = found.names;
                    cell.leakDetails = found.details;
                    for (const name of found.names) if (!leaked.includes(name)) leaked.push(name);
                    cells.push(cell);
                }
            }
        }

        const ok = failures.length === 0 && cells.every((c) => c.asked && c.outcome !== 'missed');
        const report = {
            ok,
            routes: routes.map((r) => ({
                method: r.method,
                path: redact(r.path),
                paths: r.paths.map((p) => redact(p)),
                source: typeof r.source === 'string' ? redact(r.source) : r.source,
            })),
            identities: identities.map((i) => i.name),
            cells,
            leaked,
            missed: cells.filter((c) => !c.asked || c.outcome === 'missed'),
            failures,
            assert() {
                if (!ok) throw new Error(`crawlRoutes: ${failures.length ? failures.join('; ') : 'a cell was not really asked'}`);
                return report;
            },
        };
        return report;
    } finally {
        for (const socket of sockets) { try { socket.destroy(); } catch { /* already gone */ } }
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        await new Promise((resolve) => {
            try { server.close(() => resolve()); } catch { resolve(); }
        });
    }
}

function isWriteMethod(method) { return !SAFE_METHODS.has(String(method).toUpperCase()); }
function lowerHeaders(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) if (v !== undefined && v !== null) out[k.toLowerCase()] = v;
    return out;
}

module.exports = { crawlRoutes };
