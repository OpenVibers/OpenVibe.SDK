'use strict';
/** Community pastes: acting-subject / origin / source-ref / staff headers, no retried writes. */
const assert = require('node:assert/strict');
const { stubServer, send, run } = require('./helpers');
const { createClient } = require('../src/core');
const { createCommunityClient, actingHeaders } = require('../src/community');

const USR = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const GST = 'gst_01JAB2C3D4E5F6G7H8J9K0MNPQ';

async function echo() {
    return stubServer((req, res) => {
        if (req.url.includes('/missing')) return send(res, 404, { error: 'Paste not found' });
        if (req.url.includes('/busy')) return send(res, 503, { error: 'busy' });
        if (req.method === 'GET' && req.url.startsWith('/api/pastes?')) {
            const q = new URL(req.url, 'http://x').searchParams;
            const offset = Number(q.get('offset'));
            const limit = Number(q.get('limit'));
            const all = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, slug: `s${i + 1}` }));
            return send(res, 200, { pastes: all.slice(offset, offset + limit), total: all.length, limit, offset });
        }
        return send(res, 200, { ok: true });
    });
}
const hdr = (r, k) => r.headers[k.toLowerCase()];

run([
    ['service acting for a person sends X-OV-Subject (and the service token)', async () => {
        const srv = await echo();
        const community = createCommunityClient(createClient({ baseUrls: { community: srv.url }, getToken: ({ audience }) => `svc-for-${audience}` }), { actingSubject: USR });
        await community.pastes.create({ title: 't', content: 'hello', language: 'js' });
        const r = srv.requests[0];
        assert.equal(r.method, 'POST');
        assert.equal(r.url, '/api/pastes');
        assert.equal(hdr(r, 'Authorization'), 'Bearer svc-for-openvibe.community');
        assert.equal(hdr(r, 'X-OV-Subject'), USR);
        assert.equal(hdr(r, 'X-OV-Origin'), undefined);
        assert.deepEqual(JSON.parse(r.body), { title: 't', content: 'hello', language: 'js' });
        await srv.close();
    }],

    ['origin ai sends X-OV-Origin: ai and never a subject; sourceRef and staff', async () => {
        const srv = await echo();
        const base = createCommunityClient(createClient({ baseUrls: { community: srv.url }, token: 'svc' }));
        const ai = base.as({ origin: 'ai', actingSubject: USR, sourceRef: { service: 'live', type: 'stream', id: '12' } });
        await ai.pastes.create({ content: 'summary' });
        let r = srv.requests[0];
        assert.equal(hdr(r, 'X-OV-Origin'), 'ai');
        assert.equal(hdr(r, 'X-OV-Subject'), undefined, 'AI output is not attributed to a person');
        assert.deepEqual(JSON.parse(hdr(r, 'X-OV-Source-Ref')), { service: 'live', type: 'stream', id: '12' });
        await base.pastes.delete('abc', { actingSubject: GST, staff: true });
        r = srv.requests[1];
        assert.equal(r.method, 'DELETE');
        assert.equal(hdr(r, 'X-OV-Subject'), GST);
        assert.equal(hdr(r, 'X-OV-Staff'), '1');
        await base.as(USR).pastes.like('abc');
        assert.equal(hdr(srv.requests[2], 'X-OV-Subject'), USR);
        await base.pastes.like('abc');
        assert.equal(hdr(srv.requests[3], 'X-OV-Subject'), undefined, 'as() did not leak into the base client');
        assert.throws(() => actingHeaders({ actingSubject: '42' }), TypeError);
        assert.throws(() => actingHeaders({ origin: 'bot' }), TypeError);
        assert.deepEqual(actingHeaders({ actingSubject: USR, origin: 'user' }), { 'X-OV-Origin': 'user', 'X-OV-Subject': USR });
        // 0.209.0: a service forwards the visitor's address; only an address passes.
        assert.deepEqual(actingHeaders({ forwardedFor: '203.0.113.7' }), { 'X-Forwarded-For': '203.0.113.7' });
        assert.deepEqual(actingHeaders({ forwardedFor: '2001:db8::1' }), { 'X-Forwarded-For': '2001:db8::1' });
        assert.throws(() => actingHeaders({ forwardedFor: '1.2.3.4\r\nX-Evil: 1' }), TypeError);
        assert.throws(() => actingHeaders({ forwardedFor: 'example.com' }), TypeError);
        await base.comments.get('cth_x', {}, { actingSubject: USR, forwardedFor: '198.51.100.4' });
        const fwd = srv.requests[srv.requests.length - 1];
        assert.deepEqual([hdr(fwd, 'X-Forwarded-For'), hdr(fwd, 'X-OV-Subject')], ['198.51.100.4', USR], 'per call, beside the person');
        await srv.close();
    }],

    ['browser mode: cookie credentials, no X-OV headers, no Authorization', async () => {
        const srv = await echo();
        const seen = [];
        const fetchSpy = (url, init) => { seen.push(init); return fetch(url, init); };
        const community = createCommunityClient(createClient({ baseUrls: { community: srv.url }, credentials: 'include', fetch: fetchSpy }));
        await community.pastes.get('abc', { noView: true });
        const r = srv.requests[0];
        assert.equal(r.url, '/api/pastes/abc?no_view=1');
        assert.equal(hdr(r, 'Authorization'), undefined);
        assert.ok(!Object.keys(r.headers).some((k) => k.startsWith('x-ov-')));
        assert.equal(seen[0].credentials, 'include');
        assert.equal(await community.pastes.get('missing'), null);
        await srv.close();
    }],

    ['writes Community does not dedupe are never retried', async () => {
        const srv = await echo();
        const community = createCommunityClient(createClient({ baseUrls: { community: srv.url }, retryDelayMs: 5 }));
        await assert.rejects(community.pastes.like('busy'), { status: 503 });
        await assert.rejects(community.pastes.comments.create('busy', { content: 'hi' }), { status: 503 });
        const busy = srv.requests.filter((r) => r.url.includes('/busy'));
        assert.equal(busy.length, 2, 'one request each');
        assert.ok(busy.every((r) => !r.headers['idempotency-key']));
        await assert.rejects(community.pastes.update('busy', { title: 'y' }), { status: 503 });
        assert.equal(srv.requests.filter((r) => r.method === 'PUT').length, 3, 'PUT is idempotent: retried');
        await srv.close();
    }],

    ['shared comment threads support resolving, ordered paging, replies and edits', async () => {
        const srv = await echo();
        const community = createCommunityClient(createClient({ baseUrls: { community: srv.url } }));
        const ref = { service: 'community', type: 'paste', id: 'paste-42' };
        await community.comments.resolve({ service: 'live', type: 'vod', id: '42' });
        await community.comments.upload(ref, new Blob(['picture'], { type: 'image/png' }), { filename: 'look.png' });
        await community.comments.get('cth_test', { sort: 'new', limit: 2 });
        await community.comments.get('cth_test', { parent: 7, after: 12, limit: 50 });
        await community.comments.create('cth_test', { message: 'reply', parent_id: 7 });
        await community.comments.edit(8, { message: 'edited' });
        await community.comments.one(8);
        await community.comments.restore(8);
        await community.comments.sections('cth_test');
        await community.comments.reactToSection('cth_test', { section_id: 'intro', value: 1 });
        assert.deepEqual(srv.requests.map((r) => `${r.method} ${r.url}`), [
            'POST /api/v1/comments/threads/resolve',
            'POST /api/v1/comments/attachments',
            'GET /api/v1/comments/threads/cth_test?sort=new&limit=2',
            'GET /api/v1/comments/threads/cth_test?parent=7&after=12&limit=50',
            'POST /api/v1/comments/threads/cth_test/comments',
            'PATCH /api/v1/comments/8',
            'GET /api/v1/comments/8',
            'POST /api/v1/comments/8/restore',
            'GET /api/v1/comments/threads/cth_test/section-reactions',
            'POST /api/v1/comments/threads/cth_test/section-reactions',
        ]);
        assert.deepEqual(JSON.parse(srv.requests[9].body), { section_id: 'intro', value: 1 });
        assert.ok(!srv.requests[9].headers['idempotency-key'], 'a reaction is never repeated');
        assert.ok(!srv.requests[7].headers['idempotency-key'], 'a restore is never repeated');
        const upload = srv.requests[1];
        assert.match(upload.headers['content-type'], /^multipart\/form-data/);
        assert.match(upload.body.toString('latin1'), /name="ref"/);
        assert.match(upload.body.toString('latin1'), /community.*paste-42/);
        assert.match(upload.body.toString('latin1'), /name="file"; filename="look.png"/);
        assert.deepEqual(JSON.parse(srv.requests[4].body), { message: 'reply', parent_id: 7 });
        await srv.close();
    }],

    ['routes: fork, copy, versions, by-user, config, comments, screenshot multipart, iterate', async () => {
        const srv = await echo();
        const p = createCommunityClient(createClient({ baseUrls: { community: srv.url } })).pastes;
        await p.fork('a1');
        await p.copy('a1');
        await p.versions('a1');
        await p.byUser('ana', { limit: 5 });
        await p.config();
        await p.comments.list('a1', { limit: 10 });
        await p.comments.create('a1', { content: 'nice', parent_id: 3 });
        await p.comments.delete('a1', 9);
        await p.create({ screenshot: new Uint8Array([137, 80, 78, 71]), filename: 'shot.png', title: 'look' });
        const lines = srv.requests.map((r) => `${r.method} ${r.url}`);
        assert.deepEqual(lines, [
            'POST /api/pastes/a1/fork', 'POST /api/pastes/a1/copy', 'GET /api/pastes/a1/versions', 'GET /api/pastes/by-user/ana?limit=5',
            'GET /api/pastes/config', 'GET /api/pastes/a1/comments?limit=10', 'POST /api/pastes/a1/comments', 'DELETE /api/pastes/a1/comments/9', 'POST /api/pastes',
        ]);
        const shot = srv.requests.at(-1);
        assert.match(shot.headers['content-type'], /^multipart\/form-data/);
        assert.match(shot.body.toString('latin1'), /name="title"\r\n\r\nlook/);
        assert.match(shot.body.toString('latin1'), /name="screenshot"; filename="shot.png"\r\nContent-Type: image\/png/);
        const slugs = [];
        for await (const x of p.iterate({ limit: 2 })) slugs.push(x.slug);
        assert.deepEqual(slugs, ['s1', 's2', 's3', 's4', 's5']);
        await srv.close();
    }],

    ['the Feed preserves stream status, counts and an empty page cursor through the community client', async () => {
        const item = { id: 'p:42', kind: 'stream', url: 'https://openvibe.live/@alex', title: 'A broadcast', text: '',
            at: '2026-11-09T10:00:00Z', site: 'live', site_name: 'Live', actor: null, media: null,
            counts: { views: 7, likes: 3, comments: 2 }, live_now: false };
        const srv = await stubServer((req, res) => {
            const q = new URL(req.url, 'http://x').searchParams;
            assert.equal(q.get('kind'), 'stream');
            assert.equal(q.get('site'), 'live');
            assert.equal(q.get('q'), 'broadcast');
            assert.equal(q.get('following'), '1');
            send(res, 200, q.get('cursor') ? { items: [item], next_cursor: null } : { items: [], next_cursor: 'opaque-cursor' });
        });
        try {
            const sdk = require('..');
            const community = sdk.community.createCommunityClient(sdk.createClient({ baseUrls: { community: srv.url } }));
            const query = { kind: 'stream', site: 'live', q: 'broadcast', following: 1, limit: 1 };
            const first = await community.feed.list(query);
            assert.deepEqual(first, { items: [], next_cursor: 'opaque-cursor' });
            const second = await community.feed({ ...query, cursor: first.next_cursor });
            assert.deepEqual(second, { items: [item], next_cursor: null });
        } finally { await srv.close(); }
    }],

    ['the Feed and a status post: query, alt pictures in the body, acting subject, never retried', async () => {
        const srv = await echo();
        const community = createCommunityClient(createClient({ baseUrls: { community: srv.url } }), { actingSubject: USR });
        const body = await community.feed({ kind: 'wiki', site: 'wiki', q: 'cats', following: true, cursor: 'abc', limit: 10 });
        assert.deepEqual(body, { ok: true });
        let r = srv.requests[0];
        assert.equal(r.method, 'GET');
        const url = new URL(r.url, 'http://x');
        assert.equal(url.pathname, '/api/v1/feed');
        assert.deepEqual(Object.fromEntries(url.searchParams), { kind: 'wiki', site: 'wiki', q: 'cats', cursor: 'abc', limit: '10', following: '1' });
        assert.equal(hdr(r, 'X-OV-Subject'), USR);
        const media = 'med_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        await community.posts.create({ text: 'Look', pictures: [{ media_id: media, alt: 'A white cat' }] });
        r = srv.requests[1];
        assert.equal(r.method, 'POST');
        assert.equal(r.url, '/api/v1/posts');
        assert.deepEqual(JSON.parse(r.body), { text: 'Look', pictures: [{ media_id: media, alt: 'A white cat' }] });
        assert.equal(hdr(r, 'idempotency-key'), undefined, 'a post is a write Community does not dedupe');
        await community.posts.create({ text: 'Plain' });
        assert.deepEqual(JSON.parse(srv.requests[2].body), { text: 'Plain' });
        await srv.close();
    }],
]);
