# Views

`openvibe-sdk/views` is the client for OpenVibe.Media's view store and OpenVibe.Report's views API. It works in Node
and in the browser (no Node modules), with `fetchImpl` (default `globalThis.fetch`) for a server or a test.

```js
const { track, counts, aggregate, report } = require('openvibe-sdk/views');
```

## Two counts

Every number has two sides (12-16):

| | **views** (public) | **real** (creator, admin, first-party service) |
|---|---|---|
| Counts | Every time it was seen: an `impression` (a card half on screen for a second), a `preview`, an `open` (a page or room), a play or replay (`watch`/`live` with `start: true`), or a `bot` | A person or anonymous session that actually watched: 3 s of play, 5 s live, 5 s on a page or in a room, 10 s of a preview; once per 30 minutes |
| Extra | — | `people`, `engaged`, `completed`, `watch_seconds`, `avg_watch_seconds`, `click_through`, `real_share`, `bot_share`, `by_site` |

## Refs and events

A ref names an item in its owner's space:

```js
{ service: 'media', kind: 'vod', id: '42', site: 'live', creator: 'usr_…' }
```

- `service` and `kind` are lowercase ids; `site` is the site that showed it; `creator` is the owner's Network
  canonical subject (so the owner's own token can read the real numbers).
- A server or a community app reporting views of its own items puts its app id in `ref.service` (for example
  `community`); `track`'s `service` option fills it in when a ref leaves it out.

An event is `{ ref, how, seconds, start?, of_seconds?, session?, agent?, subject? }`:

- `how`: `impression`, `preview`, `open`, `watch`, `live`, `chat` (a service records a person posting in a room, thread or reply as engaged; `seconds: 0`) and `bot` with `agent` (a first-party service only).
- `subject`: the posting or acting person's canonical Network subject (`usr_…`), for a service recording an event for that person (for example `how: 'chat'`). Media credits it only when the caller is a service holding `media.views.record` for the ref's own namespace; otherwise Media ignores it (and falls back to the session/request actor).
- `seconds` is cumulative for the session and item: a heartbeat resends the growing number; a retry sends the same
  number and never counts twice.
- `start: true` on a play or replay (a real start, not a resume).
- `session`: the anonymous session id a signed-out viewer's page keeps (8–128 characters of letters, digits,
  `. _ ~ -`). A signed-in viewer sends their Network token as `token` instead.

## `track(events, { token, session, fetchImpl, service, baseUrl, signal })`

Posts to `POST https://openvibe.media/api/v1/views`. Up to 20 events a call; more are split in order into calls of
20 and the answers' `results` are joined.

```js
const { results } = await track(
    { ref: { service: 'community', kind: 'post', id: '42' }, how: 'impression', seconds: 1 },
    { session, service: 'community' },
);
// results: [{ accepted, public, counted, engaged, reason? }]
```

A signed-in viewer passes `token` (a Network token string, or a function returning one):

```js
await track(events, { token: personToken });
```

## `counts(refs, { token, real, fetchImpl, baseUrl, signal })`

Reads `GET https://openvibe.media/api/v1/views/counts?refs=<JSON>`. One ref or an array; more than 50 are split into
calls of 50 and their `counts` joined. The answer is keyed `service:kind:id`:

```js
const { counts } = await counts([
    { service: 'media', kind: 'vod', id: '42' },
    { service: 'live', kind: 'clip', id: '7' },
]);
// counts['media:vod:42'].views, .peak_concurrent — and, with { real: true, token }, .real { watched, people, … }
```

`real: true` sends `real=1` with the token: the creator's own token, an admin's, or a service token. Never show
`counts.real` to the public.

## `aggregate({ scope, id, days, real, token, … })`

Reads `GET https://openvibe.media/api/v1/views/aggregate` for Report's numbers: per item, creator or site over
`days` (1–365).

```js
const mine = await aggregate({ scope: 'creator', id: subject, days: 7, real: true, token: serviceToken });
// { scope, id, days, from, to, real, rows, totals, daily? }
```

- `real: true` adds `real=1` with the token (a service token or an admin gets every scope; a person gets their own
  `scope=creator`; a site's totals are open stats).
- Optional filters: `creator` (one creator's items: `scope=item&creator=…` top items, `scope=site&creator=…` views
  by site), `service`, `kind`, `item_id` (for example a single item's views by site), `limit`, `offset_days` (the
  window moved back, the period before), `by_day` (adds `daily: [{ day, views, …real }]`, oldest first), `by_agent`
  (adds `bots: [{ agent, views }]`, the crawlers that looked, in real answers for one item or one creator), `by_hour`
  (adds `hours` for the last 48 UTC hours), `by_kind` (adds `by_kind: [{ service, kind, views, …real }]`, grouped by
  service and kind) and `people` (adds `people` new vs returning for one item or one creator).

## `retention(ref, { token, fetchImpl, baseUrl, signal })`

Reads `GET https://openvibe.media/api/v1/views/retention?service=&kind=&id=`: one item's watch-through curve as 20
mutually exclusive 5 % buckets, each the number of people whose furthest point fell inside that span of the item
(not cumulative; every person is counted in one bucket only). A creator's own token, an admin's or a first-party
service token can read it; anyone else gets a 403 `OpenVibeError` (`views.retention`).

```js
const { buckets } = await retention({ service: 'media', kind: 'vod', id: '42' }, { token: creatorToken });
// buckets: [100, 82, 64, 41, 25, 12, 8, 4, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0] (20 buckets, not cumulative)
```

## `report.me({ token, days, fetchImpl, baseUrl, signal })`

Reads `GET https://openvibe.report/api/v1/views/me` for the signed-in creator's own numbers (`days` is 7, 30 or 90;
30 by default; the token is the person's Network token). The answer has Media's totals, the period before and the
change in %, the share of views by site, the top 20 items, the days and the funnel:

```js
const me = await report.me({ token: personToken, days: 30 });
// { subject, days, from, to, totals, previous: { from, to, totals }, change_pct, funnel, by_site, by_day, top_items }
```

The funnel is Media's five stages — `impressions`, `views`, `watched`, `engaged`, `completed` — each with `value`,
`rate_pct` (over the stage before), `previous` and `change_pct`. `by_site` rows carry `share_pct`. The route is
private and never cached; a 401/403 is an `OpenVibeError` with the problem code.

## Errors

Every failure is an `OpenVibeError` (`openvibe-sdk/core`): an HTTP error carries `status` and the service's `code`
and `detail`; a network failure is `sdk.network_error`; an aborted `signal` is `sdk.aborted`.

## `createViewsClient(client)` and `client.views`

`createViewsClient(client)` (an `openvibe-sdk/core` client) runs the views calls over the core transport (its token,
retries, deadlines and trace); every `createClient()` carries one as `client.views`.
`record(events)` posts up to 20 events (more throws), `counts(ref, { real })` reads one item's counts (`real: true`
asks for `counts.real` with the client's token, like the standalone `counts()`),
`aggregate(options)` reads the same aggregate as `aggregate()` (`signal`, `timeoutMs` and `deadlineMs` go to the
call) and `retention(ref)` reads one item's 20-bucket curve.
The calls go to the client's own Media origin (`baseUrls.media`, else discovery), so a staging, local or self-hosted
client never sends its token to production Media; `createViewsClient(client, { baseUrl })` still pins a host.
`refOf` and `eventOf` validate and normalize a ref and an event.
