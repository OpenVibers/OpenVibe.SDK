'use strict';
/** Shared test helpers: a local HTTP stub server and a tiny async test runner. */
const http = require('node:http');

/**
 * stubServer(async (req, res, body) => { … }) -> { url, requests, close }
 * `requests` records { method, url, headers, body } for every call.
 */
async function stubServer(handler) {
    const requests = [];
    const sockets = new Set();
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
            const body = Buffer.concat(chunks);
            requests.push({ method: req.method, url: req.url, headers: req.headers, body });
            try {
                await handler(req, res, body, requests.length);
            } catch (err) {
                if (!res.headersSent) { res.statusCode = 500; res.end(String(err && err.stack)); }
            }
        });
    });
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    return {
        url,
        requests,
        server,
        close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
    };
}

function send(res, status, body, headers = {}) {
    const isObj = body !== undefined && body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
    res.writeHead(status, { ...(isObj ? { 'Content-Type': 'application/json' } : {}), ...headers });
    res.end(isObj ? JSON.stringify(body) : body);
}

function problem(res, status, code, detail, extra = {}) {
    res.writeHead(status, { 'Content-Type': 'application/problem+json' });
    res.end(JSON.stringify({ type: `https://openvibe.network/problems/${code}`, title: 'Error', status, code, detail, error: detail, ...extra }));
}

/** Run named async tests in order; exit 1 on the first failure with its stack. */
async function run(tests) {
    for (const [name, fn] of tests) {
        try {
            await fn();
            console.log(`  ok  ${name}`);
        } catch (err) {
            console.error(`  FAIL ${name}\n${err && err.stack ? err.stack : err}`);
            process.exit(1);
        }
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 3000, stepMs = 10 } = {}) {
    const end = Date.now() + timeoutMs;
    for (;;) {
        if (await fn()) return;
        if (Date.now() > end) throw new Error('waitFor: timed out');
        await sleep(stepMs);
    }
}

/**
 * The relay's own timers, held instead of run: delays lists every wait it asked for, fire() runs the one it holds and
 * resolves when its look is done. Every other setTimeout (PGlite, the mock platform) is the real one.
 */
function relayTimers() {
    const realSet = global.setTimeout; const realClear = global.clearTimeout;
    const delays = []; let held = null;
    global.setTimeout = function (fn, ms, ...args) {
        if (!/[\\/]src[\\/]outbox\.js:/.test(String(new Error().stack).split('\n')[2] || '')) return realSet(fn, ms, ...args);
        const h = { fn, ms, unref() { return h; }, relay: true };
        delays.push(ms); held = h;
        return h;
    };
    global.clearTimeout = function (h) { if (h && h.relay) { if (held === h) held = null; return; } return realClear(h); };
    return {
        delays,
        async fire() { const h = held; held = null; if (!h) throw new Error('the relay holds no timer'); await h.fn(); return delays[delays.length - 1]; },
        restore() { global.setTimeout = realSet; global.clearTimeout = realClear; },
    };
}

module.exports = { stubServer, send, problem, run, sleep, waitFor, relayTimers };
