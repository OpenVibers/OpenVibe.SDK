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

    await typeCheck();
    console.log('streaming-capabilities: valid answers pass, bad services stay local, malformed answers are sdk.bad_response');
})().catch((err) => { console.error(err); process.exit(1); });
