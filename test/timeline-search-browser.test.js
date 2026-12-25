'use strict';
// Plan card 324: timeline(id).search() must be the same operation in every build a person installs. The
// cases run, by package name, on the Node export (require('openvibe-sdk')), its ESM import, the packaged
// browser bundle (openvibe-sdk/browser/openvibe-sdk.mjs) and, in a child started with
// --conditions=browser, the package's `browser` condition as a site bundler resolves it. Every build must
// send the same request and give the same answer or the same error as the Node client, case by case.
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const OBJECT = 'med_00000000000000000000000000';
const DAY = 24 * 3600 * 1000;
const answer = {
    object_id: OBJECT, revision: 7, query: 'launch countdown', from_ms: 0, to_ms: 60000,
    tracks: { transcript: { available: true }, sound: { available: false, reason: 'transcript_missing' }, markers: { available: true } },
    matches: [
        { kind: 'transcript', at_ms: 1200, end_ms: 3400, text: 'we begin the launch countdown now' },
        { kind: 'marker', at_ms: 5000, marker_kind: 'chapter', label: 'Launch' },
    ],
    truncated: false,
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
});
const problem = (status, code) => json({ type: `https://openvibe.network/problems/${code}`, title: code, status, code }, status);

// [name, call(timeline), reply]: reply is what the stub Media answers (a function of nothing).
const CASES = [
    ['the full query', (t) => t.search({ q: 'launch countdown', kinds: ['transcript', 'markers'], from: 0, to: 60000, limit: 10 }), () => json(answer)],
    ['q only, trimmed', (t) => t.search({ q: '  launch countdown ' }), () => json(answer)],
    ['a window of exactly 30 days', (t) => t.search({ q: 'launch countdown', to: 30 * DAY }), () => json({ ...answer, to_ms: 30 * DAY })],
    ['only from', (t) => t.search({ q: 'launch countdown', from: 0 }), () => json(answer)],
    ...[
        ['no q', {}], ['empty q', { q: '' }], ['blank q', { q: '  ' }], ['q too long', { q: 'x'.repeat(121) }], ['q not text', { q: 42 }],
        ['kinds not a list', { q: 'a', kinds: 'transcript' }], ['no kinds', { q: 'a', kinds: [] }], ['an unknown kind', { q: 'a', kinds: ['vision'] }],
        ['a repeated kind', { q: 'a', kinds: ['sound', 'sound'] }], ['a negative from', { q: 'a', from: -1 }], ['a fractional from', { q: 'a', from: 1.5 }],
        ['an empty window', { q: 'a', from: 100, to: 100 }], ['a window over 30 days', { q: 'a', from: 0, to: 31 * DAY }],
        ['only to, over 30 days from 0', { q: 'a', to: 31 * DAY }], ['limit 0', { q: 'a', limit: 0 }], ['limit 51', { q: 'a', limit: 51 }],
        ['the signal in the query', { q: 'a', signal: new AbortController().signal }], ['a misspelt bound', { q: 'a', from_ms: 0 }],
        ['an unknown option', { q: 'a', cursor: 'abcdefgh' }],
        ['half a character in q', { q: 'launch \uD83D' }], ['a lone low surrogate in q', { q: '\uDE80 launch' }],
    ].map(([why, opts]) => [`refuses ${why}`, (t) => t.search(opts), () => json(answer)]),
    ['an aborted call', (t) => t.search({ q: 'launch countdown' }, { signal: AbortSignal.abort() }), () => json(answer)],
    ...[
        ['a tracks list', { ...answer, tracks: [{ kind: 'transcript', available: true }] }],
        ['a plural markers match', { ...answer, matches: [{ kind: 'markers', at_ms: 5000, marker_kind: 'chapter' }] }],
        ['a transcript match without text', { ...answer, matches: [{ kind: 'transcript', at_ms: 1, end_ms: 2 }] }],
        ['another object', { ...answer, object_id: 'med_11111111111111111111111111' }],
        ['another query', { ...answer, query: 'launch' }],
    ].map(([why, body]) => [`refuses an answer with ${why}`, (t) => t.search({ q: 'launch countdown' }), () => json(body)]),
    ['an HTML page', (t) => t.search({ q: 'launch countdown' }), () => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })],
    ['Media hides the object', (t) => t.search({ q: 'launch countdown' }), () => problem(404, 'resource.not_found')],
    ['Media refuses the query', (t) => t.search({ q: 'launch countdown' }), () => problem(400, 'timeline.invalid_query')],
    ['Media is down', (t) => t.search({ q: 'launch countdown' }), () => problem(503, 'timeline.unavailable')],
];

