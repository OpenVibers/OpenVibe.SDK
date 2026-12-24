'use strict';
/**
 * openvibe-sdk/cache — shared caching on Valkey, in-process without it (ADR-035; never authoritative).
 *
 *   const cache = createCache({ valkey, namespace: 'pages', ttlSec: 60 });
 *   const page = await cache.getOrSet(`slug:${slug}`, 300, () => db.maybe(sql`…`), { tags: [`space:${id}`] });
 *   await cache.invalidateTag(`space:${id}`);
 *
 * getOrSet protects the database from a stampede twice: one load per key per process (single-flight), and
 * across processes a short lock, so while one process loads, the others wait briefly for its value instead of
 * all querying. Values are JSON. A Valkey error never fails the caller: the loader runs and the error is logged.
 *
 * followLock (off by default) is for loads that take longer than any fixed wait, such as a transcription: the
 * holder renews its lock every lockMs / 3 while its loader runs, and the others wait for as long as the lock is held
 * instead of for waitMs. If the holder fails, it lets go and the first waiter takes over. If it stops renewing (the
 * process died or hangs), its lock runs out after lockMs and the first waiter takes over then. waitMs still bounds the
 * wait while Valkey cannot be asked.
 *
 * loadMs (0, none, by default) bounds a load that never settles while its process stays healthy: at loadMs the holder
 * aborts the signal its loader was given, fails with cache.load_timeout, stops renewing and lets go, so a waiter takes
 * over. A waiter follows each holder for at most loadMs + waitMs from when it saw that holder's token, then loads
 * without it; a new holder (the last one timed out or failed and another took the lock) starts that bound again.
 *
 * Each lock is taken with a token of its own; renewing and letting go act only on a lock that still has that token, so a
 * holder that paused past lockMs never extends or deletes the lock its successor took.
 */
const crypto = require('crypto');
const { OpenVibeError } = require('./core/errors');

function memoryStore(max = 5000) {
    const map = new Map();   // key -> { v, exp }
    const tags = new Map();  // tag -> Set(key)
    const live = (e) => e && (!e.exp || e.exp > Date.now());
    return {
        async get(k) { const e = map.get(k); if (!live(e)) { map.delete(k); return undefined; } map.delete(k); map.set(k, e); return e.v; },
        async set(k, v, ttlSec, tagList) {
            map.set(k, { v, exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 });
            if (map.size > max) map.delete(map.keys().next().value);
            for (const t of tagList || []) { if (!tags.has(t)) tags.set(t, new Set()); tags.get(t).add(k); }
        },
        async del(keys) { let n = 0; for (const k of keys) n += map.delete(k) ? 1 : 0; return n; },
        async lock() { return true; },
        async holder() { return null; },
        async renew() { return true; },
        async unlock() {},
        async invalidateTag(t) { const ks = tags.get(t); tags.delete(t); return ks ? this.del([...ks]) : 0; },
    };
}

// Renew or delete a lock only while it still carries the caller's token.
const RENEW = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) end return 0";
const UNLOCK = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";

function valkeyStore(valkey, ns) {
    const c = valkey.client;
    const k = (key) => valkey.key('cache', ns, key);
    const tk = (tag) => valkey.key('cache', ns, 'tag', tag);
    return {
        async get(key) { const s = await c.get(k(key)); return s == null ? undefined : JSON.parse(s); },
        async set(key, v, ttlSec, tagList) {
            const m = c.multi().set(k(key), JSON.stringify(v), 'EX', Math.max(1, ttlSec));
            for (const t of tagList || []) m.sadd(tk(t), k(key)).expire(tk(t), Math.max(ttlSec, 86400));
            await m.exec();
        },
        async del(keys) { return keys.length ? c.del(...keys.map(k)) : 0; },
        async lock(key, ms, token) { return (await c.set(k(`lock:${key}`), token, 'PX', ms, 'NX')) === 'OK'; },
        async holder(key) { return c.get(k(`lock:${key}`)); },
        async renew(key, ms, token) { return Number(await c.eval(RENEW, 1, k(`lock:${key}`), token, ms)) === 1; },
        async unlock(key, token) { await c.eval(UNLOCK, 1, k(`lock:${key}`), token); },
        async invalidateTag(t) {
            const members = await c.smembers(tk(t));
            if (members.length) await c.del(...members);   // members are full keys
            await c.del(tk(t));
            return members.length;
        },
    };
}

