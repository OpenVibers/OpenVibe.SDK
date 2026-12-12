'use strict';
/**
 * openvibe-sdk/space: deploys in pieces (12-12). Cloudflare in front of openvibe.space refuses a request body over
 * 100 MB, so a deploy of any size goes like this, every request at most 64 MiB:
 *
 *   1. the file list (path, sha256, size): Space answers with what it does not store yet (a redeploy sends only what
 *      changed; 201 at once when nothing is new);
 *   2. the missing files: small ones together in one multipart request, a large one in numbered parts, several
 *      requests at once, each retried on its own (a resent part replaces the old one);
 *   3. finish: Space joins, checks and stores them and publishes the deploy exactly as a single upload would.
 *
 * An interrupted deploy resumes from what arrived (`resume: 'upl_…'`, or the `upload_id` on the error). Progress
 * reports bytes, speed (a sliding window) and an ETA. Browser-safe: Web Crypto for hashing, fetch for transport;
 * Node's file and archive sources are in ./space-files.js.
 *
 *   const { deploy, url } = await space.deploys.deployFiles(siteId, [{ path: 'index.html', data: html }],
 *       { activate: true, onProgress: (p) => console.log(p.phase, p.done, p.total, p.speed, p.eta) });
 */
const MiB = 1048576;
const SHA_RE = /^[0-9a-f]{64}$/;
const BATCH_MAX_FILES = 500;

function hex(buf) {
    let s = '';
    for (const b of buf) s += b.toString(16).padStart(2, '0');
    return s;
}

/** sha256 of bytes, hex. Web Crypto where it exists (browsers, Node 19+), else Node's crypto. */
async function sha256Hex(bytes) {
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (subtle) return hex(new Uint8Array(await subtle.digest('SHA-256', bytes)));
    // eslint-disable-next-line global-require
    return require('crypto').createHash('sha256').update(bytes).digest('hex');
}

/** { path, data } (bytes, string or Blob) or { path, size, sha256, read(start, end) } -> one source shape. */
async function toSource(f) {
    if (!f || typeof f.path !== 'string' || !f.path) throw new TypeError('space: each file is { path, data } or { path, size, sha256, read(start, end) }');
    if (f.data != null) {
        const data = f.data;
        const isBlob = typeof Blob !== 'undefined' && data instanceof Blob;
        const bytes = isBlob ? null : typeof data === 'string' ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
        const size = isBlob ? data.size : bytes.byteLength;
        const read = isBlob ? async (s, e) => new Uint8Array(await data.slice(s, e).arrayBuffer()) : async (s, e) => bytes.subarray(s, e);
        const sha256 = SHA_RE.test(String(f.sha256 || '')) ? f.sha256 : await sha256Hex(isBlob ? new Uint8Array(await data.arrayBuffer()) : bytes);
        return { path: f.path, size, sha256, read };
    }
    if (typeof f.read !== 'function' || !Number.isSafeInteger(f.size) || f.size < 0 || !SHA_RE.test(String(f.sha256 || ''))) {
        throw new TypeError(`space: "${f.path}" needs data, or size + sha256 + read(start, end)`);
    }
    return { path: f.path, size: f.size, sha256: f.sha256, read: f.read };
}

/** Run tasks with at most `n` at once; the first failure stops new ones and is thrown after the running ones end. */
async function pool(tasks, n, signal) {
    let next = 0;
    let failure = null;
    const worker = async () => {
        while (next < tasks.length && !failure) {
            if (signal && signal.aborted) { failure = failure || Object.assign(new Error('aborted'), { code: 'sdk.aborted' }); break; }
            const t = tasks[next++];
            try { await t(); } catch (err) { failure = failure || err; }
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(n, tasks.length)) }, worker));
    if (failure) throw failure;
}