// One build's story: per case, what reached the stub and what the caller got back.
async function story(sdk) {
    const sent = [];
    let reply = null;
    const client = sdk.createClient({
        baseUrls: { media: 'https://media.example' }, audiences: { media: 'openvibe.media' }, token: 'owner-token', retries: 0,
        fetch: async (url, init = {}) => {
            const u = new URL(String(url));
            sent.push({ path: u.pathname, query: u.search, method: init.method || 'GET', credentials: init.credentials,
                redirect: init.redirect, authorization: new Headers(init.headers).has('authorization') });
            return reply();
        },
    });
    const out = [];
    // The per-object facade binds the same search; it must answer exactly as client.timeline(id) does.
    for (const [via, timeline] of [['timeline', client.timeline(OBJECT)], ['media facade', client.media(OBJECT).timeline]]) {
        if (typeof timeline.search !== 'function') { out.push({ via, missing: 'search' }); continue; }
        for (const [name, call, answerWith] of CASES) {
            sent.length = 0;
            reply = answerWith;
            let result;
            try { result = { value: await call(timeline) }; } catch (err) { result = { error: err.constructor.name, code: err.code ?? null }; }
            out.push({ via, name, sent: sent.slice(), ...result });
        }
    }
    return JSON.parse(JSON.stringify(out)); // the browser-condition child reports as JSON, so compare as JSON
}

if (process.env.OV_SEARCH_BROWSER_CHILD) {
    // Started with --conditions=browser: the package name resolves the way a site bundler resolves it.
    (async () => {
        const cjs = require('openvibe-sdk');
        const esm = await import('openvibe-sdk');
        process.stdout.write(JSON.stringify({
            resolved: path.relative(ROOT, require.resolve('openvibe-sdk')),
            cjs: await story(cjs), esm: await story(esm.default ?? esm),
        }));
    })().catch((err) => { console.error(err); process.exit(1); });
    return;
}

