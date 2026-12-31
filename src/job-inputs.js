'use strict';
/**
 * openvibe-sdk/job-inputs — a job's big inputs live outside the job row (plan-captions-1223, step 1).
 *
 *   const inputs = createJobInputs({ valkey });                     // Valkey, or this process without it
 *   const input = await inputs.put(wav, { scope: 'svc:live', type: 'audio/wav' });
 *   // the job carries `input` ({ ref, sha256, bytes, type, expires_at }), about 150 bytes instead of 426 KB
 *   const wav = await inputs.open(input, { scope: job.caller });   // the bytes, hash and size checked
 *   await inputs.remove(input, { scope: job.caller });             // when the job ends
 *
 * Bytes live ttlSec (2 h by default, never longer), only under their caller's scope: another caller's scope finds
 * nothing, the same answer as bytes that expired, so a ref cannot be probed. open() hashes what it read and refuses
 * bytes that differ from the descriptor (job_input_mismatch); bytes that are gone throw job_input_gone, so the job is
 * sent again with fresh bytes and never runs on nothing. A store that fails throws its own error, never "gone".
 * One input is at most maxBytes, and one scope holds at most scopeBytes of live inputs at once (job_input_limit).
 *
 * identity(args, ended) is the request identity Run and Bot compare a repeated job on (from their
 * server/jobs/args-end.js): a long text by its hash and size, an input by its hash, size and type, never its ref, so a
 * retry that put the same bytes again under a new ref is still the same request.
 */
const crypto = require('crypto');
const { OpenVibeError } = require('./core/errors');

const TTL_SEC = 2 * 3600;
const MAX_BYTES = 8 * 1024 * 1024;
const SCOPE_BYTES = 256 * 1024 * 1024;
const LONG_BYTES = 4096;
const REF_RE = /^ji_[0-9a-f]{32}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const fail = (code, status, message, retryable = false) => new OpenVibeError({ code, status, message: `job-inputs: ${message}`, retryable });
const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

/** True for a descriptor put() made: { ref, sha256, bytes, type? }. */
function isInput(v) {
    return isObject(v) && typeof v.ref === 'string' && REF_RE.test(v.ref) && typeof v.sha256 === 'string' && SHA_RE.test(v.sha256)
        && Number.isSafeInteger(v.bytes) && v.bytes > 0;
}

function memoryStore() {
    const scopes = new Map();   // scope id -> Map(ref -> { buf, exp })
    const prune = (now) => {
        for (const [id, m] of scopes) {
            for (const [ref, e] of m) if (e.exp <= now) m.delete(ref);
            if (!m.size) scopes.delete(id);
        }
    };
    return {
        async put(id, ref, buf, exp, max, now) {
            prune(now);
            const m = scopes.get(id) || new Map();
            let used = 0;
            for (const e of m.values()) used += e.buf.length;
            if (used + buf.length > max) return false;
            m.set(ref, { buf: Buffer.from(buf), exp });
            scopes.set(id, m);
            return true;
        },
        async get(id, ref, now) { const e = scopes.get(id)?.get(ref); return e && e.exp > now ? Buffer.from(e.buf) : null; },
        async del(id, ref) { return Boolean(scopes.get(id)?.delete(ref)); },
    };
}

// One script, so two puts at once cannot both pass the limit: drop the scope's expired entries, sum the live ones,
// then store the bytes and their size and expiry. KEYS: bytes, expiries (zset), sizes (hash).
// ARGV: now, exp, size, max, ref, bytes.
const PUT = `
local now, exp, size, max = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
for _, r in ipairs(redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now)) do redis.call('ZREM', KEYS[2], r); redis.call('HDEL', KEYS[3], r) end
local used = 0
for _, v in ipairs(redis.call('HVALS', KEYS[3])) do used = used + tonumber(v) end
if used + size > max then return 0 end
redis.call('SET', KEYS[1], ARGV[6], 'PX', exp - now)
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[5])
redis.call('HSET', KEYS[3], ARGV[5], size)
local last = redis.call('ZRANGE', KEYS[2], -1, -1, 'WITHSCORES')
redis.call('PEXPIREAT', KEYS[2], last[2]); redis.call('PEXPIREAT', KEYS[3], last[2])
return 1`;

function valkeyStore(valkey) {
    const c = valkey.client;
    const k = (id, part) => valkey.key('job-inputs', id, part);
    return {
        async put(id, ref, buf, exp, max, now) {
            return (await c.eval(PUT, 3, k(id, ref), k(id, 'exp'), k(id, 'size'), now, exp, buf.length, max, ref, buf)) === 1;
        },
        async get(id, ref) { return c.getBuffer(k(id, ref)); },
        async del(id, ref) {
            const res = await c.multi().del(k(id, ref)).zrem(k(id, 'exp'), ref).hdel(k(id, 'size'), ref).exec();
            for (const [err] of res) if (err) throw err;
            return res[0][1] > 0;
        },
    };
}

