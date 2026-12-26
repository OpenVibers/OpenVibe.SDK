'use strict';
/**
 * openvibe-sdk/ai: OpenVibe.AI's run API (roadmap WS-F task 4). For first-party services (a Network
 * service token with ai.run.create / ai.run.read, audience openvibe.ai) and developer apps granted
 * them; workflows are namespaced by product (a caller may only run the namespaces it was granted).
 *
 *   const ai = createAiClient(client);
 *   const { run } = await ai.runs.create('live.stream.describe_frame', { image_url }, { wait: 20000 });
 *   const { run } = await ai.runs.create('blog.write_digest', { items }, { latency: 'background' });
 *   const done = run.status === 'succeeded' ? run : await ai.runs.waitFor(run.id);
 *   const summary = await ai.summarize({ text }, { wait: 30000 });   // ai.summarize, waited for
 *
 * A run may ask for the class it may wait in: { latency: 'interactive' | 'background' | 'batch' } and, for
 * a batch run, { deadlineHours: 1..72 } (how long the answer may take). The class belongs to the workflow:
 * a caller may ask for a slower class and never for a faster one, and a faster ask is clamped, not refused
 * — the run answers with the class it really ran in (run.latency_class), the tier it was priced on
 * (run.service_tier) and, when it was clamped, the class it was asked for (run.latency_clamped).
 *
 * create() answers { run } with 201 (finished within the wait, or served from cache), 202 (still queued
 * or running: poll get() or use waitFor()), or 200 (an idempotent replay: `replayed: true`). Pass an
 * idempotencyKey so a retried create never runs twice; creates are otherwise not retried. A quota
 * refusal or a full queue is a 429 error carrying Retry-After.
 *
 * ai.decide is the decisions door (2026-11-14): closed-set questions about one input, answered by the
 * model the caller names, by the default of the kind, or by OpenVibe's own choice — with the probabilities,
 * the confidence and the receipt of every step. ai.decideModels lists the models that can answer.
 *
 * ai.batches is the other door into AI: a batch is many prompts answered later, at half the retail
 * price (POST /api/v1/batches, GET /api/v1/batches, GET /api/v1/batches/:id, POST
 * /api/v1/batches/:id/cancel). The answers are not waited for: the batch says where it stands.
 */
const { OpenVibeError, isOpenVibeError } = require('./core/errors');

const enc = encodeURIComponent;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const OPS = ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'embed'];
const CLASSES = ['interactive', 'background', 'batch'];

