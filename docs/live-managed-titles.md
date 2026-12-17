# Owner-only Live titles

Pass the owner's OpenVibe Network token to the Live client. These methods take the
**managed slot ID**, not a live session ID, stream key, channel handle or user ID.
Having a WHIP stream key does not give access to these routes.

```js
const { createClient } = require('openvibe-sdk/core');
const { createLiveClient } = require('openvibe-sdk/live');
const live = createLiveClient(createClient({ tokenProvider }));

const { suggestions } = await live.slots.titleSuggestions(slotId, { keyword: 'robot walk' });
await live.slots.setAutoTitle(slotId, {
    enabled: true,
    mode: 'auto',
    seed_title: 'Evening robot walk',
    keyword: 'robot walk',
    instructions: 'Use short titles.',
});
const state = await live.slots.getAutoTitle(slotId);
```

- `titleSuggestions(id, { keyword?, limit?, signal? })` calls `GET /api/streams/managed/:id/title-suggestions`.
  Live accepts limits from six to ten and defaults to eight. Suggestions are `{ title, why, source }`. Asking for suggestions does not apply them.
- `getAutoTitle(id, { signal? })` calls `GET /api/streams/managed/:id/auto-title`. The state includes
  `enabled`, `mode`, `seed_title`, `keyword`, `next_check_at`, `last_signal` and
  `history: [{ title, source, at, reason }]`. Live decides the timing, signal freshness and whether a title
  changes. Inactive or unrecognized state is returned unchanged; an upcoming check is not a promise of a title change.
- `setAutoTitle(id, settings, { signal? })` calls `PUT /api/streams/managed/:id/auto-title` with
  `{ enabled, mode, seed_title, keyword, instructions }`. Use `mode: 'auto'` or `'lock'`. It
  returns the saved state. An omitted field is left unchanged; send at least one setting. Before writing,
  it reads current state and requires Live's v2 response marker. On a legacy response it throws `live.auto_title_v2_unavailable` without sending a PUT.

All three calls are authenticated. The SDK does not fall back to a public route or guess missing fields.
Updates and suggestion generation are not automatically retried. For the old Go Live card's three simple
title ideas, the existing `slots.titleIdeas` method is unchanged.

**Rollout:** keep SDK writes disabled until every serving Live instance supports managed auto-title v2.
Stop v2 writes before rolling back below that release. A readiness read and a write can land on
different nodes, and older Live instances silently ignore the newer mode and title fields on this
URL. The readiness check is not a substitute for that deployment invariant.