function createCache({ valkey = null, namespace = 'default', ttlSec = 60, lockMs = 5000, waitMs = 1500, followLock = false, loadMs = 0, log = console, memoryMax } = {}) {
    const store = valkey ? valkeyStore(valkey, namespace) : memoryStore(memoryMax);
    const inflight = new Map();
    const stats = { hits: 0, misses: 0, loads: 0, errors: 0 };
    const safe = async (fn, fallback) => { try { return await fn(); } catch (err) { stats.errors++; log.warn(`[cache] ${err.message}`); return fallback; } };

    async function getOrSet(key, ttl, loader, { tags } = {}) {
        const hit = await safe(() => store.get(key), undefined);
        if (hit !== undefined) { stats.hits++; return hit; }
        stats.misses++;
        if (inflight.has(key)) return inflight.get(key);
        const p = (async () => {
            const token = crypto.randomUUID();
            let locked = await safe(() => store.lock(key, lockMs, token), true);
            if (!locked) {
                // Another process is loading it: wait briefly for its value (with followLock, for as long as it holds
                // the lock). When it lets go without one (its loader failed), the first waiter to take the lock loads;
                // the others keep waiting for that one.
                // The cap is for the holder now loading, not for the wait as a whole: each holder has its own loadMs, so
                // when another takes the lock (the last one timed out or failed) the cap starts again from then.
                // Both windows start once the holder's token is read, so a slow read never uses up the wait before
                // the first look for a value.
                const bounded = followLock && loadMs > 0;
                let holder = bounded ? await safe(() => store.holder(key), null) : null;
                let until = Date.now() + waitMs;
                let cap = bounded ? Date.now() + loadMs + waitMs : Infinity;   // a holder past its deadline
                while (Date.now() < until) {
                    await new Promise((r) => setTimeout(r, 50));
                    const v = await safe(() => store.get(key), undefined);
                    if (v !== undefined) { stats.hits++; return v; }
                    const got = await safe(() => store.lock(key, lockMs, token), null);   // null: Valkey could not be asked
                    if (got) {
                        locked = true;
                        const late = await safe(() => store.get(key), undefined);   // set between our read and the lock
                        if (late !== undefined) { await safe(() => store.unlock(key, token)); stats.hits++; return late; }
                        break;
                    }
                    if (got === false && bounded) {
                        const now = await safe(() => store.holder(key), null);
                        if (now && now !== holder) { holder = now; cap = Date.now() + loadMs + waitMs; }   // a new holder
                    }
                    if (got === false && followLock) until = Math.min(cap, Date.now() + waitMs);   // still held, so still loading
                }
            }
            // With followLock the holder keeps its lock alive while it loads; a renewal that finds the lock gone, or held
            // under another token, stops.
            let renewal = null;
            const renew = () => {
                renewal = setTimeout(async () => {
                    if (await safe(() => store.renew(key, lockMs, token), true) && renewal) renew();
                }, Math.max(1, Math.floor(lockMs / 3)));
                if (renewal && renewal.unref) renewal.unref();
            };
            if (locked && followLock && valkey) renew();
            let deadline = null;
            try {
                stats.loads++;
                let v;
                if (loadMs > 0) {
                    const ctl = new AbortController();
                    const overdue = new Promise((_, reject) => {
                        deadline = setTimeout(() => {
                            const err = new OpenVibeError({ code: 'cache.load_timeout', message: `cache: the load took longer than ${loadMs} ms`, retryable: true });
                            ctl.abort(err);
                            reject(err);
                        }, loadMs);
                    });
                    v = await Promise.race([(async () => loader({ signal: ctl.signal }))(), overdue]);
                } else v = await loader();
                if (v !== undefined) await safe(() => store.set(key, v, ttl || ttlSec, tags));
                return v;
            } finally {
                clearTimeout(deadline);
                clearTimeout(renewal); renewal = null;
                if (locked) await safe(() => store.unlock(key, token));
            }
        })().finally(() => inflight.delete(key));
        inflight.set(key, p);
        return p;
    }

    return {
        get: (key) => safe(() => store.get(key), undefined),
        set: (key, value, ttl, opts = {}) => safe(() => store.set(key, value, ttl || ttlSec, opts.tags)),
        del: (...keys) => safe(() => store.del(keys), 0),
        getOrSet,
        invalidateTag: (tag) => safe(() => store.invalidateTag(tag), 0),
        stats: () => ({ ...stats, store: valkey ? 'valkey' : 'memory' }),
    };
}

module.exports = { createCache };
