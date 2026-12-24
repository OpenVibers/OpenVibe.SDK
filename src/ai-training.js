'use strict';
/**
 * openvibe-sdk/ai-training: may this person's public posts be used for AI training? (Contracts 0.494.0:
 * network.ai_training.changed@1 and network.ai_training.read, POST /internal/ai-training/check.)
 *
 * The switch "Use my public posts for AI training" lives on the person's OpenVibe.Network account and is on until they
 * turn it off. A site that shows a person's public pages, chat lines, pastes, videos or posts asks this reader: false
 * means send the no-training signals (noai, noimageai; ai-train=no) and leave the person out of training datasets and
 * open feeds. It only narrows: it never turns network.consent@1 `ai.train` or `data.public` on (openvibe-sdk/consent).
 *
 *   const { createAiTraining } = require('openvibe-sdk/ai-training');
 *   const tokens = createServiceTokenClient({ clientId: 'chat', clientSecret, audience: 'openvibe.network' });
 *   const aiTraining = createAiTraining({ networkUrl, token: () => tokens.getToken() });
 *
 *   events.on('network.ai_training.changed', (event) => aiTraining.onEvent(event));   // after Events verified it
 *   if (!(await aiTraining.allowed(author))) res.setHeader('X-Robots-Tag', 'noai, noimageai');
 *   const people = await aiTraining.filter(authors, { refresh: true });               // right before a dataset ships
 *
 * Per person it keeps ONE answer, the one with the highest revision, whether it came from the event or from the check:
 * an event or an answer whose revision is not newer changes nothing, so a late or repeated event, or a check answer
 * that was on its way while a change came in, cannot bring an old answer back. A site that has not heard of a change
 * keeps the last answer it knew. It asks the check when it knows nothing about a person, when its answer is older than
 * recheckMs (5 min: an event that never came is not kept forever), or on { refresh: true }.
 *
 * It FAILS CLOSED: a person it knows nothing about and cannot read (a network error, a timeout of 2 s, a non-200, a
 * malformed answer, a token that cannot be minted, a person left out of the answer) is OFF. A failed read is never an
 * answer: it keeps what it knew and stores nothing. After a failure it does not call Network for quietMs (10 s), except
 * on { refresh: true }, and a batch of filter() after a failed one is not asked either. A person forgotten, cleared
 * or pushed out by maxPeople while their check was on its way is not stored from that answer. A subject that is not a
 * Network user id (a guest, a typo) is off and never asked. It logs at most once a minute, without subject ids. At
 * most maxPeople (50 000) answers are kept; the oldest go first.
 */
const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const EVENT_TYPE = 'network.ai_training.changed';
const MAX_SUBJECTS = 500;
const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_RECHECK_MS = 300_000;
const DEFAULT_QUIET_MS = 10_000;
const DEFAULT_MAX_PEOPLE = 50_000;
const LOG_EVERY_MS = 60_000;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRevision = (v, min) => Number.isSafeInteger(v) && v >= min;

/** The payload of a network.ai_training.changed@1 envelope (or the bare payload), or null when it is not one. */
function changeOf(event) {
    if (!isObject(event)) return null;
    const enveloped = isObject(event.payload);
    const p = enveloped ? event.payload : event;
    const keys = Object.keys(p);
    if (keys.length !== 3 || typeof p.subject_id !== 'string' || !USER.test(p.subject_id) ||
        !isRevision(p.revision, 1) || typeof p.use_for_training !== 'boolean') return null;
    if (enveloped) {
        if (event.event_type !== undefined && event.event_type !== EVENT_TYPE) return null;
        if (event.version !== undefined && event.version !== 1) return null;
        if (event.source !== undefined && event.source !== 'network') return null;
        const s = event.subject;
        if (s !== undefined && (!isObject(s) || s.type !== 'user' || s.id !== p.subject_id ||
            (s.revision !== undefined && s.revision !== p.revision))) return null;
    }
    return { subject: p.subject_id, use: p.use_for_training, revision: p.revision };
}

