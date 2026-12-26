'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createClient, OpenVibeError } = require('../src/core');
const { createStreamingCapabilitiesClient } = require('../src/streaming-capabilities');
const ts = require('typescript');

const ANSWER = {
    service: 'live',
    ingest: [
        { kind: 'whip', codecs: ['h264', 'opus'], url: 'https://ingest.example/whip/session', enabled: true },
        { kind: 'rtmp', url: 'rtmp://ingest.example/app/live', enabled: true },
        { kind: 'srt' },
    ],
    egress: [
        { tech: 'webrtc', codecs: ['h264', 'opus'], latency_class: 'realtime', enabled: true },
        { tech: 'hls', latency_class: 'standard' },
    ],
    transcode: { allowed: true, targets: ['h264', 'vp9'] },
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

async function typeCheck() {
    const ROOT = path.join(__dirname, '..');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsdk-cap-'));
    const fixture = path.join(dir, 'fixture.ts');
    try {
        const imp = path.join(ROOT, 'types', 'streaming-capabilities').split(path.sep).join('/');
        fs.writeFileSync(fixture, [
            `import { StreamingCapabilities, StreamingCapabilitiesClient } from '${imp}';`,
            `declare const api: StreamingCapabilitiesClient;`,
            `const p: Promise<StreamingCapabilities> = api.capabilities();`,
            `const q: Promise<StreamingCapabilities> = api.capabilities('radio', { signal: undefined });`,
            `// @ts-expect-error latency classes are limited to the contract enum`,
            `const bad: StreamingCapabilities = { service: 'live', ingest: [], egress: [{ tech: 'hls', latency_class: 'fast' }] };`,
            `void [p, q, bad];`,
        ].join('\n'));
        const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
        const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        assert.deepStrictEqual(diags, [], 'the streaming-capabilities declarations compile as the runtime behaves');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

(async () => {
    assert.throws(() => createStreamingCapabilitiesClient(), TypeError);
    assert.throws(() => createStreamingCapabilitiesClient({}), TypeError);

    const seen = [];
    const make = (reply) => createClient({
        baseUrls: { live: 'https://live.example', radio: 'https://radio.example' },
        audiences: { live: 'openvibe.live', radio: 'openvibe.radio' },
        token: 'owner-token',
        retries: 0,
        fetch: async (url, init) => {
            seen.push({ url: String(url), init });
            return typeof reply === 'function' ? reply(seen[seen.length - 1]) : reply;
        },
    });
    const badResponse = (err) => err instanceof OpenVibeError && err.code === 'sdk.bad_response';

    // Valid answer: default service is live; contract shape returned verbatim.
    {
        seen.length = 0;
        const client = make(() => json(ANSWER));
        assert.strictEqual(typeof client.streamingCapabilities, 'function');
        const api = client.streamingCapabilities();
        assert.strictEqual(Object.isFrozen(api), true);
        assert.deepStrictEqual(await api.capabilities(), ANSWER);
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, 'https://live.example/api/v1/streaming/capabilities');
        assert.strictEqual(url.search, '?service=live');
        assert.strictEqual(seen[0].init.method, 'GET');
        assert.strictEqual(new Headers(seen[0].init.headers).get('authorization'), null, 'the owner token is not sent');
        assert.strictEqual(seen[0].init.credentials, 'omit');
    }

    // Explicit service: audience and host follow the service name.
    {
        seen.length = 0;
        const radio = { ...ANSWER, service: 'radio' };
        const client = make(() => json(radio));
        assert.deepStrictEqual(await client.streamingCapabilities().capabilities('radio'), radio);
        const url = new URL(seen[0].url);
        assert.strictEqual(url.origin + url.pathname, 'https://radio.example/api/v1/streaming/capabilities');
        assert.strictEqual(url.search, '?service=radio');
    }

    // Bad service names never reach the wire.
    for (const service of ['', 'a', 'Live', '-live', 'live_1', 'live example', 7, null]) {
        seen.length = 0;
        const client = make(() => json(ANSWER));
        await assert.rejects(() => client.streamingCapabilities().capabilities(service), TypeError, `service ${JSON.stringify(service)}`);
        assert.strictEqual(seen.length, 0, `no fetch for service ${JSON.stringify(service)}`);
    }

    // Malformed answers fail contract validation as sdk.bad_response.
    const mutated = (label, body) => ({ label, body });
    const cases = [
        mutated('service echo mismatch', { ...ANSWER, service: 'radio' }),
        mutated('extra top-level key', { ...ANSWER, extra: true }),
        mutated('missing egress', { service: 'live', ingest: [] }),
        mutated('ingest item extra key', { ...ANSWER, ingest: [{ kind: 'srt', note: 'x' }] }),
        mutated('uppercase kind', { ...ANSWER, ingest: [{ kind: 'WHIP' }] }),
        mutated('whip over plain http', { ...ANSWER, ingest: [{ kind: 'whip', url: 'http://ingest.example/whip' }] }),
        mutated('rtmp kind with https url', { ...ANSWER, ingest: [{ kind: 'rtmp', url: 'https://ingest.example/app' }] }),
        mutated('short endpoint url', { ...ANSWER, ingest: [{ kind: 'webrtc', url: 'wss://x' }] }),
        mutated('uppercase codec', { ...ANSWER, ingest: [{ kind: 'whip', codecs: ['H264'] }] }),
        mutated('non-boolean ingest enabled', { ...ANSWER, ingest: [{ kind: 'srt', enabled: 'yes' }] }),
        mutated('unknown latency class', { ...ANSWER, egress: [{ tech: 'hls', latency_class: 'fast' }] }),
        mutated('non-boolean egress enabled', { ...ANSWER, egress: [{ tech: 'hls', enabled: 1 }] }),
        mutated('uppercase transcode target', { ...ANSWER, transcode: { allowed: true, targets: ['VP9'] } }),
        mutated('transcode extra key', { ...ANSWER, transcode: { allowed: true, quality: 'high' } }),
        mutated('ingest over the cap', { ...ANSWER, ingest: Array.from({ length: 33 }, () => ({ kind: 'srt' })) }),
    ];
    for (const { label, body } of cases) {
        const client = make(() => json(body));
        await assert.rejects(() => client.streamingCapabilities().capabilities('live'), badResponse, label);
    }

    // Transport-level failures: non-200 surfaces the core error; a 200 non-JSON body is a bad response.
    {
        const client = make(() => json({ error: 'down' }, 503));
        await assert.rejects(() => client.streamingCapabilities().capabilities('live'), OpenVibeError);
    }
    {
        const client = make(() => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }));
        await assert.rejects(() => client.streamingCapabilities().capabilities('live'), badResponse);
    }

    // 'constructor' (the one Object.prototype name the contract's kind pattern allows) is an ordinary kind: no scheme table entry, no TypeError.
    {
        const odd = { ...ANSWER, ingest: [{ kind: 'constructor', url: 'https://ingest.example/odd' }, { kind: 'constructor', url: 'rtmp://ingest.example/odd' }] };
        const client = make(() => json(odd));
        assert.deepStrictEqual(await client.streamingCapabilities().capabilities('live'), odd);
    }

    // The discovery GET is credential-free on every client build: no SDK token, no Authorization or Cookie, no reauth.
    const { pathToFileURL } = require('url');
    const bundle = await import(pathToFileURL(path.join(__dirname, '..', 'browser', 'openvibe-sdk.mjs')).href);
    for (const [label, build] of [['node', createClient], ['bundle', bundle.createClient]]) {
        const sent = [];
        let tokenCalls = 0;
        let invalidations = 0;
        const answers = [];
        const options = (headers) => ({
            baseUrls: { live: 'https://live.example' },
            headers,
            tokenProvider: {
                getToken: async () => { tokenCalls++; return 'owner-token'; },
                invalidate: async () => { invalidations++; },
            },
            retries: 0, autoDiscover: false,
            fetch: async (url, init) => { sent.push({ url: String(url), init }); return answers.shift()(); },
        });
        // plain: only the SDK's bearer token; configured: explicit headers; bound: context headers from an incoming request.
        const plain = build(options({ 'X-Kept': 'yes' }));
        const configured = build(options({ Authorization: 'Bearer configured-owner', Cookie: 'sid=configured', 'X-Kept': 'yes' }));
        const bound = plain.withContext({ headers: { authorization: 'Bearer context-owner', cookie: 'sid=context' } });
        for (const [which, client] of [['plain', plain], ['configured', configured], ['bound', bound]]) {
            const at = `${label}/${which}`;
            sent.length = 0;
            answers.push(() => json(ANSWER));
            assert.deepStrictEqual(await client.streamingCapabilities().capabilities(), ANSWER, at);
            assert.strictEqual(sent.length, 1, `${at}: one request`);
            const headers = new Headers(sent[0].init.headers);
            assert.strictEqual(headers.get('authorization'), null, `${at}: no Authorization`);
            assert.strictEqual(headers.get('cookie'), null, `${at}: no Cookie`);
            assert.strictEqual(headers.get('x-kept'), 'yes', `${at}: other configured headers still go`);
            assert.strictEqual(sent[0].init.credentials, 'omit', `${at}: no browser-managed credentials`);
        }
        assert.strictEqual(tokenCalls, 0, `${label}: the token provider is never asked`);
        // A 401 is the caller's answer: sent once, no token looked up or invalidated.
        sent.length = 0;
        answers.push(() => json({ type: 'about:blank', title: 'no', status: 401 }, 401));
        answers.push(() => json(ANSWER));
        await assert.rejects(() => plain.streamingCapabilities().capabilities(), (err) => err && err.name === 'OpenVibeError' && err.status === 401, `${label}: 401 surfaces`);
        assert.strictEqual(sent.length, 1, `${label}: a 401 is not sent twice`);
        assert.strictEqual(invalidations, 0, `${label}: no token invalidated`);
        assert.strictEqual(tokenCalls, 0, `${label}: no token looked up`);
        answers.length = 0;

        // An inherited name is not a service origin: refused before any fetch, never a relative URL.
        sent.length = 0;
        await assert.rejects(() => plain.streamingCapabilities().capabilities('constructor'), { code: 'sdk.unknown_service' }, `${label}: capabilities('constructor')`);
        for (const service of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
            await assert.rejects(() => plain.origin(service), { code: 'sdk.unknown_service' }, `${label}: origin(${service})`);
            await assert.rejects(() => plain.json({ service, path: '/x', auth: false }), { code: 'sdk.unknown_service' }, `${label}: json(${service})`);
            assert.strictEqual(plain.audienceOf(service), `openvibe.${service}`, `${label}: audienceOf(${service}) ignores inherited names`);
        }
        assert.strictEqual(sent.length, 0, `${label}: no fetch for an inherited name`);
    }

    await typeCheck();
    console.log('streaming-capabilities: valid answers pass, bad services stay local, malformed answers are sdk.bad_response');
})().catch((err) => { console.error(err); process.exit(1); });
