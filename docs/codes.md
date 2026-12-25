# Codes model plans

`openvibe-sdk/codes` uses a person's Network token for coding tasks and model plans.

```js
const { createClient } = require('openvibe-sdk/core');
const { createCodesClient } = require('openvibe-sdk/codes');
const codes = createCodesClient(createClient({ tokenProvider }));

const { presets } = await codes.modelPlans.presets();
const saved = await codes.modelPlans.put(presets.Balanced); // account default
const project = await codes.modelPlans.get({ project: 'prj_...' });
await codes.tasks.create({ text: 'Fix the parser', mode: 'repo', repo: 'owner/repo', preset: 'Deep' });
await codes.tasks.create({ text: 'Fix the parser', mode: 'repo', repo: 'owner/repo', plan: saved.resolved });
```

Pass `{ project }` to `modelPlans.put(plan, { project })` to save a project default. A task accepts either `plan` or `preset`. The service checks models against AI's registry and returns resolved choices and fallback reasons when a plan is saved.

## Mission Control

`codes.mission()` reads `GET /api/v1/me/mission`: the person's own orchestration status, the same one
openvibe.codes/mission shows, from what Codes stored (no refresh).

```js
const m = await codes.mission();
m.verdict;   // { state: 'ready' | 'needs_you' | 'not_ready', word: 'Needs you', why: '1 decision waits for you.' }
m.agents;    // { read: true, total, room, sign_in, unverified } or { read: false }
m.machines;  // { read: true, total, fresh, newest_report_at, oldest_report_at, fresh_within_minutes } or { read: false }
m.decisions; // { read: true, waiting } or { read: false }
m.orchestrator, m.work, m.last_24h, m.read_at, m.url;
```

- Only the person's own Network token reads it. Codes answers 401 to a service, app, mod or node token.
- While Codes' `CODES_MISSION_CONTROL` switch is off, the route is 404 and `mission()` throws. That is an error, not
  "nothing to do".
- A part Codes could not read, or one without its counts, is `{ read: false }`: unknown, never zero. An answer with no
  known verdict, or one that says ready while a part is unread, throws `sdk.bad_response`. It is never shown as ready.