/**
 * The reader.
 *   networkUrl  OpenVibe.Network's base URL
 *   token       () => a service token holding network.ai_training.read, or a Promise of one
 *   fetch, log  injectable (log: { warn }, null silences); timeoutMs, recheckMs, quietMs, maxPeople; now (tests)
 */
function createAiTraining({
    networkUrl, token, fetch: fetchImpl = globalThis.fetch, log = console, timeoutMs = DEFAULT_TIMEOUT_MS,
    recheckMs = DEFAULT_RECHECK_MS, quietMs = DEFAULT_QUIET_MS, maxPeople = DEFAULT_MAX_PEOPLE, now = () => Date.now(),
} = {}) {
    if (!networkUrl || typeof networkUrl !== 'string') throw new TypeError('createAiTraining: networkUrl is required');
    if (typeof token !== 'function') throw new TypeError('createAiTraining: token must be a function returning a service token');
    if (typeof fetchImpl !== 'function') throw new TypeError('createAiTraining: a fetch implementation is required');
    for (const [name, v] of [['timeoutMs', timeoutMs], ['recheckMs', recheckMs], ['quietMs', quietMs], ['maxPeople', maxPeople]]) {
        if (!Number.isFinite(v) || v < 0 || (name !== 'quietMs' && v === 0)) throw new TypeError(`createAiTraining: ${name} must be a positive number`);
    }
    const base = networkUrl.replace(/\/+$/, '');
    const known = new Map();   // subject -> { use, revision, at }, oldest first
    // The checks on their way. A person forgotten, cleared or pushed out while their check was on its way is not
    // stored from that answer: what the reader knew (maybe a newer event) is gone, so the answer cannot be compared.
    const flights = new Set();   // { subjects: Set, dropped: Set, cleared: boolean }
    const dropped = (subject) => { for (const f of flights) if (f.subjects.has(subject)) f.dropped.add(subject); };
    let quietUntil = -Infinity;
    let lastLog = -Infinity;

    const logOnce = (message) => {
        const at = now();
        if (at - lastLog < LOG_EVERY_MS) return;
        lastLog = at;
        if (log && typeof log.warn === 'function') log.warn(`[ai-training] ${message}; keeping the answers it knew, anybody else is off`);
    };

    /** Keep the newer of what is known and this answer. → 'applied' | 'stale'. */
    function keep(subject, use, revision) {
        const had = known.get(subject);
        if (had && revision < had.revision) return 'stale';
        if (had && revision === had.revision) {
            if (had.use === use) had.at = now();   // the same answer again: confirmed, not changed
            return 'stale';
        }
        known.delete(subject);
        known.set(subject, { use, revision, at: now() });
        while (known.size > maxPeople) {
            const oldest = known.keys().next().value;
            known.delete(oldest);
            dropped(oldest);
        }
        return 'applied';
    }

    /** One POST /internal/ai-training/check for at most 500 people. → { subject: {use, revision} } or null. */
    async function askBatch(subjects) {
        const controller = new AbortController();
        let timer = null;
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(Object.assign(new Error('timed out'), { name: 'AbortError' }));
            }, timeoutMs);
        });
        const work = (async () => {
            const bearer = await token();
            if (!bearer) throw new Error('no service token');
            const res = await fetchImpl(`${base}/internal/ai-training/check`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${bearer}` },
                body: JSON.stringify({ subjects }),
                signal: controller.signal,
            });
            if (!res || res.status !== 200) return { status: res ? res.status : 0 };
            return { status: 200, data: await res.json().catch(() => null) };
        })();
        work.catch(() => {});
        try {
            const out = await Promise.race([work, deadline]);
            if (out.status !== 200) { logOnce(`the check answered ${out.status || 'nothing'}`); return null; }
            const data = out.data;
            if (!isObject(data) || !isObject(data.subjects) || typeof data.checked_at !== 'string') {
                logOnce('the check answered something that is not network.ai-training-check-result@1');
                return null;
            }
            const answers = {};
            for (const subject of subjects) {
                const a = data.subjects[subject];
                if (a === undefined) continue;   // unanswered: what was known stays, nothing is learned
                if (!isObject(a) || typeof a.use_for_training !== 'boolean' || !isRevision(a.revision, 0)) {
                    logOnce('the check answered a malformed entry');
                    return null;
                }
                answers[subject] = { use: a.use_for_training, revision: a.revision };
            }
            return answers;
        } catch (err) {
            logOnce(err && err.name === 'AbortError' ? `the check timed out after ${timeoutMs} ms` : `the check failed (${err && err.message ? err.message : err})`);
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    /** → { subject: boolean } for every string asked. */
    async function answers(subjects, { refresh = false } = {}) {
        const list = [...new Set((Array.isArray(subjects) ? subjects : [subjects]).filter((s) => typeof s === 'string' && s))];
        const ask = [];
        for (const subject of list) {
            if (!USER.test(subject)) continue;
            const had = known.get(subject);
            if (refresh || !had || now() - had.at >= recheckMs) ask.push(subject);
        }
        for (let i = 0; i < ask.length; i += MAX_SUBJECTS) {
            if (!refresh && now() < quietUntil) break;   // after a failed batch the rest is not asked either
            const batch = ask.slice(i, i + MAX_SUBJECTS);
            const flight = { subjects: new Set(batch), dropped: new Set(), cleared: false };
            flights.add(flight);
            let got;
            try { got = await askBatch(batch); } finally { flights.delete(flight); }
            if (!got) { quietUntil = now() + quietMs; continue; }
            if (flight.cleared) continue;
            for (const [subject, a] of Object.entries(got)) if (!flight.dropped.has(subject)) keep(subject, a.use, a.revision);
        }
        // Read what is known only now: an event that came in while the check was on its way is not overwritten.
        const out = {};
        for (const subject of list) {
            const had = USER.test(subject) ? known.get(subject) : undefined;
            out[subject] = had ? had.use : false;
        }
        return out;
    }

    const api = {
        /** Apply a verified network.ai_training.changed@1 event (envelope or payload). → 'applied' | 'stale' | 'invalid'. */
        onEvent(event) {
            const change = changeOf(event);
            if (!change) { logOnce('an event that is not network.ai_training.changed@1 was ignored'); return 'invalid'; }
            return keep(change.subject, change.use, change.revision);
        },
        /** True only when the newest answer known for the person is on. False on every doubt. */
        async allowed(subject, opts) {
            if (typeof subject !== 'string' || !USER.test(subject)) return false;
            return (await answers([subject], opts))[subject] === true;
        },
        /** The people whose newest answer is on, in input order, without duplicates; asked in batches of 500. */
        async filter(subjects, opts) {
            const list = [...new Set((Array.isArray(subjects) ? subjects : []).filter((s) => typeof s === 'string' && s))];
            if (!list.length) return [];
            const a = await answers(list, opts);
            return list.filter((subject) => a[subject] === true);
        },
        /** What is known now, without asking: { useForTraining, revision } or null. */
        known(subject) {
            const had = typeof subject === 'string' ? known.get(subject) : undefined;
            return had ? { useForTraining: had.use, revision: had.revision } : null;
        },
        /** Forget one person: the next read asks again, a check on its way stores nothing. → whether anything was known. */
        forget(subject) { dropped(subject); return known.delete(subject); },
        /** Forget everybody (checks already on their way store nothing). */
        clear() {
            for (const f of flights) f.cleared = true;
            known.clear();
            quietUntil = -Infinity;
        },
    };
    return api;
}

module.exports = {
    createAiTraining, MAX_SUBJECTS, DEFAULT_TIMEOUT_MS, DEFAULT_RECHECK_MS, DEFAULT_QUIET_MS, DEFAULT_MAX_PEOPLE,
};
