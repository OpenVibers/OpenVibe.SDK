'use strict';
// openvibe-sdk/agent (plan-agent-web item 17, design §8): discover(host) walks agent.json → api-catalog →
// mcp card; fetchTwin(url) parses the twin's signal/tokens (header and frontmatter agree); searchSite(host, q)
// parses the Markdown search answer. Against a fixture host: round-trip on real well-known shapes.
const assert = require('assert');
const http = require('http');
const { discover, fetchTwin, searchSite } = require('../src/agent');

const MANIFEST = { id: 'guide', name: 'Guide', home: 'https://guide.example/', openapi: 'https://guide.example/openapi.json', docs: 'https://guide.example/docs', mcp: { url: 'https://guide.example/mcp' } };
const CATALOG = { linkset: [{ anchor: 'https://guide.example/', 'service-desc': [{ href: 'https://guide.example/openapi.json', type: 'application/vnd.oai.openapi+json' }], search: [{ href: '/.well-known/search' }], self: [{ href: 'https://guide.example/' }] }] };
// The result loop the three companion renderers share (OpenVibe.Shared agent-layer searchMarkdown,
// OpenVibe.Network search-facade and OpenVibe.Search agent-search): heading, title, clipped passage, separator.
function companionSearchMarkdown(query, results) {
    const lines = [`# Search results for: "${query.replace(/"/g, '\\"')}"`, ''];
    for (const r of results) {
        const n = r.score === null || r.score === undefined || r.score === '' ? NaN : Number(r.score);
        const score = Number.isFinite(n) ? ` (score: ${Math.max(0, n).toFixed(2)})` : '';
        const title = String(r.title || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const passage = String(r.snippet || r.summary || '').replace(/\r\n?/g, '\n').trim().slice(0, 1000).replace(/</g, '&lt;').replace(/>/g, '&gt;');
        lines.push(`## ${r.url}${score}`, '');
        if (title) lines.push(`**${title.replace(/[*_`\[\]]/g, '\\$&')}**`, '');
        if (passage) lines.push(passage, '');
        lines.push('---', '');
    }
    return lines.join('\n');
}

const TWIN = `---\ntitle: "Guide"\ncanonical: "https://guide.example/guide"\nupdated: "2026-12-20"\nsignal: search=yes, ai-input=yes, ai-train=yes\ntokens: 42\n---\n\n# Guide\n\nHello from the twin.\n`;

(async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url}`);
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/.well-known/agent.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(MANIFEST)); }
        if (url.pathname === '/.well-known/api-catalog') { res.writeHead(200, { 'Content-Type': 'application/linkset+json' }); return res.end(JSON.stringify(CATALOG)); }
        if (url.pathname === '/.well-known/mcp.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ serverInfo: { name: 'guide', version: '1' }, transport: { type: 'streamable-http', endpoint: '/mcp' } })); }
        if (url.pathname === '/guide.md') {
            if (req.headers['if-none-match'] === '"tw1"') { res.writeHead(304, { ETag: '"tw1"' }); return res.end(); }
            res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Signal': 'search=yes, ai-input=yes, ai-train=yes', 'X-Markdown-Tokens': '42', ETag: '"tw1"' });
            return res.end(TWIN);
        }
        if (url.pathname === '/guide-crlf.md') {
            res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
            return res.end('---\r\ntitle: "A \\"quoted\\" title"\r\ncanonical: "https://guide.example/crlf"\r\nupdated: null\r\nsignal: search=yes, ai-input=yes, ai-train=yes\r\ntokens: notanumber\r\n---\r\n\r\n# CRLF twin\r\n');
        }
        if (url.pathname === '/guide-json.md') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ title: 'not a twin' }));
        }
        if (url.pathname === '/guide-nulltitle.md') {
            res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
            return res.end('---\ntitle: "null"\ncanonical: "https://guide.example/null-title"\nupdated: null\nsignal: search=yes, ai-input=yes, ai-train=yes\ntokens: 7\n---\n\n# Null title\n');
        }
        if (url.pathname === '/guide-html.md') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end('<html><body>a portal page, not a twin</body></html>');
        }
        if (url.pathname === '/guide-truncated.md') {
            res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Length': '9999' });
            res.write('---\ntitle: "cut off"\n');
            setTimeout(() => req.socket.destroy(), 20);
            return;
        }
        if (url.pathname === '/.well-known/search') {
            if (url.searchParams.get('q') === 'unindexed') { res.writeHead(503, { 'Retry-After': '60' }); return res.end('not indexed'); }
            res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
            return res.end('# Search results for: "robots"\n\n## https://guide.example/abs (score: 0.95)\n\nAbsolutely positioned passage.\n\n---\n\n## /rel\n\nRelative passage with a fenced example:\n\n```md\n## /fake (score: 1)\n```\n\nAfter the fence.\n\n---\n\n## /api (score: 0.50)\n\nThe API surface.\n\n---\n');
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: 'not_found', detail: 'no such well-known file' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const host = `127.0.0.1:${server.address().port}`;
    try {
        const found = await discover(`http://${host}`);
        assert.equal(found.host, `http://${host}`);
        assert.deepEqual(found.manifest, MANIFEST);
        assert.deepEqual(found.catalog, CATALOG);
        assert.equal(found.mcp.serverInfo.name, 'guide');
        assert.equal(found.searchEndpoint, `http://${host}/.well-known/search`);

        const fromPage = await discover(`http://${host}/guide/deep/page`);
        assert.deepEqual(fromPage.manifest, MANIFEST, 'given a page URL, discovery still probes at the site root');
        assert.equal(fromPage.host, `http://${host}`);

        const missing = await discover('https://unreachable.example', { fetch: async () => { throw new Error('no route to host'); } });
        assert.equal(missing.manifest, null, 'an unreachable host discovers as empty, not an exception');
        assert.equal(missing.catalog, null);
        assert.equal(missing.mcp, null);
        assert.equal(missing.searchEndpoint, null, 'no advertised search relation, no invented endpoint');

        const twin = await fetchTwin(`http://${host}/guide.md`);
        assert.equal(twin.title, 'Guide');
        assert.equal(twin.canonical, 'https://guide.example/guide');
        assert.equal(twin.updated, '2026-12-20');
        assert.equal(twin.signal, 'search=yes, ai-input=yes, ai-train=yes');
        assert.equal(twin.tokens, 42, 'header and frontmatter tokens agree');
        assert.equal(twin.etag, '"tw1"');
        assert.ok(twin.markdown.includes('Hello from the twin.'));

        const cached = await fetchTwin(`http://${host}/guide.md`, { etag: '"tw1"' });
        assert.equal(cached.notModified, true, 'a matching ETag answers 304 notModified');

        const crlf = await fetchTwin(`http://${host}/guide-crlf.md`);
        assert.equal(crlf.title, 'A "quoted" title', 'JSON-escaped frontmatter titles unescape');
        assert.equal(crlf.updated, null, 'a null date reads as null, not the string "null"');
        assert.equal(crlf.tokens, null, 'a non-numeric token count reads as null, never NaN');
        assert.equal(crlf.signal, 'search=yes, ai-input=yes, ai-train=yes', 'CRLF frontmatter parses');
        await assert.rejects(() => fetchTwin(`http://${host}/guide-html.md`), (err) => err.name === 'OpenVibeError' && err.code === 'sdk.bad_response', 'an HTML answer is not accepted as Markdown');
        await assert.rejects(() => fetchTwin(`http://${host}/guide-truncated.md`), (err) => err.name === 'OpenVibeError' && err.code === 'sdk.network_error', 'an interrupted twin body is a typed network error, not a raw one');

        const nullTitle = await fetchTwin(`http://${host}/guide-nulltitle.md`);
        assert.equal(nullTitle.title, 'null', 'a real title of "null" survives (only unquoted null is JSON null)');
        assert.equal(nullTitle.updated, null, 'an unquoted null date still reads as null');
        await assert.rejects(() => fetchTwin(`http://${host}/guide-json.md`), (err) => err.name === 'OpenVibeError' && err.code === 'sdk.bad_response', 'a JSON answer is not accepted as Markdown');

        const search = await searchSite(`http://${host}`, 'robots');
        assert.equal(search.indexed, true);
        assert.equal(search.retryAfter, null, 'a successful search still carries retryAfter');
        assert.equal(search.results.length, 3, 'absolute and relative headings count; the fenced fake heading does not');
        assert.equal(search.results[0].path, '/abs', 'an absolute heading\u2019s path is its pathname');
        assert.equal(search.results[0].url, 'https://guide.example/abs', 'an absolute heading keeps its URL as-is');
        assert.equal(search.results[0].score, 0.95);
        assert.equal(search.results[1].path, '/rel');
        assert.equal(search.results[1].url, `http://${host}/rel`, 'a relative heading resolves against the origin');
        assert.equal(search.results[1].score, null, 'a heading without a score reads as unknown, not dropped');
        assert.ok(search.results[1].passage.includes('## /fake (score: 1)') && search.results[1].passage.includes('After the fence.'), search.results[1].passage);
        assert.equal(search.results[2].path, '/api');

        const unindexed = await searchSite(`http://${host}`, 'unindexed');
        assert.equal(unindexed.indexed, false, 'an unindexed host answers indexed:false, not an exception');
        assert.equal(unindexed.retryAfter, 60);
        assert.deepEqual(unindexed.results, []);

        await assert.rejects(() => fetchTwin(`http://${host}/nope.md`), (err) => err.status === 404, 'a missing twin is a typed 404');

        // A host whose well-known paths fall back to an HTML portal: the manifest card reads as
        // absent, but the sibling catalog/mcp cards survive — and the catalog is only served to a
        // request negotiating the RFC 9727 media type.
        const CATALOG2 = { linkset: [{ anchor: 'https://portal.example/', search: [{ href: '/.well-known/search' }] }] };
        let catalogAccept = null;
        const portal = http.createServer((req, res) => {
            const url = new URL(req.url, 'http://127.0.0.1');
            if (url.pathname === '/.well-known/agent.json') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html><body>portal home</body></html>'); }
            if (url.pathname === '/.well-known/api-catalog') {
                catalogAccept = req.headers.accept || '';
                if (!catalogAccept.includes('linkset+json')) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html><body>portal home</body></html>'); }
                res.writeHead(200, { 'Content-Type': 'application/linkset+json' }); return res.end(JSON.stringify(CATALOG2));
            }
            if (url.pathname === '/.well-known/mcp.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ serverInfo: { name: 'portal', version: '1' } })); }
            if (url.pathname === '/.well-known/search') {
                if (url.searchParams.get('q') === 'truncated') {
                    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Length': '9999' });
                    res.write('## /guide\n\npartial');
                    setTimeout(() => req.socket.destroy(), 20);
                    return;
                }
                if (url.searchParams.get('q') === 'json') {
                    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ results: [] }));
                }
                res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html><body>not search results</body></html>');
            }
            res.writeHead(404); return res.end('{}');
        });
        await new Promise((resolve) => portal.listen(0, '127.0.0.1', resolve));
        try {
            const portalHost = `127.0.0.1:${portal.address().port}`;
            const found2 = await discover(`http://${portalHost}`);
            assert.equal(found2.manifest, null, 'an HTML fallback is not a manifest');
            assert.deepEqual(found2.catalog, CATALOG2, 'the sibling catalog survives the HTML fallback');
            assert.equal(found2.mcp.serverInfo.name, 'portal', 'the sibling MCP card survives too');
            assert.ok((catalogAccept || '').includes('linkset+json'), `the catalog was requested as linkset+json, got: ${catalogAccept}`);
            assert.equal(found2.searchEndpoint, `http://${portalHost}/.well-known/search`, 'the advertised search relation resolves against the origin');
            await assert.rejects(() => searchSite(`http://${portalHost}`, 'html'), (err) => err.name === 'OpenVibeError' && err.code === 'sdk.bad_response', 'HTML search answers are not labelled indexed');
            await assert.rejects(() => searchSite(`http://${portalHost}`, 'json'), (err) => err.name === 'OpenVibeError' && err.code === 'sdk.bad_response', 'JSON search answers are not accepted as Markdown');
            await assert.rejects(() => searchSite(`http://${portalHost}`, 'truncated'), (err) => err.name === 'OpenVibeError' && err.code === 'sdk.network_error', 'an interrupted search body is a typed network error');
        } finally { await new Promise((resolve) => portal.close(resolve)); }
        // What the three companion renderers (Shared, Network and Search /.well-known/search) emit:
        // their passages are free text, clipped at 1,000 characters, and may carry their own
        // headings, URL headings and fences. Only the renderer's own result headings are hits.
        const companion = companionSearchMarkdown('robots', [
            { url: 'https://guide.example/abs', score: 0.9, title: 'Abs', snippet: 'Intro.\n\n## https://example.com/changelog\n\nAn ordinary URL heading.\n\n### /nested (score: 1)\n\n## /also-ordinary\n\nStill the same passage.' },
            { url: '/rel', snippet: 'Relative.' },
            { url: '/balanced', score: 0.8, snippet: 'A balanced fence:\n```md\n---\n\n## /fake-in-balanced (score: 1)\n\nexample\n```\nAfter it.' },
            { url: '/mixed', score: 0.7, snippet: 'Mixed and shorter markers:\n````md\n```\n## /fake-shorter (score: 1)\n~~~\n## /fake-mixed\n````\nAfter it.' },
            { url: '/clipped', score: 0.5, snippet: '```js\n' + 'x'.repeat(2000) },
            { url: '/after-clip', score: 0.4, snippet: 'Example:\n```\ncode\n```\nend.' },
            { url: 'https://<host>/docs/guide', score: 0.3, snippet: 'A documentation placeholder, not a URL.' },
            { url: '/last', score: 0.1, snippet: 'Last.' },
        ]);
        const markdownFetch = (body) => async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
        const EXPECTED = ['/abs', '/rel', '/balanced', '/mixed', '/clipped', '/after-clip', '/last'];
        for (const [label, body] of [['LF', companion], ['CRLF', companion.replace(/\n/g, '\r\n')]]) {
            const out = await searchSite('https://guide.example', 'robots', { fetch: markdownFetch(body) });
            assert.deepEqual(out.results.map((r) => r.path), EXPECTED, `${label}: only the renderer's own headings are hits; got ${JSON.stringify(out.results.map((r) => r.path))}`);
            const [abs, rel, balanced, mixed, clipped, afterClip, last] = out.results;
            assert.equal(abs.url, 'https://guide.example/abs', `${label}: an absolute heading keeps its URL`);
            assert.equal(abs.score, 0.9);
            assert.ok(abs.passage.includes('## https://example.com/changelog') && abs.passage.includes('### /nested (score: 1)') && abs.passage.includes('## /also-ordinary') && abs.passage.endsWith('Still the same passage.'), `${label}: ordinary and nested headings stay in the passage: ${abs.passage}`);
            assert.equal(rel.url, 'https://guide.example/rel', `${label}: a relative heading resolves against the origin`);
            assert.equal(rel.score, null);
            assert.ok(balanced.passage.includes('## /fake-in-balanced (score: 1)') && balanced.passage.endsWith('After it.'), `${label}: a balanced fence keeps its separator and heading: ${balanced.passage}`);
            assert.ok(mixed.passage.includes('## /fake-shorter (score: 1)') && mixed.passage.includes('## /fake-mixed') && mixed.passage.endsWith('After it.'), `${label}: mixed and shorter fence markers are not hits: ${mixed.passage}`);
            assert.equal(clipped.passage, '```js\n' + 'x'.repeat(994), `${label}: the clipped passage is all of the clip and no more`);
            assert.equal(afterClip.score, 0.4, `${label}: a fence clipped at the limit does not hide the next hit`);
            assert.equal(afterClip.passage, 'Example:\n```\ncode\n```\nend.', `${label}: the placeholder heading is not folded into its neighbour`);
            assert.equal(last.score, 0.1, `${label}: a sibling after an invalid heading survives`);
            assert.equal(last.passage, 'Last.');
        }
        // agent::section-after-rule-and-clipped-entities: an ordinary thematic rule straight under a heading, then
        // a URL section heading, is not the renderers' separator (they always leave a blank line before `---`); a
        // section heading scored `(score: 1)` is not theirs either (they write two decimals). A passage clipped at
        // 1,000 characters of code that holds literal entities could be exactly 1,000 characters long, so its open
        // fence ends with it and does not swallow the next result's own fence and heading.
        const sectioned = companionSearchMarkdown('robots', [
            { url: '/ruled', score: 0.9, snippet: '# Guide\n---\n\n## /ruled/setup\n\nSetup steps.' },
            { url: '/scored-section', score: 0.8, snippet: 'Intro.\n\n---\n\n## /scored-section/setup (score: 1)\n\nMore steps.' },
            { url: '/clipped-entities', score: 0.5, snippet: '```html\n' + '&lt;b&gt;'.repeat(200) },
            { url: '/fenced-sibling', score: 0.4, snippet: 'Example:\n```\ncode\n```\nend.' },
            { url: '/last', score: 0.1, snippet: 'Last.' },
        ]);
        for (const [label, body] of [['LF', sectioned], ['CRLF', sectioned.replace(/\n/g, '\r\n')]]) {
            const out = await searchSite('https://guide.example', 'robots', { fetch: markdownFetch(body) });
            assert.deepEqual(out.results.map((r) => r.path), ['/ruled', '/scored-section', '/clipped-entities', '/fenced-sibling', '/last'], `${label}: no section heading is a hit and no sibling is lost; got ${JSON.stringify(out.results.map((r) => r.path))}`);
            const [ruled, scoredSection, clippedEntities, fencedSibling, last] = out.results;
            assert.equal(ruled.passage, '# Guide\n---\n\n## /ruled/setup\n\nSetup steps.', `${label}: the rule and section heading stay in their passage`);
            assert.equal(scoredSection.passage, 'Intro.\n\n---\n\n## /scored-section/setup (score: 1)\n\nMore steps.', `${label}: a heading not scored with two decimals is passage text`);
            assert.equal(clippedEntities.passage, ('```html\n' + '&lt;b&gt;'.repeat(200)).slice(0, 1000), `${label}: the clipped passage is all of the clip and no more`);
            assert.equal(fencedSibling.score, 0.4, `${label}: the fenced sibling keeps its own heading`);
            assert.equal(fencedSibling.passage, 'Example:\n```\ncode\n```\nend.', `${label}: the fenced sibling keeps its own passage`);
            assert.equal(last.passage, 'Last.');
        }
        const onlyInvalid = await searchSite('https://guide.example', 'robots', { fetch: markdownFetch(companionSearchMarkdown('robots', [{ url: 'https://{host}/x', snippet: 'p' }, { url: 'ftp://guide.example/file', snippet: 'q' }])) });
        assert.deepEqual(onlyInvalid.results, [], 'placeholder and non-web headings are dropped, never thrown as a raw TypeError');

        console.log('sdk agent: discover/fetchTwin/searchSite round-trip on a fixture host passed');
    } finally { await new Promise((resolve) => server.close(resolve)); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
