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
 */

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
        async renew() { return true; },
        async unlock() {},
        async invalidateTag(t) { const ks = tags.get(t); tags.delete(t); return ks ? this.del([...ks]) : 0; },
    };
}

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
        async lock(key, ms) { return (await c.set(k(`lock:${key}`), '1', 'PX', ms, 'NX')) === 'OK'; },
        async renew(key, ms) { return (await c.set(k(`lock:${key}`), '1', 'PX', ms, 'XX')) === 'OK'; },
        async unlock(key) { await c.del(k(`lock:${key}`)); },
        async invalidateTag(t) {
            const members = await c.smembers(tk(t));
            if (members.length) await c.del(...members);   // members are full keys
            await c.del(tk(t));
            return members.length;
        },
    };
}

function createCache({ valkey = null, namespace = 'default', ttlSec = 60, lockMs = 5000, waitMs = 1500, followLock = false, log = console, memoryMax } = {}) {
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
            let locked = await safe(() => store.lock(key, lockMs), true);
            if (!locked) {
                // Another process is loading it: wait briefly for its value (with followLock, for as long as it holds
                // the lock). When it lets go without one (its loader failed), the first waiter to take the lock loads;
                // the others keep waiting for that one.
                let until = Date.now() + waitMs;
                while (Date.now() < until) {
                    await new Promise((r) => setTimeout(r, 50));
                    const v = await safe(() => store.get(key), undefined);
                    if (v !== undefined) { stats.hits++; return v; }
                    const got = await safe(() => store.lock(key, lockMs), null);   // null: Valkey could not be asked
                    if (got) {
                        locked = true;
                        const late = await safe(() => store.get(key), undefined);   // set between our read and the lock
                        if (late !== undefined) { await safe(() => store.unlock(key)); stats.hits++; return late; }
                        break;
                    }
                    if (got === false && followLock) until = Date.now() + waitMs;   // still held, so still loading
                }
            }
            // With followLock the holder keeps its lock alive while it loads; a renewal that finds the lock gone stops.
            let renewal = null;
            const renew = () => {
                renewal = setTimeout(async () => {
                    if (await safe(() => store.renew(key, lockMs), true) && renewal) renew();
                }, Math.max(1, Math.floor(lockMs / 3)));
                if (renewal && renewal.unref) renewal.unref();
            };
            if (locked && followLock && valkey) renew();
            try {
                stats.loads++;
                const v = await loader();
                if (v !== undefined) await safe(() => store.set(key, v, ttl || ttlSec, tags));
                return v;
            } finally {
                clearTimeout(renewal); renewal = null;
                if (locked) await safe(() => store.unlock(key));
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
