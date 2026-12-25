'use strict';
/**
 * openvibe-sdk/codes — OpenVibe.Codes for apps: the person's coding tasks as the Dock's Code tab lists, starts and
 * stops them. Routes at https://openvibe.codes/api/v1; the person's own Network access token.
 *
 *   const codes = createCodesClient(createClient({ tokenProvider }));
 *   const { tasks } = await codes.tasks.list({ limit: 8 });   // running first, codes.task-summary@1
 *   const { id, url } = await codes.tasks.create({ text: 'Add a test.', mode: 'repo', repo: 'octocat/Hello-World' });
 *   await codes.tasks.stop(id);                                // { ok: true }
 *   const { agents } = await codes.usage();                    // each coding agent's plan windows: used %, resets_at
 *   await codes.spare.add({ prompt: 'Add tests', repo: 'owner/name' });   // spare usage: run before a plan resets
 *   const { verdict } = await codes.mission();                 // Mission Control: ready | needs_you | not_ready
 *
 * A task is its requester's own: another person's id is 404. Creates are never retried on their own (a retry would
 * start a second task); neither is a stop (a task already ended answers 409). The person token rides every call.
 */
const { OpenVibeError } = require('./core/errors');

const enc = encodeURIComponent;

const TASK = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;
const SPARE = /^spt_[0-9A-HJKMNP-TV-Z]{26}$/;
const MODES = ['create', 'openvibe', 'repo'];
const PRESETS = ['Fast', 'Balanced', 'Deep', 'Council'];
const MISSION_STATES = ['ready', 'needs_you', 'not_ready'];
// The parts of Mission Control Codes may fail to read, with the counts each must carry when it says it read them.
const MISSION_PARTS = { agents: ['total', 'room', 'sign_in', 'unverified'], machines: ['total', 'fresh'], decisions: ['waiting'] };

/**
 * Codes' Mission Control answer, checked. A part without its counts is `{ read: false }` (unknown, never zero). An
 * answer with no known verdict, or one that says ready while a part is unknown, is sdk.bad_response: never ready.
 */
function missionOf(data) {
    const bad = (what) => { throw new OpenVibeError({ code: 'sdk.bad_response', message: `Codes returned a Mission Control answer ${what}` }); };
    if (!data || typeof data !== 'object' || Array.isArray(data)) bad('that is not an object');
    const verdict = data.verdict;
    if (!verdict || typeof verdict !== 'object' || !MISSION_STATES.includes(verdict.state)) bad('with no known verdict');
    const out = { ...data };
    for (const [part, counts] of Object.entries(MISSION_PARTS)) {
        const v = data[part];
        const read = v && typeof v === 'object' && v.read === true && counts.every((k) => Number.isInteger(v[k]) && v[k] >= 0);
        out[part] = read ? v : { read: false };
    }
    if (verdict.state === 'ready' && Object.keys(MISSION_PARTS).some((part) => !out[part].read)) bad('that says ready while a part is unread');
    return out;
}