function createAiClient(client, defaults = {}) {
    const { baseUrl } = defaults;
    const call = (opts, o = {}) => client.json({ service: 'ai', baseUrl, audience: 'openvibe.ai', ...opts, signal: o.signal, ...(typeof o.timeoutMs === 'number' ? { timeoutMs: o.timeoutMs } : {}), ...(typeof o.deadlineMs === 'number' ? { deadlineMs: o.deadlineMs } : {}) });
    const writeOpts = (o) => (o.idempotencyKey ? { idempotencyKey: o.idempotencyKey } : { idempotencyKey: false });
    const waitQuery = (o) => (o.wait != null ? { wait: Math.max(0, Math.floor(o.wait)) } : undefined);
    const orNull = (p) => p.catch((err) => { if (isOpenVibeError(err) && err.status === 404) return null; throw err; });
    // The options a run carries: what the caller asks for (options.latency: interactive, background or
    // batch) and, for a batch run, how long the answer may take (options.deadline_hours: 1 to 72). A caller
    // may ask for a slower class than the workflow allows and never for a faster one; a faster ask is
    // clamped by the service and the run says so (run.latency_clamped).
    const runOptions = (o) => {
        if (o.latency == null && o.deadlineHours == null) return o.options;
        const options = { ...(o.options || {}) };
        if (o.latency != null) options.latency = o.latency;
        if (o.deadlineHours != null) options.deadline_hours = o.deadlineHours;
        return options;
    };

    const runs = {
        /** workflow key (e.g. 'wiki.generate_page'), its input; o: { wait (ms), version, idempotencyKey, target, attribution, onBehalfOf, latency, deadlineHours, options } */
        create(workflow, input = {}, o = {}) {
            const body = { workflow, input };
            if (o.choice !== undefined) body.choice = o.choice;
            if (o.task !== undefined) body.task = o.task;
            if (o.version != null) body.version = o.version;
            if (o.target !== undefined) body.target = o.target;
            if (o.attribution !== undefined) body.attribution = o.attribution;
            if (o.onBehalfOf !== undefined) body.on_behalf_of = o.onBehalfOf;
            const options = runOptions(o);
            if (options !== undefined) body.options = options;
            return call({ method: 'POST', path: '/api/v1/runs', query: waitQuery(o), json: body, ...writeOpts(o) }, o);
        },
        list: (query = {}, o = {}) => call({ path: '/api/v1/runs', query }, o),
        get: (id, o = {}) => orNull(call({ path: `/api/v1/runs/${enc(id)}` }, o)),
        cancel: (id, o = {}) => call({ method: 'POST', path: `/api/v1/runs/${enc(id)}/cancel`, idempotencyKey: false }, o),
        retry: (id, o = {}) => call({ method: 'POST', path: `/api/v1/runs/${enc(id)}/retry`, query: waitQuery(o), ...writeOpts(o) }, o),
        citations: (id, o = {}) => call({ path: `/api/v1/runs/${enc(id)}/citations` }, o),
        addCitations: (id, citations, o = {}) => call({ method: 'POST', path: `/api/v1/runs/${enc(id)}/citations`, json: { citations }, idempotencyKey: false }, o),
        /**
         * Poll get() until the run finishes (succeeded, failed or cancelled) or `timeoutMs` passes. → the run
         *
         * A run of the batch class may take hours. When the wait is over and the run is a batch run, the
         * pending run is returned instead of an error: its status says where it stands (queued, running).
         * The answer comes later, with the run's completion event (ai.run.succeeded) or the webhook the run
         * was made with — a caller that wants the answer in hand reads it there, not from a wait.
         */
        async waitFor(id, { intervalMs = 1000, timeoutMs = 120000, signal, initialRun } = {}) {
            const until = Date.now() + timeoutMs;
            const abortedError = () => {
                const e = new Error('aborted');
                e.code = 'sdk.aborted';
                e.cause = signal && signal.reason !== undefined ? signal.reason : undefined;
                return e;
            };
            let lastRun = initialRun || null;
            // One deadline across the whole wait (10:07, 10:12): never START a poll once the
            // budget is spent, each poll's own request gets only the REMAINING budget (so a
            // slow GET aborts at the deadline instead of returning late), and a terminal answer
            // landing after the deadline is late, not in-time -- except a batch run, which is
            // never late: its last known state is preserved and returned.
            const expired = (run) => {
                if (run && run.latency_class === 'batch') return run;
                throw new Error(`run ${id} still ${run ? run.status : 'unknown'} after ${timeoutMs} ms`);
            };
            for (;;) {
                if (signal && signal.aborted) throw abortedError();
                if (Date.now() >= until) return expired(lastRun);
                // ONE deadline for the whole poll request (10:21): remaining budget rides as
                // BOTH the per-attempt timeout and the call deadline, so auth, retries and
                // backoff inside the core client all stop at `until` -- a 30 ms wait cannot
                // stretch into three timed-out GETs.
                const remainingMs = Math.max(1, until - Date.now());
                let got;
                try {
                    got = await runs.get(id, { signal, timeoutMs: remainingMs, deadlineMs: remainingMs });
                } catch (err) {
                    // A poll that spent the budget is an expiry, not a failure: the last
                    // known state decides (a batch run returns as itself, seeded from
                    // create when given). Caller cancellation and unrelated errors surface.
                    if (signal && signal.aborted) throw err;
                    if (err && (err.code === 'sdk.deadline_exceeded' || err.code === 'sdk.timeout')) return expired(lastRun);
                    throw err;
                }
                const run = got && (got.run || got);
                if (!run) throw new Error(`run ${id} not found`);
                lastRun = run;
                if (TERMINAL.has(run.status)) {
                    if (Date.now() > until && run.latency_class !== 'batch') return expired(run);
                    return run;
                }
                const remaining = until - Date.now();
                if (remaining <= 0) return expired(run);
                // The poll sleep itself is cancellable (10:40): an abort wakes it now,
                // never after intervalMs; the deadline cap is already folded into waitMs.
                const waitMs = Math.min(intervalMs, remaining);
                if (waitMs > 0) {
                    try {
                        await new Promise((resolve, reject) => {
                            const onAbort = () => { clearTimeout(timer); reject(signal && signal.reason !== undefined ? signal.reason : new Error('aborted')); };
                            const timer = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, waitMs);
                            if (signal) {
                                if (signal.aborted) { clearTimeout(timer); reject(signal.reason !== undefined ? signal.reason : new Error('aborted')); return; }
                                signal.addEventListener('abort', onAbort, { once: true });
                            }
                        });
                    } catch (e) {
                        if (signal && signal.aborted) throw abortedError();
                        throw e;
                    }
                }
                if (signal && signal.aborted) throw abortedError();
            }
        },
    };

    const tasks = (o = {}) => call({ path: '/api/v1/tasks' }, o);
    /** What AI can make (GET /api/v1/creations; public, cached, CORS open) → { creations, count, generated_at } */
    const creations = (o = {}) => call({ path: '/api/v1/creations', auth: false }, o);
    /**
     * The decisions answer: closed-set questions about one input (yes or no, one of a list, a rubric level),
     * each with its probabilities and a confidence. The model that answers is the one `model` names (an id from
     * decideModels()), else the default of the `kind` (routing, moderation, grading, tool_choice, other), else
     * OpenVibe's own choice. An answer that is not sure enough is asked again of the next model in the kind's
     * ladder; the receipt lists every step and what it cost.
     */
    const decide = (request = {}, o = {}) => {
        const body = {};
        for (const key of ['input', 'questions', 'model', 'kind', 'prefer']) {
            if (request && request[key] !== undefined) body[key] = request[key];
        }
        return call({ method: 'POST', path: '/api/v1/decisions', json: body, ...writeOpts(o) }, o);
    };
    /** The models that can answer a decision (public): their price, their measured speed and their calibration. */
    const decideModels = (o = {}) => call({ path: '/api/v1/decisions/models', auth: false }, o);
    /**
     * The person's own OpenVibe AI allowance today (GET /api/v1/me/allowance). It takes no subject: OpenVibe.AI answers
     * for the person whose token asks (pass it as { userToken }, or use a client carrying it) and refuses a service,
     * even one acting for them. Only these fields come back, so a balance or credit field AI may add never rides along:
     *   { tier, unlimited, tokens, used, left, resets_at }   left is null only when unlimited
     * null when AI says it does not know (its abuse module is off, or the subject is not a person); a refusal, an
     * outage or an answer that is not an allowance throws, so a failure is never shown as "none left". Nothing is
     * cached: each call reads the token it is given, so a switched account never sees the last person's number.
     */
    const allowance = {
        async mine(o = {}) {
            const out = await call({ path: '/api/v1/me/allowance', ...(o.userToken != null ? { token: o.userToken } : {}) }, o);
            const bad = (why) => new OpenVibeError({ code: 'ai.allowance_invalid', message: `ai.allowance.mine: ${why}` });
            if (!out || typeof out !== 'object' || !('allowance' in out)) throw bad('the answer has no allowance');
            const a = out.allowance;
            if (a === null) return null;
            if (!a || typeof a !== 'object') throw bad('the allowance is not an object');
            const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
            const unlimited = a.unlimited === true;
            const tokens = count(a.tokens);
            const used = count(a.used);
            const left = unlimited ? null : count(a.left);
            if (!unlimited && (left === null || tokens === null)) throw bad('a capped allowance needs tokens and left');
            const resets = typeof a.resets_at === 'string' && Number.isFinite(Date.parse(a.resets_at)) ? a.resets_at : null;
            return { tier: typeof a.tier === 'string' ? a.tier : null, unlimited, tokens, used, left: left === null ? null : Math.min(left, tokens), resets_at: resets };
        },
    };
    const choices = {
        get: (task, o = {}) => call({ path: '/api/v1/choices', query: { task } }, o),
        set: (task, choice, o = {}) => call({ method: 'PUT', path: `/api/v1/me/choices/${enc(task)}`, json: choice, idempotencyKey: false }, o),
    };
    const run = (task, input = {}, o = {}) => {
        const body = { task, input, ...(o.choice ? { choice: o.choice } : {}), ...(o.onBehalfOf ? { on_behalf_of: o.onBehalfOf } : {}), ...(runOptions(o) ? { options: runOptions(o) } : {}) };
        return call({ method: 'POST', path: '/api/v1/runs', query: waitQuery(o), json: body, ...writeOpts(o) }, o);
    };
    /** A typed file-capable turn through the ai.complete workflow; output_file stores the answer in Media. */
    const turn = (input, o = {}) => runs.create('ai.complete', input, o);
    const admin = { defaults: (value, o = {}) => call({ path: '/api/v1/admin/task-defaults', ...(value === undefined ? {} : { method: 'PUT', json: value, idempotencyKey: false }) }, o) };
    /**
     * Images (AI 12-13, "images, adjustable"): a picture for a named job, whose model order (free first, best first or the
     * owner's order), most a picture, day budget and size are set on Exchange's Images page; OpenVibe's own pictures stay
     * inside the images-wide day budget. The owner reads every job, model and budget, and sets the budget and a model.
     *   const { run } = await ai.images.generate({ task: 'live.rundown.cover', prompt: 'a goose on a lake' });
     *   run.output.images[0].b64   // run.usage.cost_usd is the picture's price
     */
    /**
     * Plan credits (AI 12-13): the monthly API credit an account gets with a plan (Claude Max, ChatGPT Pro). list() answers
     * each one's use this cycle, what is left, today's spend against today's pace (the router prefers a provider with credit
     * while today is under it) and the next grant; set() records or changes one (status 'disabled' stops it).
     */
    const credits = {
        list: (o = {}) => call({ path: '/api/v1/admin/console/credits' }, o),
        set: ({ provider, monthlyUsd, resetsDay = 1, label = null, sourceUrl = null, status = 'active' } = {}, o = {}) => call({ method: 'POST', path: '/api/v1/admin/console/credits',
            json: { provider_key: provider, monthly_usd: monthlyUsd, resets_day: resetsDay, label, source_url: sourceUrl, status }, idempotencyKey: false }, o),
    };
    const images = {
        /** { task = 'image.generate', prompt, size ('1344x768'), n (1-4), maxCostUsd }; o: { wait (ms, default 120000), idempotencyKey, onBehalfOf } */
        generate: ({ task = 'image.generate', prompt, size, n, maxCostUsd } = {}, o = {}) => run(task, {
            prompt, ...(size ? { size } : {}), ...(n ? { n } : {}), ...(maxCostUsd != null ? { max_cost_usd: maxCostUsd } : {}),
        }, { wait: 120000, ...o }),
        /** The owner's Images view: { budget, tasks, models, recent, prefer }. */
        overview: (o = {}) => call({ path: '/api/v1/admin/console/images' }, o),
        /** The images-wide budget of OpenVibe's own pictures; null for no limit. */
        budget: ({ dailyUsd = null, monthlyUsd = null } = {}, o = {}) => call({ method: 'POST', path: '/api/v1/admin/console/images/budget',
            json: { daily_usd: dailyUsd, monthly_usd: monthlyUsd }, idempotencyKey: false }, o),
        /** One image model's switch and price per picture (a model needs a price before it is turned on). */
        model: ({ provider, model, on, pricePerPictureUsd } = {}, o = {}) => call({ method: 'POST', path: '/api/v1/admin/console/images/models',
            json: { provider, model, ...(on !== undefined ? { on } : {}), ...(pricePerPictureUsd !== undefined ? { price_per_picture_usd: pricePerPictureUsd } : {}) }, idempotencyKey: false }, o),
        /** A job's policy: { prefer: 'free' | 'quality' | 'order', maxUsdPerPicture, budgetUsdPerDay, size }, kept with the rest of its default. */
        async policy(task, { prefer, maxUsdPerPicture, budgetUsdPerDay, size } = {}, o = {}) {
            const all = await admin.defaults(undefined, o);
            const auto = { model: 'openvibe/auto', source: 'openvibe' };
            const current = (all && all.defaults && all.defaults[task]) || { signed_out: auto, signed_in: auto, fallbacks: [] };
            const value = { ...current, ...(prefer !== undefined ? { prefer } : {}), ...(maxUsdPerPicture !== undefined ? { max_cost_usd: maxUsdPerPicture } : {}),
                ...(budgetUsdPerDay !== undefined ? { budget_usd_per_day: budgetUsdPerDay } : {}), ...(size !== undefined ? { size } : {}) };
            return admin.defaults({ defaults: [{ task, value }] }, o);
        },
    };

    const batches = {
        /** The prompts of a batch (a string, or { prompt, model }); o: { model, deadlineHours, idempotencyKey } → { batch } */
        create(items, o = {}) {
            const body = { items };
            if (o.model != null) body.model = o.model;
            if (o.deadlineHours != null) body.deadline_hours = o.deadlineHours;
            return call({ method: 'POST', path: '/api/v1/batches', json: body, ...writeOpts(o) }, o);
        },
        /** The caller's own batches, newest first → { batches } */
        list: (query = {}, o = {}) => call({ path: '/api/v1/batches', query }, o),
        /** One batch with its items → { batch } (null when there is no such batch) */
        get: (id, o = {}) => orNull(call({ path: `/api/v1/batches/${enc(id)}` }, o)),
        /**
         * Cancel a batch → { batch }
         *
         * Only the prompts that never had a run are cancelled, and nothing is charged for them. A prompt
         * that already has a run (the provider is working on it) goes on and settles on its own path: it
         * keeps its status, the answer says so, and nobody is told it was not charged.
         */
        cancel: (id, o = {}) => call({ method: 'POST', path: `/api/v1/batches/${enc(id)}/cancel`, idempotencyKey: false }, o),
    };

    // Files live in Media; turns carry only their Media object references.
    const fileObjects = defaults.objectsClient || (defaults.media ? require('./objects').createObjectsClient(defaults.media) : null);
    const requireFiles = (method) => { if (!fileObjects) throw new TypeError(`ai.files.${method}: configure defaults.media or defaults.objectsClient`); };
    const files = {
        async attach(data, { filename, mediaType, subject, signal, ...options } = {}) {
            requireFiles('attach');
            const owner = subject || (defaults.media && defaults.media.subject);
            if (!owner) throw new TypeError('ai.files.attach: subject (the person who may read this file) is required');
            // Unlisted, not listed anywhere, and readable by its (unguessable) Media id: the AI service reads a
            // turn's file by reference from Media's public bytes URL, which a private object would refuse. A caller
            // that has a Media read path of its own may pass visibility: 'private' and send the read result instead.
            const obj = await fileObjects.upload(data, { kind: 'file', visibility: 'unlisted', filename, mimeType: mediaType, subject: owner, signal, ...options });
            return { id: obj.id, name: obj.filename || filename || 'file', media_type: obj.mime_type || mediaType || 'application/octet-stream', size: obj.size_bytes,
                storage: { provider: 'media', key: obj.id }, access: { readers: [owner] },
                read: { method: 'not_readable', reason: 'File is attached; AI has not read it yet.' }, role: 'input' };
        },
        async list(options = {}) {
            requireFiles('list');
            const page = await fileObjects.list({ kind: 'file', ...options });
            return { ...page, files: (page.objects || []).map((obj) => ({ id: obj.id, name: obj.filename, media_type: obj.mime_type, size: obj.size_bytes,
                storage: { provider: 'media', key: obj.id }, access: { readers: [obj.owner_id].filter(Boolean) },
                read: { method: 'not_readable', reason: 'Read this file to obtain its contents.' }, role: 'input' })) };
        },
        async read(id, { ttl = 300, signal } = {}) {
            requireFiles('read');
            const fetchImpl = defaults.fetch || globalThis.fetch;
            // A signed URL is the private read path. An unlisted object (an attached file, or an artifact in
            // another tenant's namespace) is also served by its public bytes URL, so a caller without a Media
            // read grant for that tenant can still read it by its unguessable med_… id.
            let url = null;
            try { url = (await fileObjects.signedUrl(id, { ttl })).url; } catch { url = null; }
            let response = url ? await fetchImpl(url, { signal }) : null;
            if (!response || !response.ok) {
                const base = String((defaults.media && defaults.media.baseUrl) || (typeof fileObjects.baseUrl === 'function' ? await fileObjects.baseUrl() : '')).replace(/\/+$/, '');
                if (!base) throw new Error(`ai.files.read: Media answered ${response ? response.status : 'no signed URL'}`);
                response = await fetchImpl(`${base}/o/${enc(id)}`, { signal });
            }
            if (!response.ok) throw new Error(`ai.files.read: Media answered ${response.status}`);
            return { file: await fileObjects.get(id), bytes: new Uint8Array(await response.arrayBuffer()) };
        },
        remove(id) { requireFiles('remove'); return fileObjects.delete(id); },
    };

    const metrics = require('./ai-metrics').createMetricsClient(call);
    const api = { tasks, creations, allowance, choices, run, turn, admin, images, credits, runs, batches, files, metrics, decide, decideModels, TERMINAL, CLASSES };
    // Direct operations: a run of workflow ai.<op> with the input as the body, waited for by AI.
    for (const op of OPS) {
        api[op] = (input = {}, o = {}) => call({ method: 'POST', path: `/api/v1/${op}`, query: waitQuery(o),
            json: { ...input, ...(o.target !== undefined ? { target: o.target } : {}), ...(o.attribution !== undefined ? { attribution: o.attribution } : {}), ...(runOptions(o) !== undefined ? { options: runOptions(o) } : {}) },
            ...writeOpts(o) }, o);
    }
    return api;
}

module.exports = { createAiClient, TERMINAL, OPS, CLASSES };
