'use strict';
/**
 * `npm pack`, install the tarball into a fresh project (offline: the package has no runtime
 * dependencies), then require and import every subpath from there, as a consumer would.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { run } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// Node refuses to start a .cmd without a shell since the April 2024 fix (EINVAL on Windows).
const shell = process.platform === 'win32';
const pkg = require('../package.json');

run([
    ['the tarball installs and every subpath loads (CJS and ESM)', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-sdk-pack-'));
        try {
            const env = { ...process.env, npm_config_cache: path.join(tmp, '.npm-cache'), npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' };
            const out = execFileSync(npm, ['pack', '--json', '--pack-destination', tmp], { cwd: ROOT, env, encoding: 'utf8', shell });
            const info = JSON.parse(out)[0];
            const files = info.files.map((f) => f.path);
            for (const must of ['package.json', 'index.js', 'browser.js', 'LICENSE', 'README.md', 'CHANGELOG.md', 'src/core/client.js', 'src/jobs.js', 'src/tools.js', 'src/core/form.js', 'src/projects.js', 'src/vip.js', 'esm/vip.mjs', 'types/vip.d.ts', 'src/vibes.js', 'esm/vibes.mjs', 'types/vibes.d.ts', 'src/exchange.js', 'esm/exchange.mjs', 'types/exchange.d.ts', 'docs/exchange.md', 'src/bot.js', 'esm/bot.mjs', 'types/bot.d.ts', 'src/frame.js', 'esm/frame.mjs', 'types/frame.d.ts', 'src/cam/index.js', 'esm/cam.mjs', 'types/cam.d.ts', 'src/menu/index.js', 'esm/menu.mjs', 'types/menu.d.ts', 'src/service/index.js', 'esm/service.mjs', 'types/service.d.ts', 'docs/service.md', 'esm/core.mjs', 'esm/jobs.mjs', 'esm/tools.mjs', 'types/tools.d.ts', 'types/core.d.ts', 'types/contracts.d.ts', 'types/bundle.d.ts', 'src/resources.js', 'esm/resources.mjs', 'types/resources.d.ts', 'src/vision.js', 'esm/vision.mjs', 'types/vision.d.ts', 'src/redact.js', 'esm/redact.mjs', 'types/redact.d.ts', 'docs/redact.md', 'src/share.js', 'src/share/store.js', 'esm/share.mjs', 'types/share.d.ts', 'docs/share.md', 'src/locker.js', 'src/locker/seal.js', 'src/locker/server.js', 'esm/locker.mjs', 'esm/locker-server.mjs', 'types/locker.d.ts', 'types/locker-server.d.ts', 'types/locker-vectors.d.ts', 'esm/locker-vectors.mjs', 'docs/locker.md', 'src/streams.js', 'esm/streams.mjs', 'types/streams.d.ts', 'src/streaming.js', 'esm/streaming.mjs', 'types/streaming.d.ts', 'docs/streams.md', 'src/find.js', 'esm/find.mjs', 'types/find.d.ts', 'browser/openvibe-sdk.mjs']) {
                assert.ok(files.includes(must), `tarball contains ${must}`);
            }
            for (const f of ['src/broadcast.js', 'esm/broadcast.mjs', 'types/broadcast.d.ts']) {
                assert.ok(files.includes(f), `tarball contains ${f}`);
            }
            assert.ok(!files.some((f) => f.startsWith('test/') || f.startsWith('scripts/') || f.startsWith('.github/')), 'no tests or tooling in the tarball');

            const app = path.join(tmp, 'app');
            fs.mkdirSync(app);
            fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'sdk-consumer', version: '1.0.0', private: true }));
            execFileSync(npm, ['install', '--offline', '--no-package-lock', path.join(tmp, info.filename)], { cwd: app, env, stdio: 'pipe', shell });

            const subpaths = Object.keys(pkg.exports).filter((s) => s !== './package.json' && !s.endsWith('.mjs')).map((s) => (s === '.' ? 'openvibe-sdk' : `openvibe-sdk/${s.slice(2)}`));
            const script = `
                const assert = require('node:assert/strict');
                const specs = ${JSON.stringify(subpaths)};
                (async () => {
                    for (const s of specs) {
                        const c = require(s);
                        const e = await import(s);
                        assert.ok(Object.keys(c).length, s);
                        assert.equal(e.default, c, s);
                    }
                    const { createConnectionsClient } = require('openvibe-sdk/connections');
                    assert.equal(typeof createConnectionsClient, 'function');
                    assert.equal((await import('openvibe-sdk/connections')).createConnectionsClient, createConnectionsClient);
                    const { createClient } = require('openvibe-sdk/core');
                    const { createMockPlatform } = require('openvibe-sdk/testing');
                    const { createServiceTokenClient } = require('openvibe-sdk/auth');
                    const { createMediaClient } = require('openvibe-sdk/media');
                    const platform = createMockPlatform({ clients: { app: { secret: 's', grants: [['media.object.upload', 'openvibe.media', ['app']]] } }, mediaApps: { app: {} } });
                    const client = createClient({ fetch: platform.fetch, tokenProvider: createServiceTokenClient({ clientId: 'app', clientSecret: 's', fetch: platform.fetch }) });
                    const f = await createMediaClient(client, { app: 'app' }).upload('hi', { filename: 'a.txt' });
                    assert.match(f.key, /-a\\.txt$/);
                    assert.equal(require('openvibe-sdk/package.json').version, ${JSON.stringify(pkg.version)});
                    assert.equal(require('openvibe-sdk/core').SDK_VERSION, ${JSON.stringify(pkg.version)});
                    const bundle = await import('openvibe-sdk/browser/openvibe-sdk.mjs');
                    assert.equal(bundle.SDK_VERSION, ${JSON.stringify(pkg.version)});
                    const broadcast = require('openvibe-sdk/broadcast');
                    assert.equal(typeof broadcast.createBroadcastClient, 'function');
                    assert.equal((await import('openvibe-sdk/broadcast')).createBroadcastClient, broadcast.createBroadcastClient);
                    assert.equal(require('openvibe-sdk').broadcast, broadcast);
                    assert.equal((await import('openvibe-sdk')).broadcast, broadcast);
                    assert.equal(typeof bundle.broadcast.createBroadcastClient, 'function');
                    assert.equal(bundle.default.broadcast, bundle.broadcast);
                    assert.equal(typeof bundle.createClient().broadcast().list, 'function');
                    assert.equal(typeof bundle.jobs.createJobsClient, 'function');
                    assert.equal(typeof require('openvibe-sdk/find').createFindFake, 'function');
                    assert.equal(bundle.find.factText({ amount: 0.125, currency: 'USD' }), 'USD 0.125');
                    const built = bundle.streaming.createStreamingRegistry({ service: 'pack' });
                    const open = { id: 'source' }, ctx = { audience: 'public' };
                    const adapter = { tech: 'hls', latencyClass: 'low', offer: () => ({
                        url: 'https://video.example.test/hls', path: 'transcode', container: 'fmp4',
                    }) };
                    built.egress(adapter);
                    assert.equal(built.capabilities().transcode.allowed, false);
                    assert.deepEqual(built.offers(open, ctx).offers, []);
                    const optedIn = bundle.streaming.createStreamingRegistry({ service: 'pack', transcode: { allowed: true } }).egress(adapter);
                    assert.equal(optedIn.capabilities().transcode.allowed, true);
                    assert.equal(optedIn.offers(open, ctx).offers[0].path, 'transcode');
                    assert.equal(typeof bundle.tools.createToolsClient, 'function');
                    const { menuCard } = require('openvibe-sdk/menu');
                    const { createToolsClient } = require('openvibe-sdk/tools');
                    const tp = createMockPlatform({ tools: true });
                    const card = menuCard({ id: 'pack-card', site: 'pack', title: 'Pack', origin: 'https://pack.test', items: [] });
                    assert.equal(card.ttl_s, 300);
                    assert.equal(card.items.length, 0);
                    const ran = await createToolsClient(createClient({ fetch: tp.fetch })).run('jsonminify', { text: '{ "a": 1 }' });
                    assert.equal(ran.result.text, '{"a":1}');
                    assert.equal(typeof require.resolve('openvibe-sdk/browser/openvibe-sdk.mjs'), 'string');
                    console.log('consumer ok: ' + specs.length + ' subpaths + the browser bundle');
                })().catch((err) => { console.error(err); process.exit(1); });`;
            const res = execFileSync(process.execPath, ['-e', script], { cwd: app, encoding: 'utf8' });
            assert.match(res, new RegExp(`consumer ok: ${subpaths.length} subpaths \\+ the browser bundle`));
            assert.equal(subpaths.length, 157);   // broadcast is the 157th.   // agent is the 156th.   // streaming/graph is the 155th.   // find is the 154th.   // job-inputs and timed-pieces are the 152nd and 153rd.   // ai-training is the 151st.   // routes is the 150th.   // clips is the 149th.   // analytics-query is the 148th.   // connections is the 147th. Timeline is the 146th; analytics is the 145th.   // transcript is the 144th; frames is the 143rd.   // 0.219.0: speech is the 142nd.   // 0.219.0: streaming is the 141st.   // usernames is the 140th.   // 0.208.0: confirmations is the 139th.   // 0.204.0: standing is the 138th.   // 0.199.0: data-rights is the 137th.   // 0.198.0: operator is the 136th.   // 0.194.0: agents/local is the 135th.   // 0.193.0: checks is the 134th.   // 0.192.0: insights is the 133rd.   // 0.188.0: memory is the 132nd.   // 0.187.0: auth/delegated is the 131st.   // 0.183.0: code-mode is the 130th.   // 0.180.0: agents/group is the 129th.   // 0.179.0: agents/roads is the 128th.   // 0.178.0: markdown is the 127th.   // 0.177.0: mcp is the 126th.   // 0.176.0: svg is the 125th.   // 0.175.0: html is the 124th.   // 0.174.0: site is the 123rd.   // 0.172.0: friends is the 122nd.   // 0.165.0: agents/soul is the 121st.   // 0.164.0: ai-meter is the 120th.   // 0.163.0: agents/rules, agents/router and agents/metrics are the 117th to 119th.   // 0.162.0: agents/blueprint is the 116th.   // 0.160.0: agents/loop, agents/dispatch and agents/api are the 113th to 115th.   // 0.152.0 train: elements (#227) and ui-layout (#226) add the 110th and 111th;   // composer, feed and agents add the 104th-106th after user-card; the 0.148.0 train's codes, player and the rest bring 109; elements brings 110.
            assert.ok(!fs.existsSync(path.join(app, 'node_modules/openvibe-contracts')), 'the optional peer is not installed');
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }],
]);
