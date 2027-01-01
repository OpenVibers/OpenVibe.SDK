# openvibe-sdk/platforms

The one list of outside platforms for every OpenVibe site. It comes from OpenRestream's catalogue
(openre.stream, `GET /api/v1/platforms`) and says what OpenVibe may do on each place. A site keeps no list of
its own: every list, sentence, icon, route and check reads this one.

It answers at once from the copy in the package, in Node and in a browser. Nothing waits for a request, and
nothing breaks when OpenRestream is away.

```js
const { platforms } = require('openvibe-sdk');        // or: require('openvibe-sdk/platforms')

platforms.get('YT');                        // { id: 'youtube', name: 'YouTube', aka, kind, group, colour, can, channel }
platforms.can('twitch', 'chat_read');       // true
platforms.can('Robot Streamer', 'log');     // false: any spelling finds the place
platforms.names('chat_read');               // 'Twitch, YouTube and Kick'
platforms.names('video', { limit: 3 });     // 'Twitch, YouTube, Facebook and 104 more'
platforms.names(['kick', 'yt']);            // 'Kick and YouTube'
platforms.channelUrl('twitch', 'SomeOne');  // 'https://www.twitch.tv/someone'
platforms.fromUrl('twitch.tv/someone');     // { id: 'twitch', platform, channel: 'someone', url }
```

## Abilities

Each place has every ability, each one `true` or `false`:

| Ability | OpenVibe may |
|---|---|
| `video` | send a stream there |
| `chat_read` | read its chat |
| `chat_write` | write to its chat |
| `log` | keep its chat and show it (the relay logs) |
| `controls` | drive robots there (OpenVibe.Bot) |
| `link` | let a person connect their account there |

`can(place, ability)` is the one question to ask. A misspelt ability throws a `TypeError`. A place the list does
not know is a no. To turn an ability on or off, change that one line in OpenRestream's `server/catalogue`. Every
site follows.

The SDK asks the list itself:

- `openvibe-sdk/chat`: the relay archive and its MCP tool refuse a known place without `log`, by any spelling.
  The tool's text names the places from the list.
- `openvibe-sdk/routes`: a `relay.<place>` route is not opened for a known place without `chat_read`.
- `openvibe-sdk/connections`: `create` and `grants.create` refuse a known place without `link`
  (`connections.not_linkable`). A server of your own (kind `own`, like `custom`) is still allowed.

In all three, a place the list does not know yet goes to the service as before.

## A newer list in a server

```js
const { createClient } = require('openvibe-sdk');
const client = createClient({ baseUrls: { openre: 'https://openre.stream' } });
await platforms.refresh(client);            // { source: 'openre', count, checked_at, error: null }
```

`refresh(client)` asks OpenRestream at most once a day (`{ force: true }` asks now). No sign-in goes with the
request. When OpenRestream fails, or answers something that is not a list, it keeps the list it has and puts the
code in `error`. It never throws for that. `state()` says which list is in use. `createPlatforms({ now })` makes a
list with its own state, for tests.

## The copy in the package

`src/platforms-list.js` is generated. Do not edit it. To copy a newer list from OpenRestream's answer, or from the
file its `scripts/platforms-json.js` writes, run:

```bash
node scripts/platforms-copy.js https://openre.stream/api/v1/platforms
node scripts/platforms-copy.js platforms.json
```
