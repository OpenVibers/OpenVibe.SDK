'use strict';
/**
 * openvibe-sdk/space deploys in pieces (12-12: Cloudflare refuses a request over 100 MB in front of openvibe.space).
 * A fake Space that refuses what the real one refuses (sizes, sha256s, part numbers, part sizes, unknown files) checks
 * deployFiles, the folder and archive sources, resume after a stop, retries, progress, and the openvibe-space CLI.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { createClient } = require('../src/core');
const { createSpaceClient } = require('../src/space');
const { filesFromDirectory, filesFromArchive } = require('../src/space-files');
const cli = require('../bin/openvibe-space');

const MiB = 1048576;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function fakeSpace() {
    const st = { known: new Set(), uploads: new Map(), stored: new Map(), deploys: new Map(), calls: [], failOnce: new Set(), dropOnce: new Set(), finishPending: 1, seq: 0 };
    const problem = (res, status, code, extra = {}) => { res.writeHead(status, { 'content-type': 'application/problem+json' }); res.end(JSON.stringify({ status, code, detail: code, ...extra })); };
    const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const view = (u) => {
        const required = u.required.map((r) => {
            const row = { sha256: r.sha256, size: r.size, done: u.files.has(r.sha256) };
            const parts = Math.max(1, Math.ceil(r.size / u.part_bytes));
            if (parts > 1) { row.parts = parts; row.parts_received = row.done ? [] : [...(u.parts.get(r.sha256) || new Map()).keys()].sort((a, b) => a - b); }
            return row;
        });
        const missing = required.filter((r) => !r.done);
        return { id: u.id, state: u.state, part_bytes: u.part_bytes, required, missing: missing.length, missing_bytes: missing.reduce((n, r) => n + r.size, 0), deploy_id: u.deploy_id || null, failure: null };
    };
    const publish = (u) => {
        const id = `dpl_${++st.seq}`;
        for (const r of u.required) { st.known.add(r.sha256); st.stored.set(r.sha256, u.files.get(r.sha256)); }
        st.deploys.set(id, { id, file_count: u.list.length, active: Boolean(u.activate), source: 'files', files: u.list });
        u.state = 'done'; u.deploy_id = id;
        return id;
    };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks);
            const url = new URL(req.url, 'http://x');
            st.calls.push(`${req.method} ${url.pathname}`);
            if (req.headers.authorization !== 'Bearer t0k') return problem(res, 401, 'auth.required');
            const key = `${req.method} ${url.pathname}`;
            if (st.drops && st.drops[key] > 0) { st.drops[key]--; req.socket.destroy(); return; }
            if (st.failOnce.has(key)) { st.failOnce.delete(key); return problem(res, 503, 'upload.busy'); }
            let m;
            if (req.method === 'POST' && (m = /^\/api\/v1\/sites\/([^/]+)\/deploys$/.exec(url.pathname))) {
                if (!/^application\/json/.test(req.headers['content-type'] || '')) return problem(res, 415, 'test.json_only');
                const b = JSON.parse(body.toString());
                for (const f of b.files) if (!/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size)) return problem(res, 422, 'deploy.invalid_file');
                const fresh = new Map();
                for (const f of b.files) if (!st.known.has(f.sha256)) fresh.set(f.sha256, f.size);
                if (!fresh.size) { const id = `dpl_${++st.seq}`; st.deploys.set(id, { id }); return json(res, 201, { deploy: { id }, activated: Boolean(b.activate && !b.preview), preview: b.preview ? { deploy_id: id, expires_at: '2026-12-20T00:00:00Z' } : null, url: 'https://s.openvibe.website/' }); }
                const pb = Math.min(64 * MiB, Math.max(5 * MiB, Number(b.part_bytes) || 32 * MiB));
                const u = { id: `upl_${++st.seq}`, state: 'open', part_bytes: pb, list: b.files, required: [...fresh].map(([s, n]) => ({ sha256: s, size: n })), files: new Map(), parts: new Map(), activate: b.activate, preview: Boolean(b.preview) };
                st.uploads.set(u.id, u);
                return json(res, 202, { upload: view(u) });
            }
            if ((m = /^\/api\/v1\/uploads\/([^/]+)(\/.*)?$/.exec(url.pathname))) {
                const u = st.uploads.get(m[1]);
                if (!u) return problem(res, 404, 'upload.not_found');
                const rest = m[2] || '';
                if (req.method === 'GET' && !rest) return json(res, 200, { upload: view(u) });
                if (u.state === 'done' && rest !== '/finish') return problem(res, 409, 'upload.done');
                let p;
                if (req.method === 'PUT' && (p = /^\/files\/([0-9a-f]{64})(?:\/parts\/(\d+))?$/.exec(rest))) {
                    const r = u.required.find((x) => x.sha256 === p[1]);
                    if (!r) return problem(res, 404, 'upload.file_unknown');
                    const parts = Math.max(1, Math.ceil(r.size / u.part_bytes));
                    if (!p[2]) {
                        if (parts > 1) return problem(res, 422, 'upload.use_parts');
                        if (body.length !== r.size || sha(body) !== r.sha256) return problem(res, 422, 'upload.sha256_mismatch');
                        u.files.set(r.sha256, body);
                        return json(res, 200, { sha256: r.sha256, done: true });
                    }
                    const n = Number(p[2]);
                    if (n < 1 || n > parts) return problem(res, 422, 'upload.part_number');
                    const want = n < parts ? u.part_bytes : r.size - u.part_bytes * (parts - 1);
                    if (body.length !== want) return problem(res, 422, 'upload.part_size');
                    if (req.headers['x-ov-part-sha256'] && req.headers['x-ov-part-sha256'] !== sha(body)) return problem(res, 422, 'upload.part_sha256');
                    if (!u.parts.has(r.sha256)) u.parts.set(r.sha256, new Map());
                    u.parts.get(r.sha256).set(n, body);
                    if (u.parts.get(r.sha256).size === parts) {
                        const whole = Buffer.concat([...u.parts.get(r.sha256)].sort((a, b) => a[0] - b[0]).map((x) => x[1]));
                        u.parts.delete(r.sha256);
                        if (sha(whole) !== r.sha256) return problem(res, 422, 'upload.sha256_mismatch');
                        u.files.set(r.sha256, whole);
                    }
                    return json(res, 200, { sha256: r.sha256, done: u.files.has(r.sha256) });
                }
                if (req.method === 'POST' && rest === '/files') {
                    const boundary = /boundary=(.+)$/.exec(req.headers['content-type'] || '');
                    if (!boundary) return problem(res, 400, 'upload.invalid_multipart');
                    const received = [];
                    const problems = [];
                    const sep = Buffer.from(`--${boundary[1]}`);
                    let at = body.indexOf(sep);
                    while (at >= 0) {
                        const next = body.indexOf(sep, at + sep.length);
                        if (next < 0) break;
                        const part = body.subarray(at + sep.length + 2, next - 2);
                        const headEnd = part.indexOf('\r\n\r\n');
                        const head = part.subarray(0, headEnd).toString();
                        const data = part.subarray(headEnd + 4);
                        const name = /filename="([^"]+)"/.exec(head)[1];
                        const r = u.required.find((x) => x.sha256 === name);
                        if (!r || data.length !== r.size || data.length > u.part_bytes || sha(data) !== name) problems.push({ sha256: name, code: 'upload.refused' });
                        else { u.files.set(name, Buffer.from(data)); received.push(name); }
                        at = next;
                    }
                    return json(res, 200, { received, problems });
                }
                if (req.method === 'POST' && rest === '/finish') {
                    if (u.state === 'done') return json(res, 201, { deploy: { id: u.deploy_id }, activated: Boolean(u.activate) });
                    const missing = u.required.filter((r) => !u.files.has(r.sha256));
                    if (missing.length) return problem(res, 409, 'upload.incomplete', { missing });
                    if (st.finishPending > 0) { st.finishPending--; u.state = 'finishing'; setTimeout(() => publish(u), 50); return json(res, 202, { upload: { ...view(u), state: 'finishing' } }); }
                    const id = publish(u);
                    return json(res, 201, { deploy: { id }, activated: Boolean(u.activate && !u.preview), preview: u.preview ? { deploy_id: id, expires_at: '2026-12-20T00:00:00Z' } : null, url: 'https://s.openvibe.website/' });
                }
                if (req.method === 'DELETE' && !rest) { u.state = 'cancelled'; return json(res, 200, { cancelled: true }); }
            }
            if (req.method === 'GET' && (m = /^\/api\/v1\/deploys\/([^/]+)$/.exec(url.pathname))) {
                const d = st.deploys.get(m[1]);
                return d ? json(res, 200, { deploy: d }) : problem(res, 404, 'deploy.not_found');
            }
            problem(res, 404, 'test.no_route');
        });
    });
    return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ st, server, url: `http://127.0.0.1:${server.address().port}` })));
}

const checks = [];
const check = (name, fn) => checks.push([name, fn]);

(async () => {
    const f = await fakeSpace();
    const space = createSpaceClient(createClient({ baseUrls: { space: f.url }, token: 't0k', retries: 2 }), { baseUrl: f.url });
    const big = crypto.randomBytes(11 * MiB + 777);       // 3 parts of 5 MiB
    const medium = crypto.randomBytes(3 * MiB);           // whole, alone
    const smalls = Array.from({ length: 40 }, (_, i) => ({ path: `s/${i}.txt`, data: Buffer.from(`small file ${i}`) }));
    const files = [{ path: 'index.html', data: '<h1>hi</h1>' }, { path: 'big.mp4', data: big }, { path: 'medium.png', data: medium }, ...smalls];

    check('deployFiles sends the list, then small files together, medium ones whole, large ones in parts, and publishes', async () => {
        f.st.failOnce.add('PUT /api/v1/uploads/upl_1/files/' + sha(big) + '/parts/2');
        f.st.drops = { 'GET /api/v1/uploads/upl_1': 4 };     // 0.207.1: reads dropped while Space publishes (past the core's own 2 retries)
        const seen = [];
        const r = await space.deploys.deployFiles('sit_1', files, { activate: true, partBytes: 5 * MiB, onProgress: (p) => seen.push(p) });
        assert.ok(r.deploy && r.deploy.id, JSON.stringify(r));
        assert.strictEqual(r.upload_id, 'upl_1');
        assert.strictEqual(r.sent_files, files.length);
        assert.strictEqual(r.sent_bytes, files.reduce((n, x) => n + Buffer.byteLength(x.data), 0));
        assert.strictEqual(f.st.stored.get(sha(big)).equals(big), true, 'the big file arrived whole and in order');
        const puts = f.st.calls.filter((c) => c.startsWith('PUT'));
        assert.strictEqual(puts.filter((c) => c.includes('/parts/')).length, 4, '3 parts, one sent twice after a 503');
        assert.strictEqual(f.st.calls.filter((c) => c === 'POST /api/v1/uploads/upl_1/files').length, 1, '41 small files went in one request');
        assert.ok(f.st.calls.filter((c) => c === 'GET /api/v1/uploads/upl_1').length >= 2, 'a 202 finish is followed by reading the upload, again after a dropped read');
        assert.strictEqual(r.activated, true, 'a deploy made live while we waited says so');
        assert.ok(!r.deploy.files, 'without its whole file list');
        const phases = [...new Set(seen.map((p) => p.phase))];
        assert.deepStrictEqual(phases, ['hashing', 'checking', 'sending', 'publishing', 'done']);
        const sending = seen.filter((p) => p.phase === 'sending' && p.done > 0);
        assert.ok(sending.every((p, i) => i === 0 || p.done >= sending[i - 1].done), 'bytes only go up');
        assert.ok(sending.some((p) => p.speed > 0 && p.eta != null), 'speed and an ETA are reported');
    });

    check('a redeploy of what Space has sends nothing', async () => {
        const before = f.st.calls.length;
        const r = await space.deploys.deployFiles('sit_1', files, { activate: true });
        assert.strictEqual(r.sent_files, 0);
        assert.strictEqual(r.upload_id, null);
        assert.deepStrictEqual(f.st.calls.slice(before), ['POST /api/v1/sites/sit_1/deploys']);
    });

    check('a stopped deploy names its upload, and resume sends only what is missing', async () => {
        const fresh = crypto.randomBytes(12 * MiB);
        const list = [{ path: 'index.html', data: '<h1>v2</h1>' }, { path: 'v2.mp4', data: fresh }];
        const ctrl = new AbortController();
        let err = null;
        try {
            await space.deploys.deployFiles('sit_1', list, { partBytes: 5 * MiB, concurrency: 1, signal: ctrl.signal, onProgress: (p) => { if (p.phase === 'sending' && p.done >= 5 * MiB) ctrl.abort(); } });
        } catch (e) { err = e; }
        assert.ok(err, 'it stopped');
        assert.match(String(err.upload_id), /^upl_/);
        const u = f.st.uploads.get(err.upload_id);
        const sentBefore = f.st.calls.filter((c) => c.startsWith(`PUT /api/v1/uploads/${err.upload_id}`)).length;
        const r = await space.deploys.deployFiles('sit_1', list, { resume: err.upload_id });
        assert.ok(r.deploy.id);
        const sentAfter = f.st.calls.filter((c) => c.startsWith(`PUT /api/v1/uploads/${err.upload_id}`)).length;
        assert.ok(sentAfter - sentBefore <= 3, `resume sent ${sentAfter - sentBefore} pieces`);
        assert.ok(f.st.stored.get(sha(fresh)).equals(fresh));
        assert.strictEqual(u.state, 'done');
    });

    check('a folder: hidden, linked and special files are left out (and said), .well-known kept; an archive likewise', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsp-'));
        const site = path.join(dir, 'dist');
        fs.mkdirSync(path.join(site, 'css'), { recursive: true });
        fs.mkdirSync(path.join(site, '.well-known'));
        fs.mkdirSync(path.join(site, '.git'));
        fs.writeFileSync(path.join(site, 'index.html'), '<h1>folder</h1>');
        fs.writeFileSync(path.join(site, 'css', 'a.css'), 'a{}');
        fs.writeFileSync(path.join(site, '.DS_Store'), 'x');
        fs.writeFileSync(path.join(site, '.git', 'HEAD'), 'ref');
        fs.writeFileSync(path.join(site, '.well-known', 'security.txt'), 'Contact: x');
        fs.symlinkSync(path.join(site, 'index.html'), path.join(site, 'link.html'));
        const skipped = [];
        const list = await filesFromDirectory(site, { onSkip: (p, why) => skipped.push(`${p}:${why}`) });
        assert.deepStrictEqual(list.map((x) => x.path), ['.well-known/security.txt', 'css/a.css', 'index.html']);
        assert.deepStrictEqual(skipped.sort(), ['.DS_Store:hidden', '.git:hidden', 'link.html:link']);
        assert.strictEqual(list[2].sha256, sha(Buffer.from('<h1>folder</h1>')));
        assert.strictEqual(Buffer.from(await list[2].read(4, 10)).toString(), 'folder');
        const tgz = path.join(dir, 'site.tar.gz');
        execFileSync('tar', ['-czf', tgz, '-C', dir, 'dist']);
        const fromTar = filesFromArchive(fs.readFileSync(tgz));
        assert.deepStrictEqual(fromTar.map((x) => x.path).sort(), ['.well-known/security.txt', 'css/a.css', 'index.html'], 'the shared top folder (dist/) is taken off');
        const r = await space.deploys.deployDirectory('sit_1', site, { activate: true });
        assert.ok(r.deploy.id);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    check('uploadFiles over 90 MiB switches to pieces by itself', async () => {
        const huge = Buffer.alloc(91 * MiB, 7);
        const before = f.st.calls.length;
        const r = await space.deploys.uploadFiles('sit_1', [{ path: 'index.html', data: '<h1>huge</h1>' }, { path: 'huge.mp4', data: huge }], { activate: true });
        assert.ok(r.deploy.id);
        assert.ok(f.st.calls.slice(before).some((c) => c.includes('/parts/')), 'it went in parts');
    });

    check('the openvibe-space CLI deploys a folder and prints the result; bad usage exits 2', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsp-cli-'));
        fs.writeFileSync(path.join(dir, 'index.html'), `<h1>cli ${Date.now()}</h1>`);
        const out = []; const err = [];
        const w = (arr) => ({ write: (s) => { arr.push(s); return true; }, isTTY: false });
        const env = { OPENVIBE_TOKEN: 't0k', OPENVIBE_SPACE_URL: f.url };
        const code = await cli.main(['deploy', dir, '--site', 'sit_1', '--activate'], env, w(out), w(err));
        assert.strictEqual(code, 0, err.join(''));
        assert.match(out.join(''), /^dpl_\d+: 1 new file\(s\) sent .*; live/);
        // 12-13, PowerChat: after --preview the CLI printed the live site's address; a preview is served at /preview/<id>/.
        fs.writeFileSync(path.join(dir, 'index.html'), `<h1>preview ${Date.now()}</h1>`);
        out.length = 0;
        assert.strictEqual(await cli.main(['deploy', dir, '--site', 'sit_1', '--preview'], env, w(out), w(err)), 0, err.join(''));
        const said = out.join('');
        assert.match(said, /; preview at https:\/\/s\.openvibe\.website\/preview\/dpl_\d+\/\n$/, said);
        assert.doesNotMatch(said, /; live/);
        assert.strictEqual(await cli.main(['deploy', dir], env, w(out), w(err)), 2, 'no --site');
        assert.strictEqual(await cli.main(['deploy', dir, '--site', 'sit_1'], {}, w(out), w(err)), 2, 'no sign-in');
        const envFile = path.join(dir, 'space.env');
        fs.writeFileSync(envFile, "export OPENVIBE_TOKEN='t0k'\n", { mode: 0o600 });
        assert.deepStrictEqual(cli.readEnvFile(envFile), { OPENVIBE_TOKEN: 't0k' });
        fs.rmSync(dir, { recursive: true, force: true });
    });

    let failed = 0;
    for (const [name, fn] of checks) {
        try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${String(e && e.stack || e).split('\n').slice(0, 4).join('\n    ')}`); }
    }
    f.server.close();
    if (failed) { console.log(`${failed} failed`); process.exit(1); }
    console.log('space pieces: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
