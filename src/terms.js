'use strict';
/**
 * openvibe-sdk/terms: OpenVibe.Network's term registry (plan-link-graph-1218, piece 6 SDK slice).
 * The registry the shared linker (openvibe-shared/ov-terms.js) compiles: every site, feature, page
 * and tool OpenVibe has a page for, plus outside concepts a Wiki article now answers.
 *
 *   const terms = createTermsClient(client);
 *   const { version, terms: all } = await terms.list();          // public, ETag = version
 *   const { term } = await terms.get('whip');                    // one term
 *   await terms.request({ name: 'Tailscale Funnel', contextUrl });  // queues a Wiki draft (signed in)
 *   const open = await terms.requests.list({ limit: 20 });       // most-asked open concepts
 *   await terms.requests.done({ name, url, summary });           // staff/Wiki answer (staff only)
 *
 * Matching text to links is local: fetch list(), compile with OVTerms.compile from
 * openvibe-shared/ov-terms.js. There is deliberately no match() here — Network serves the registry,
 * Shared does the matching, and this client must not invent a third semantics.
 */
const enc = encodeURIComponent;

function createTermsClient(client, { baseUrl } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createTermsClient: a client with json() is required');
    const call = (opts) => client.json({ service: 'network', baseUrl, audience: 'openvibe.network', ...opts });

    /** The whole registry: { version, count, terms: [{ id, label, aliases, url, summary, site, kind, sameAs? }] }. */
    const list = (o = {}) => call({ path: '/api/v1/terms', ...o });

    /** One term by id: { term }. */
    function get(id, o = {}) {
        if (typeof id !== 'string' || !id.trim()) throw new TypeError('terms.get: id is required');
        return call({ path: `/api/v1/terms/${enc(id)}`, ...o });
    }

    /** Ask for a page for a missing concept (signed in; Network refuses names that look like people). */
    function request({ name, contextUrl } = {}, o = {}) {
        if (typeof name !== 'string' || !name.trim()) throw new TypeError('terms.request: name is required');
        const json = { name: name.trim() };
        if (contextUrl != null) json.context_url = String(contextUrl);
        return call({ method: 'POST', path: '/api/v1/terms/request', json, ...o });
    }

    const requests = {
        /** Open concept requests, most asked first: { requests: [{ name, asks, first_at, ... }] }. */
        list: ({ limit, ...o } = {}) => call({ path: '/api/v1/terms/requests', query: { limit }, ...o }),
        /** Answer one request with the page that now covers it (staff or the Wiki service only). */
        done({ name, url, summary } = {}, o = {}) {
            if (typeof name !== 'string' || !name.trim()) throw new TypeError('terms.requests.done: name is required');
            if (typeof url !== 'string' || !url.trim()) throw new TypeError('terms.requests.done: url is required');
            const json = { name: name.trim(), url: url.trim() };
            if (summary != null) json.summary = String(summary);
            return call({ method: 'POST', path: '/api/v1/terms/requests/done', json, ...o });
        },
    };

    return { list, get, request, requests };
}

module.exports = { createTermsClient };