function typeCheck() {
    const ts = require('typescript');
    const fs = require('fs');
    const os = require('os');
    // The declarations the two package imports name, so a site and a server are typed alike.
    assert.strictEqual(pkg.exports['.'].types, './types/index.d.ts');
    assert.strictEqual(pkg.exports['./browser/openvibe-sdk.mjs'].types, './types/bundle.d.ts');
    const at = (file) => path.join(ROOT, 'types', file).split(path.sep).join('/');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-timeline-search-types-'));
    try {
        const fixture = path.join(dir, 'fixture.ts');
        fs.writeFileSync(fixture, [
            `import { createClient as nodeClient } from '${at('index')}';`,
            `import { createClient as browserClient } from '${at('bundle')}';`,
            `import type { TimelineSearchResult } from '${at('timeline')}';`,
            `const id = '${OBJECT}';`,
            `const a: Promise<TimelineSearchResult> = nodeClient().timeline(id).search({ q: 'a' }, { signal: new AbortController().signal });`,
            `const b: Promise<TimelineSearchResult> = browserClient().timeline(id).search({ q: 'a', kinds: ['markers'], from: 0, to: 10, limit: 5 });`,
            `const c: Promise<TimelineSearchResult> = browserClient().media(id).timeline.search({ q: 'a' });`,
            `// @ts-expect-error the signal is the second argument`,
            `browserClient().timeline(id).search({ q: 'a', signal: new AbortController().signal });`,
            `// @ts-expect-error the window bounds are from and to`,
            `nodeClient().timeline(id).search({ q: 'a', from_ms: 0 });`,
            `void [a, b, c];`,
        ].join('\n'));
        const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'] });
        const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        assert.deepStrictEqual(diags, [], 'search is typed the same on the Node and browser imports');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const refused = (name) => name.startsWith('refuses ') && !name.startsWith('refuses an answer');

(async () => {
    assert.strictEqual(require.resolve('openvibe-sdk'), path.join(ROOT, pkg.exports['.'].default.slice(2)), 'require(openvibe-sdk) is the Node export');
    const node = await story(require('openvibe-sdk'));

    // The Node client itself, against what Media serves (server/timelines/search.js).
    const by = (via, name) => node.find((c) => c.via === via && c.name === name);
    for (const via of ['timeline', 'media facade']) {
        const full = by(via, 'the full query');
        assert.deepStrictEqual(full.value, answer, `${via}: the full query is answered`);
        assert.deepStrictEqual(full.sent, [{ path: `/v1/timelines/${OBJECT}/search`, method: 'GET', credentials: 'omit', redirect: 'manual', authorization: true,
            query: '?q=launch+countdown&kinds=transcript%2Cmarkers&from=0&to=60000&limit=10' }], `${via}: the full query on the wire`);
        assert.strictEqual(by(via, 'q only, trimmed').sent[0].query, '?q=launch+countdown', `${via}: q is trimmed`);
        assert.strictEqual(by(via, 'a window of exactly 30 days').sent[0].query, `?q=launch+countdown&to=${30 * DAY}`, `${via}: 30 days is allowed`);
        for (const c of node.filter((x) => x.via === via && refused(x.name))) {
            assert.deepStrictEqual([c.error, c.sent.length], ['TypeError', 0], `${via}: ${c.name}, before sending`);
        }
        assert.deepStrictEqual([by(via, 'an aborted call').code, by(via, 'an aborted call').sent.length], ['sdk.aborted', 0], `${via}: an aborted call sends nothing`);
        for (const c of node.filter((x) => x.via === via && (x.name.startsWith('refuses an answer') || x.name === 'an HTML page'))) {
            assert.strictEqual(c.code, 'sdk.bad_response', `${via}: ${c.name}`);
        }
        assert.strictEqual(by(via, 'Media hides the object').code, 'resource.not_found', `${via}: a hidden object is an error, not an empty search`);
        assert.strictEqual(by(via, 'Media refuses the query').code, 'timeline.invalid_query', `${via}: a refused query is an error`);
        assert.strictEqual(by(via, 'Media is down').code, 'timeline.unavailable', `${via}: an outage is an error, not no matches`);
    }

    // Every other build answers exactly as the Node client does.
    const child = spawnSync(process.execPath, ['--conditions=browser', __filename], {
        cwd: ROOT, env: { ...process.env, OV_SEARCH_BROWSER_CHILD: '1' }, encoding: 'utf8', timeout: 60000,
    });
    assert.strictEqual(child.status, 0, `the browser-condition run: ${child.stderr}`);
    const browser = JSON.parse(child.stdout);
    assert.strictEqual(browser.resolved, pkg.exports['.'].browser.slice(2), 'the browser condition resolves openvibe-sdk to browser.js');
    const builds = [
        ['ESM import', await story(await import('openvibe-sdk'))],
        ['browser bundle', await story(await import('openvibe-sdk/browser/openvibe-sdk.mjs'))],
        ['browser condition (require)', browser.cjs],
        ['browser condition (import)', browser.esm],
    ];
    for (const [label, cases] of builds) {
        assert.strictEqual(cases.length, node.length, `${label}: the same cases ran (${JSON.stringify(cases.filter((c) => c.missing))})`);
        cases.forEach((c, i) => assert.deepStrictEqual(c, node[i], `${label}: ${c.via}: ${c.name} matches the Node client`));
    }

    typeCheck();
    console.log(`timeline-search-browser.test.js passed: ${node.length} cases alike on node, ${builds.map(([l]) => l).join(', ')}`);
})().catch((err) => { console.error(err); process.exit(1); });