/** Bytes done, speed over the last 8 seconds, ETA. */
function createMeter(total, onProgress, now = () => Date.now()) {
    const samples = [];
    let done = 0;
    let phase = 'sending';
    const started = now();
    const emit = (extra = {}) => {
        if (typeof onProgress !== 'function') return;
        const t = now();
        while (samples.length && t - samples[0][0] > 8000) samples.shift();
        const windowBytes = samples.reduce((n, s) => n + s[1], 0);
        const span = samples.length ? Math.max(1, t - Math.min(samples[0][0], t - 1000)) : Math.max(1, t - started);
        const speed = samples.length ? Math.round((windowBytes * 1000) / span) : 0;
        const left = Math.max(0, total - done);
        try {
            onProgress({ phase, done, total, speed, eta: speed > 0 ? Math.ceil(left / speed) : null, elapsed: Math.round((t - started) / 1000), ...extra });
        } catch { /* a progress callback never breaks the deploy */ }
    };
    return {
        add(n) { done += n; samples.push([now(), n]); emit(); },
        phase(p, extra) { phase = p; emit(extra); },
        get done() { return done; },
    };
}

function multipartBody(items) {
    const boundary = `----openvibe${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
    const enc = new TextEncoder();
    const chunks = [];
    for (const it of items) {
        chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${it.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), it.bytes, enc.encode('\r\n'));
    }
    chunks.push(enc.encode(`--${boundary}--\r\n`));
    const size = chunks.reduce((n, c) => n + c.byteLength, 0);
    const body = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { body.set(c, at); at += c.byteLength; }
    return { body, type: `multipart/form-data; boundary=${boundary}` };
}

/** A per-request timeout that a slow uplink can meet (at least 128 KiB/s), and room for its retries. */
const timing = (bytes) => {
    const timeoutMs = Math.max(60000, Math.ceil(bytes / (128 * 1024)) * 1000);
    return { timeoutMs, deadlineMs: timeoutMs * 5 + 30000 };
};

/**
 * call: the Space client's `call` (core client.json with the service bound). -> the pieces API and deployFiles.
 */
function createPieces(call, sitePath) {
    const up = (id, rest = '') => `/api/v1/uploads/${encodeURIComponent(id)}${rest}`;
    const api = {
        /** The list -> { deploy, … } (201: nothing new to send) or { upload } (202). */
        begin: (s, files, { activate, preview, part_bytes: partBytes, signal } = {}) => call({
            method: 'POST', path: sitePath(s, '/deploys'), json: { files, activate: Boolean(activate), preview: Boolean(preview), ...(partBytes ? { part_bytes: partBytes } : {}) },
            idempotencyKey: false, timeoutMs: 120000, signal,
        }),
        status: (id, { signal } = {}) => call({ path: up(id), signal }),
        putFile: (id, sha256, bytes, { signal } = {}) => call({
            method: 'PUT', path: up(id, `/files/${sha256}`), body: bytes, headers: { 'Content-Type': 'application/octet-stream' },
            idempotent: true, retries: 4, ...timing(bytes.byteLength || 0), signal,
        }),
        putPart: (id, sha256, n, bytes, { partSha256, signal } = {}) => call({
            method: 'PUT', path: up(id, `/files/${sha256}/parts/${n}`), body: bytes,
            headers: { 'Content-Type': 'application/octet-stream', ...(partSha256 ? { 'X-OV-Part-SHA256': partSha256 } : {}) },
            idempotent: true, retries: 4, ...timing(bytes.byteLength || 0), signal,
        }),
        /** items: [{ sha256, bytes }] -> { received: [sha256], problems: [{ sha256, code }] } */
        putBatch: (id, items, { signal } = {}) => {
            const m = multipartBody(items.map((i) => ({ name: i.sha256, bytes: i.bytes })));
            return call({ method: 'POST', path: up(id, '/files'), body: m.body, headers: { 'Content-Type': m.type }, idempotent: true, retries: 4, ...timing(m.body.byteLength), signal });
        },
        finish: (id, { signal } = {}) => call({ method: 'POST', path: up(id, '/finish'), json: {}, idempotent: true, retries: 4, timeoutMs: 90000, deadlineMs: 600000, signal }),
        cancel: (id, { signal } = {}) => call({ method: 'DELETE', path: up(id), signal }),
    };

    /**
     * Deploy files of any size. files: [{ path, data }] or [{ path, size, sha256, read(start, end) }].
     * opts: activate, preview, concurrency (4), partBytes (Space's default 32 MiB), resume ('upl_…'), signal,
     * onProgress({ phase: 'hashing'|'checking'|'sending'|'publishing'|'done', done, total, speed, eta, files? }).
     * -> Space's deploy answer ({ deploy, activated, preview, url }) plus { upload_id, sent_bytes, sent_files }.
     * A failure carries `upload_id` when there is one, so the same call with `resume` continues it.
     */
    async function deployFiles(s, files, { activate = false, preview = false, concurrency = 4, partBytes, resume = null, signal, onProgress } = {}) {
        if (!Array.isArray(files) || !files.length) throw new TypeError('space.deploys.deployFiles: at least one file');
        const hashing = createMeter(files.length, onProgress);
        hashing.phase('hashing', { files: files.length });
        const sources = new Array(files.length);
        let hashed = 0;
        await pool(files.map((f, i) => async () => {
            sources[i] = await toSource(f);
            hashed++;
            if (hashed % 25 === 0 || hashed === files.length) hashing.phase('hashing', { done: hashed, total: files.length, files: files.length });
        }), 8, signal);
        const bySha = new Map();
        for (const src of sources) if (!bySha.has(src.sha256)) bySha.set(src.sha256, src);

        let upload = null;
        let answer = null;
        if (resume) {
            upload = (await api.status(resume, { signal })).upload;
        } else {
            if (typeof onProgress === 'function') onProgress({ phase: 'checking', done: 0, total: sources.length, files: sources.length });
            answer = await api.begin(s, sources.map(({ path, sha256, size }) => ({ path, sha256, size })), { activate, preview, part_bytes: partBytes, signal });
            if (answer && answer.deploy) {
                if (typeof onProgress === 'function') onProgress({ phase: 'done', done: 0, total: 0, files: sources.length, sent_files: 0 });
                return { ...answer, upload_id: null, sent_bytes: 0, sent_files: 0 };
            }
            upload = answer.upload;
        }
        const id = upload.id;
        try {
            if (upload.state === 'done' && upload.deploy_id) return await finished(id, upload);
            let sentBytes = 0;
            let sentFiles = 0;
            const meter = createMeter(upload.missing_bytes || upload.required.reduce((n, r) => n + (r.done ? 0 : r.size), 0), onProgress);
            for (let round = 0; round < 4; round++) {
                const tasks = plan(upload, bySha, meter, signal, (n, files2) => { sentBytes += n; sentFiles += files2; });
                meter.phase('sending', { files: sources.length });
                await pool(tasks, concurrency, signal);
                meter.phase('publishing');
                let r;
                try {
                    r = await api.finish(id, { signal });
                } catch (err) {
                    if (err && err.code === 'upload.incomplete' && round < 3) { upload = (await api.status(id, { signal })).upload; continue; }
                    throw err;
                }
                for (let wait = 0; r && r.upload && !r.deploy; wait++) {
                    if (r.upload.state === 'done') {
                        if (typeof onProgress === 'function') onProgress({ phase: 'done', done: meter.done, total: meter.done, files: sources.length, sent_files: sentFiles });
                        return await finished(id, r.upload, { sentBytes, sentFiles });
                    }
                    if (r.upload.state === 'open' && r.upload.failure) {
                        const f = r.upload.failure;
                        throw Object.assign(new Error(f.message || f.code), { code: f.code, status: f.status, deploy_id: f.deploy_id || null });
                    }
                    await new Promise((ok) => setTimeout(ok, Math.min(5000, 1000 + wait * 500)));
                    r = await readWhilePublishing(id, signal);
                }
                if (typeof onProgress === 'function') onProgress({ phase: 'done', done: meter.done, total: meter.done, files: sources.length, sent_files: sentFiles });
                return { ...r, upload_id: id, sent_bytes: sentBytes, sent_files: sentFiles };
            }
            throw Object.assign(new Error('space: files kept going missing; try again'), { code: 'upload.incomplete' });
        } catch (err) {
            if (err && typeof err === 'object' && !err.upload_id) err.upload_id = id;
            throw err;
        }
    }

    /**
     * While Space stores a large deploy (a 202 from finish), its upload is read until it is done. A read that fails on
     * the way (a dropped connection, a resolver hiccup: 0.207.0's first 160 MB deploy through Cloudflare stopped on one)
     * is tried again for up to two minutes; the deploy goes on at Space either way.
     */
    async function readWhilePublishing(id, signal) {
        const until = Date.now() + 120000;
        for (let n = 0; ; n++) {
            try {
                return await api.status(id, { signal });
            } catch (err) {
                const passing = !err || err.code === 'sdk.network_error' || err.code === 'sdk.timeout' || err.code === 'sdk.deadline_exceeded' || (err.status >= 500) || err.status === 429;
                if (!passing || Date.now() > until || (signal && signal.aborted)) throw err;
                await new Promise((ok) => setTimeout(ok, Math.min(10000, 1000 * 2 ** Math.min(n, 3))));
            }
        }
    }

    /** A deploy that finished while we waited: Space's own record of it, live or not. */
    async function finished(id, upload, { sentBytes = 0, sentFiles = 0 } = {}) {
        const d = await call({ path: `/api/v1/deploys/${encodeURIComponent(upload.deploy_id)}`, retries: 4 });
        const dep = d && d.deploy ? d.deploy : {};
        const { files, ...deploy } = dep;      // the file list can be 50,000 rows: the answer keeps the summary
        return { deploy, activated: Boolean(dep.active), preview: dep.source === 'preview', upload_id: id, sent_bytes: sentBytes, sent_files: sentFiles };
    }

    /** What is still missing -> request tasks: small files batched, larger ones whole, the largest in parts. */
    function plan(upload, bySha, meter, signal, sent) {
        const partBytes = upload.part_bytes;
        const batchBytes = Math.min(partBytes, 8 * MiB);
        const tasks = [];
        let batch = [];
        let inBatch = 0;
        const flush = () => {
            if (!batch.length) return;
            const items = batch;
            batch = []; inBatch = 0;
            tasks.push(async () => {
                const parts = await Promise.all(items.map(async (r) => ({ sha256: r.sha256, bytes: await bySha.get(r.sha256).read(0, r.size) })));
                const res = items.length === 1 ? (await api.putFile(upload.id, items[0].sha256, parts[0].bytes, { signal }), { received: [items[0].sha256] }) : await api.putBatch(upload.id, parts, { signal });
                const got = new Set(res.received || []);
                const bytes = items.filter((r) => got.has(r.sha256)).reduce((n, r) => n + r.size, 0);
                meter.add(bytes);
                sent(bytes, got.size);
            });
        };
        for (const r of upload.required) {
            if (r.done) continue;
            const src = bySha.get(r.sha256);
            if (!src) throw Object.assign(new Error(`space: the upload needs a file this deploy does not have (${r.sha256})`), { code: 'upload.file_unknown' });
            if (r.size > partBytes) {
                const n = Math.ceil(r.size / partBytes);
                const got = new Set(r.parts_received || []);
                for (let i = 1; i <= n; i++) {
                    if (got.has(i)) continue;
                    const start = (i - 1) * partBytes;
                    const end = Math.min(r.size, start + partBytes);
                    tasks.push(async () => {
                        const bytes = await src.read(start, end);
                        await api.putPart(upload.id, r.sha256, i, bytes, { partSha256: await sha256Hex(bytes), signal });
                        meter.add(end - start);
                        sent(end - start, i === n ? 1 : 0);
                    });
                }
            } else if (r.size > batchBytes / 2) {
                tasks.push(async () => {
                    await api.putFile(upload.id, r.sha256, await src.read(0, r.size), { signal });
                    meter.add(r.size);
                    sent(r.size, 1);
                });
            } else {
                if (batch.length >= BATCH_MAX_FILES || inBatch + r.size > batchBytes) flush();
                batch.push(r);
                inBatch += r.size;
            }
        }
        flush();
        return tasks;
    }

    return { ...api, deployFiles };
}

module.exports = { createPieces, sha256Hex, createMeter, multipartBody, pool };
