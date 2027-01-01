# openvibe-sdk/restream

Every outside platform (Twitch, YouTube, Kick, any RTMP, RTMPS or SRT server) through one small client over
OpenRestream (openre.stream). It works in Node and in a browser, with a person's own Network token. A service acting
for a person passes `{ subject: 'usr_…' }` as the last argument, the same as in `openvibe-sdk/openre`.

```js
const { createClient } = require('openvibe-sdk');
const { createRestreamClient } = require('openvibe-sdk/restream');

const restream = createRestreamClient(createClient({ token, baseUrls: { openre: 'https://openre.stream' } }));
await restream.platforms();                                         // the catalogue
const place = await restream.destinations.add(streamId, { platform: 'twitch', server_url: 'rtmps://live.twitch.tv/app', stream_key });
await restream.startTo(streamId, ['twitch', 'youtube', 'kick']);    // { started, failed }
const { live, places } = await restream.health(streamId);          // [{ platform, state, words, output }]
await restream.destinations.off(place.id);                          // stops sending, and stays off next time
```

| Name | What it does |
|---|---|
| `platforms()` | The platforms OpenRestream can send to: `{ id, name, usual_server, channel_format, transports, controls }`. Public. |
| `streams.list()`, `streams.get(id)` | Your streams. |
| `destinations.list(streamId)` | The places a stream goes to. A stream key is never read back: `has_stream_key`. |
| `destinations.add(streamId, place)` | `{ platform, server_url, stream_key?, name?, channel_ref?, enabled? }`. |
| `destinations.change(id, patch)` | Change any of those fields. |
| `destinations.on(id)`, `destinations.off(id)` | On: it starts with the next stream. Off: it stops now and does not start again. |
| `destinations.remove(id)`, `destinations.test(id)` | Remove a place; check its server can be reached (no video is sent). |
| `sessions.list(streamId)`, `sessions.get(id)`, `sessions.live(streamId)` | Times the stream was live; the live one or `null`. |
| `sessions.outputs(sessionId)` | What each place is sending in that session, with its health. |
| `health(streamId)` | One state per place: `off`, `held`, `no_key`, `waiting`, `not_sending`, `cooling`, `starting`, `live`, `retrying`, `stopped`, `failed`, and `words` to show as they are. |
| `startTo(streamId, places?)` | Send the live stream to these places: destination ids or platform ids. Left out: every place that is on. A place that is off is turned on. One place failing never stops the others. |

**Errors** are `OpenVibeError` with OpenRestream's `code` and `status`; `message` is in plain words, for example
`openre.not_live` → "The stream is not live yet. Start it in OBS or the studio, then try again." A place that is not
on the stream is `restream.unknown_place`, refused before anything is sent.

**Writes are never retried**, because OpenRestream does not take `Idempotency-Key`. Reads are retried.

**In a browser** the page must be allowed to call openre.stream (the same site, or CORS opened for it).

Example: `examples/restream-three-places.js` streams to three places and prints how each one is doing.
Still to come, once OpenRestream serves them: outside accounts (`accounts`) and the chat of every platform (`chat`).

**One bot for every platform:** `createChatBot` writes a bot once for Twitch, Kick, YouTube and OpenVibe together, with
five bots to copy. See [restream-bots.md](restream-bots.md).
