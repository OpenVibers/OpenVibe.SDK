'use strict';
/** Terms registry client (plan-link-graph-1218 piece 6 SDK slice): list/get/request/requests against
 *  Network's /api/v1/terms, local validation before any network call, problem errors propagated. */
const assert = require('node:assert/strict');
const { stubServer, send, problem, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createTermsClient } = require('../src/terms');

const TERMS = [
    { id: 'whip', label: 'WHIP ingest', aliases: ['WHIP'], url: 'https://openvibe.live/docs/whip', summary: 'Publish a stream to OpenVibe.Live with WHIP', site: 'live', kind: 'page' },
    { id: 'tailscale-funnel', label: 'Tailscale Funnel', aliases: [], url: 'https://openvibe.wiki/Tailscale_Funnel', summary: 'Expose a local port through Tailscale', site: 'wiki', kind: 'concept' },
];

async function network() {
    return stubServer((req, res, body) => {
        const u = new URL(req.url, 'http://x');
        const json = body && body.length ? JSON.parse(body.toString()) : {};
        if (u.pathname === '/api/v1/terms' && req.method === 'GET') return send(res, 200, { version: 'v7', count: TERMS.length, terms: TERMS });
        if (u.pathname === '/api/v1/terms/requests' && req.method === 'GET') {
            return send(res, 200, { requests: [{ name: 'Sigstore', count: 3, first_at: '2026-12-18 10:00:00', last_at: '2026-12-19 10:00:00' }] });
        }
        if (u.pathname === '/api/v1/terms/request' && req.method === 'POST') {
            if (!json.name) return send(res, 400, { ok: false, error: 'name is required' });
            return send(res, 200, { ok: true, name: json.name });
        }
        if (u.pathname === '/api/v1/terms/requests/done' && req.method === 'POST') {
            if (!json.name || !json.url) return send(res, 400, { ok: false, error: 'name and url are required' });
            return send(res, 200, { ok: true });
        }
        const one = u.pathname.match(/^\/api\/v1\/terms\/(.+)$/);
        if (one && req.method === 'GET') {
            const term = TERMS.find((t) => t.id === decodeURIComponent(one[1]));
            return term ? send(res, 200, { term }) : send(res, 404, { error: 'no such term' });
        }
        return send(res, 404, { error: 'no such term' });
    });
}

run([
    ['list, get, requests and the request/done writes carry the documented shapes', async () => {
        const srv = await network();
        try {
            const terms = createTermsClient(createClient({ baseUrls: { network: srv.url }, token: 'svc' }));
            const list = await terms.list();
            assert.strictEqual(list.version, 'v7');
            assert.strictEqual(list.count, 2);
            assert.strictEqual(list.terms[0].id, 'whip');
            assert.strictEqual(list.terms[1].kind, 'concept');

            const one = await terms.get('tailscale-funnel');
            assert.strictEqual(one.term.url, 'https://openvibe.wiki/Tailscale_Funnel');

            const open = await terms.requests.list({ limit: 5 });
            assert.strictEqual(open.requests[0].name, 'Sigstore');
            assert.strictEqual(open.requests[0].count, 3);
            assert.strictEqual(open.requests[0].asks, undefined, 'no invented asks field');
            assert.match(srv.requests.at(-1).url, /limit=5/);

            const asked = await terms.request({ name: 'SBOM', contextUrl: 'https://openvibe.blog/post-1' });
            assert.strictEqual(asked.ok, true);
            const sentAsk = JSON.parse(srv.requests.at(-1).body.toString());
            assert.deepStrictEqual(sentAsk, { name: 'SBOM', context_url: 'https://openvibe.blog/post-1' });

            const done = await terms.requests.done({ name: 'SBOM', url: 'https://openvibe.wiki/SBOM', summary: 'A software bill of materials' });
            assert.strictEqual(done.ok, true);
        } finally { await srv.close(); }
    }],

    ['a missing term surfaces the problem error, not a bare failure', async () => {
        const srv = await network();
        try {
            const terms = createTermsClient(createClient({ baseUrls: { network: srv.url }, token: 'svc' }));
            await assert.rejects(() => terms.get('no-such-term'), (err) => err.status === 404 && err.code === 'http.404');
            await assert.rejects(() => terms.get('requests'), (err) => err.status === 404 && err.code === 'http.404', 'queue route never resolves as a term');
        } finally { await srv.close(); }
    }],

    ['writes never retry and never send an idempotency key', async () => {
        let posts = 0;
        const srv = await stubServer((req, res) => {
            if (req.method === 'POST') { posts++; return send(res, 503, { error: 'unavailable' }); }
            return send(res, 404, { error: 'no such term' });
        });
        try {
            const terms = createTermsClient(createClient({ baseUrls: { network: srv.url }, token: 'svc' }));
            for (const run of [
                () => terms.request({ name: 'SBOM' }),
                () => terms.requests.done({ name: 'SBOM', url: 'https://openvibe.wiki/SBOM' }),
            ]) {
                const before = posts;
                await assert.rejects(run, (err) => err.status === 503);
                assert.strictEqual(posts, before + 1, 'a write is sent once on 503');
                assert.strictEqual(srv.requests.at(-1).headers['idempotency-key'], undefined, 'no idempotency key on a non-retried write');
            }
        } finally { await srv.close(); }
    }],

    ['bad inputs fail locally before any network call', async () => {
        const srv = await network();
        try {
            const terms = createTermsClient(createClient({ baseUrls: { network: srv.url }, token: 'svc' }));
            assert.throws(() => terms.get(''), TypeError);
            assert.throws(() => terms.request({}), TypeError);
            assert.throws(() => terms.request({ name: '  ' }), TypeError);
            assert.throws(() => terms.requests.done({ name: 'SBOM' }), TypeError);
            assert.throws(() => terms.requests.done({ url: 'https://x.test' }), TypeError);
            assert.strictEqual(srv.requests.length, 0, 'no request left the client');
            assert.throws(() => createTermsClient(null), TypeError);
        } finally { await srv.close(); }
    }],
]);