function createJobInputs({ valkey = null, store = null, ttlSec = TTL_SEC, maxBytes = MAX_BYTES, scopeBytes = SCOPE_BYTES, now = Date.now } = {}) {
    const s = store || (valkey ? valkeyStore(valkey) : memoryStore());
    const scopeId = (scope) => {
        if (typeof scope !== 'string' || !scope) throw fail('job_input.invalid', 400, 'a scope (the caller) is required');
        return sha256(scope).slice(0, 32);
    };
    const checked = (input) => {
        if (!isInput(input)) throw fail('job_input.invalid', 400, 'not an input descriptor ({ ref, sha256, bytes })');
        return input;
    };
    return {
        /** Keep bytes for a job. → { ref, sha256, bytes, type, expires_at } for the job to carry. */
        async put(bytes, { scope, type = 'application/octet-stream', ttlSec: life = ttlSec } = {}) {
            const id = scopeId(scope);
            if (!(bytes instanceof Uint8Array)) throw fail('job_input.invalid', 400, 'bytes must be a Buffer or Uint8Array');
            if (!bytes.byteLength) throw fail('job_input.invalid', 400, 'no bytes');
            if (bytes.byteLength > maxBytes) throw fail('job_input.too_large', 413, `${bytes.byteLength} bytes, over ${maxBytes}`);
            if (typeof type !== 'string' || !type || type.length > 100) throw fail('job_input.invalid', 400, 'a short media type is required');
            // A copy, hashed now: the caller may reuse its buffer (a ring of sound) while the store works, and the
            // descriptor must describe the bytes that were stored.
            const buf = Buffer.from(bytes);
            const digest = sha256(buf);
            // Never longer than TTL_SEC (2 h), whatever ttlSec the service configured: a bigger one is cut to it.
            const sec = Math.min(TTL_SEC, ttlSec, Math.floor(Number(life)));
            if (!(sec >= 1)) throw fail('job_input.invalid', 400, 'ttlSec must be at least 1');
            const t = now();
            const exp = t + sec * 1000;
            const ref = `ji_${crypto.randomBytes(16).toString('hex')}`;
            if (!(await s.put(id, ref, buf, exp, scopeBytes, t))) throw fail('job_input.limit', 429, `this caller already keeps ${scopeBytes} bytes; remove ended jobs' inputs`, true);
            return { ref, sha256: digest, bytes: buf.length, type, expires_at: new Date(exp).toISOString() };
        },
        /** The bytes of a descriptor, for its own scope only, checked against its hash and size. */
        async open(input, { scope } = {}) {
            const id = scopeId(scope);
            checked(input);
            const buf = await s.get(id, input.ref, now());
            if (!buf) throw fail('job_input.gone', 410, `${input.ref} is gone (expired, removed or not this caller's): send the job again with fresh bytes`);
            if (buf.length !== input.bytes || sha256(buf) !== input.sha256) throw fail('job_input.mismatch', 409, `${input.ref} does not match its sha256 and size`);
            return buf;
        },
        /** Drop the bytes now (the job ended). → whether they were there */
        async remove(input, { scope } = {}) {
            const id = scopeId(scope);
            return s.del(id, checked(input).ref);
        },
    };
}

/**
 * What two requests' args are compared on: a long text by its hash and size, whether the row still holds it or only
 * `ended` (the row's args_ended) does; an input descriptor by its hash, size and type; anything else as itself.
 * Each value is typed, so an argument shaped like a digest is never taken for the text it describes. Every key is
 * defined as an own property, so an argument (or an ended text) named __proto__, which JSON.parse keeps as a plain
 * key, is compared like any other: assigned, it would set the prototype instead and vanish from the comparison, and
 * two requests that differ only there would be the same request.
 */
function identity(args, ended = null) {
    if (!isObject(args)) return args ?? {};
    const out = {};
    const set = (k, value) => Object.defineProperty(out, k, { value, enumerable: true, writable: true, configurable: true });
    for (const [k, v] of Object.entries(args)) {
        if (typeof v === 'string' && Buffer.byteLength(v, 'utf8') > LONG_BYTES) set(k, { text: { sha256: sha256(Buffer.from(v, 'utf8')), bytes: Buffer.byteLength(v, 'utf8') } });
        else if (isInput(v)) set(k, { input: { sha256: v.sha256, bytes: v.bytes, type: v.type ?? null } });
        else set(k, { json: v });
    }
    if (isObject(ended)) for (const [k, d] of Object.entries(ended)) set(k, { text: { sha256: d.sha256, bytes: Number(d.bytes) } });
    return out;
}

module.exports = { createJobInputs, identity, isInput, LONG_BYTES, TTL_SEC };