function createCodesClient(client, { baseUrl } = {}) {
    if (!client || typeof client.json !== 'function' || typeof client.request !== 'function') throw new TypeError('createCodesClient: pass an openvibe-sdk/core client');
    const at = { service: 'codes', baseUrl, audience: 'openvibe.codes' };
    const call = (opts) => client.json({ ...at, ...opts });
    const once = (opts) => call({ ...opts, idempotencyKey: false });
    const id = (v) => {
        if (!TASK.test(String(v || ''))) throw new TypeError('codes: a task id is tsk_…');
        return enc(String(v));
    };

    return {
        tasks: {
            /** The person's latest tasks, running first (codes.task-summary@1). */
            list: ({ limit = 8, signal } = {}) => {
                const n = Number(limit);
                if (!Number.isInteger(n) || n < 1 || n > 50) throw new TypeError('codes.tasks.list: limit is 1-50');
                return call({ path: '/api/v1/me/tasks', query: { limit: n }, signal });
            },
            /** Start one the Dock's way: the words, where it starts, and what it carries. → { id, url }. */
            create: ({ text, mode, repo, attachments, plan, preset } = {}, { signal } = {}) => {
                if (typeof text !== 'string' || !text.trim()) throw new TypeError('codes.tasks.create: text is the instruction in plain words');
                if (!MODES.includes(mode)) throw new TypeError('codes.tasks.create: mode is create, openvibe or repo');
                if (repo != null && (typeof repo !== 'string' || !repo.trim())) throw new TypeError('codes.tasks.create: repo is a repository address');
                if (attachments != null && (!Array.isArray(attachments) || attachments.some((a) => typeof a !== 'string'))) {
                    throw new TypeError('codes.tasks.create: attachments are composer attachment ids');
                }
                if (plan != null && (typeof plan !== 'object' || Array.isArray(plan))) throw new TypeError('codes.tasks.create: plan is a model plan object');
                if (preset != null && !PRESETS.includes(preset)) throw new TypeError('codes.tasks.create: preset is Fast, Balanced, Deep or Council');
                if (plan != null && preset != null) throw new TypeError('codes.tasks.create: choose plan or preset');
                if (mode === 'create' && (plan != null || preset != null)) throw new TypeError('codes.tasks.create: model plans apply to coding tasks, not Space handoffs');
                return once({
                    method: 'POST', path: '/api/v1/tasks',
                    json: { text, mode, ...(repo ? { repo } : {}), ...(attachments ? { attachments } : {}),
                        ...(plan ? { plan } : {}), ...(preset ? { preset } : {}) }, signal,
                });
            },
            /** Stop the running attempt; nothing carries it on. → { ok: true }. */
            stop: (taskId, { signal } = {}) => once({ method: 'POST', path: `/api/v1/tasks/${id(taskId)}/stop`, signal }),
        },
        /**
         * What each of the person's coding agents has left (Codes C9c fleet, plan §AD.37): per agent its plan windows
         * (used %, resets_at) and whether the spare list would use it now, and why.
         */
        usage: ({ signal } = {}) => call({ path: '/api/v1/me/usage', signal }),
        /**
         * Mission Control (openvibe.codes/mission as JSON, plan new 189): the person's own orchestration status from what
         * Codes stored: verdict { state, word, why }, agents, machines, decisions, orchestrator, work, last_24h, read_at,
         * url. Only the person's own token reads it; Codes answers 404 while its switch is off (an error, not "nothing").
         */
        mission: async ({ signal } = {}) => missionOf(await call({ path: '/api/v1/me/mission', signal })),
        /**
         * Spare usage (plan §AD.37): a list the person's agents work through when a plan window resets soon with time
         * left and the agent is idle. The same list openvibe.codes/settings/spare, openvibe.my and Actor show.
         */
        spare: {
            /** → { settings, tasks, agents } */
            get: ({ signal } = {}) => call({ path: '/api/v1/me/spare', signal }),
            /** { enabled, reset_within_hours, min_left_pct, keep_pct, max_running, agents } → { settings } */
            settings: (settings, { signal } = {}) => {
                if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new TypeError('codes.spare.settings: pass the settings to change');
                return once({ method: 'PUT', path: '/api/v1/me/spare', json: settings, signal });
            },
            /**
             * { prompt, repo, title?, agent?, priority?, repeat? } → { task }; or a loop: { loop, repo, site? }
             * (accessibility, security, latency, tests, docs, dependencies: a repeating task that ends in a pull request).
             */
            add: (task, { signal } = {}) => {
                const loop = task && typeof task.loop === 'string' && task.loop.trim();
                if (!task || (!loop && (typeof task.prompt !== 'string' || !task.prompt.trim()))) throw new TypeError('codes.spare.add: prompt is what to do (or loop names one)');
                if (typeof task.repo !== 'string' || !task.repo.trim()) throw new TypeError('codes.spare.add: repo is owner/name or an https address');
                return once({ method: 'POST', path: '/api/v1/me/spare/tasks', json: task, signal });
            },
            /** The loops a task can be: [{ id, name, what }] */
            loops: ({ signal } = {}) => call({ path: '/api/v1/me/spare/loops', signal }),
            /** Change a task, or pause/queue it ({ state: 'paused' | 'queued' }) → { task } */
            update: (taskId, patch, { signal } = {}) => {
                if (!SPARE.test(String(taskId || ''))) throw new TypeError('codes.spare: a task id is spt_…');
                return once({ method: 'PATCH', path: `/api/v1/me/spare/tasks/${enc(taskId)}`, json: patch || {}, signal });
            },
            remove: (taskId, { signal } = {}) => {
                if (!SPARE.test(String(taskId || ''))) throw new TypeError('codes.spare: a task id is spt_…');
                return once({ method: 'DELETE', path: `/api/v1/me/spare/tasks/${enc(taskId)}`, signal });
            },
        },
        modelPlans: {
            /** The account default and optional project's effective plan. */
            get: ({ project, signal } = {}) => call({ path: '/api/v1/model-plans', ...(project ? { query: { project } } : {}), signal }),
            /** Save an account or project plan; the service validates models and returns its resolved choices. */
            put: (plan, { project, signal } = {}) => {
                if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new TypeError('codes.modelPlans.put: plan is a model plan object');
                if (project != null && (typeof project !== 'string' || !project.trim())) throw new TypeError('codes.modelPlans.put: project is a project id');
                return once({ method: 'PUT', path: '/api/v1/model-plans', ...(project ? { query: { project } } : {}), json: { plan }, signal });
            },
            /** Copyable Fast, Balanced, Deep and Council plans. */
            presets: ({ signal } = {}) => call({ path: '/api/v1/model-plans/presets', signal }),
        },
    };
}

module.exports = { createCodesClient };
