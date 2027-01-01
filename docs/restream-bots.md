# One bot for every platform

A bot written once answers on Twitch, Kick, YouTube and OpenVibe at the same time. It comes with
`openvibe-sdk/restream`, has no dependencies, and runs wherever Node or a browser runs: your own machine, a code on
OpenVibe.Codes, or a job on OpenVibe.Run.

```js
const { createChatBot, createFakeChat } = require('openvibe-sdk/restream');

const bot = createChatBot({ chat: createFakeChat() });
bot.on('command', 'hi', (cmd, msg) => msg.reply(`Hi ${msg.writer.name}!`));  // answered where it was asked
bot.on('live', (on) => on && bot.say('We are live!'));                       // on every platform
bot.timer(10 * 60_000, () => bot.say('Like the stream? Follow!'));          // only while live
await bot.start();
```

| Name | What it does |
|---|---|
| `bot.on('message', fn(msg))` | Every line from every platform. `msg`: `{ id, platform, room, text, writer: { id, name, mod, … }, reply(text) }`. `writer.mod` is true for the streamer and moderators. |
| `bot.on('command', [name], fn(cmd, msg))` | A line that starts with `!`. `cmd`: `{ name, args, rest }`. With a name, only that command (`'quote'` or `'!quote'`, any case). |
| `bot.on('join', fn(msg))` | The first line a person ever writes in this channel, on that platform. Remembered in `bot.state`, so once. |
| `bot.on('live', fn(on))` | `true` when the stream goes live, `false` when it ends. |
| `bot.on('error', fn(err))` | A handler that threw. The other handlers still run. |
| `bot.reply(msg, text)`, `msg.reply(text)` | Answer on the platform the line came from, as an answer to it. |
| `bot.say(text)` | The same words on every platform of the stream. |
| `bot.timer(ms, fn)` | `fn` every `ms` while the stream is live. Returns `stop()`. |
| `bot.poll(question, options, { seconds })` | One poll across every chat: people type `!1`, `!2` or the option's word. One vote a person, the last one counts. Says the result everywhere and resolves to `{ options: [{ text, votes }], winner, total }`. |
| `bot.state.get(key, fallback)`, `.set(key, value)`, `.update(key, fn, fallback)` | What the bot keeps. `update` runs one at a time for a key, so two platforms counting at once lose nothing. |
| `bot.use(fn)` | Load a bot from a file: a bot is `module.exports = (bot) => { … }`. |
| `bot.start()`, `bot.stop()` | Start reading; stop every timer, poll and read. |

**The platforms' rules are built in**, so a bot cannot get the streamer's account silenced:

| Platform | Longest line | At most |
|---|---|---|
| Twitch | 500 | 15 lines in 30 s (Twitch allows 20 for a normal account) |
| Kick | 500 | 15 lines in 30 s (Kick publishes no number) |
| YouTube | 200 | 5 lines a minute (each line costs 20 of 10,000 daily units) |
| OpenVibe | 500 | 30 lines in 30 s |

A longer line is cut with "…". Lines over the pace wait; past 20 waiting on one platform, new ones are dropped and
counted (`bot.dropped()`). A line is never sent twice. A bot never reads its own lines or another bot's, so two bots
cannot answer each other forever.

## Five bots to copy

Each is one file under 40 lines in [`examples/bots/`](../examples/bots):

- `welcome.js`: says hello to a newcomer, on the platform they came from.
- `songs.js`: song requests, one waiting a person; a moderator plays the next.
- `quotes.js`: a moderator keeps quotes, anybody asks for one.
- `counter.js`: one count for every platform (`!count +`).
- `quiz.js`: a question on every platform; the first right answer from any chat wins a point.

Try one on your own machine, against pretend platforms (nothing is sent anywhere):

```sh
node examples/bots/try.js examples/bots/quiz.js
> twitch max* !quiz
> kick sam mars
```

## Share one

A bot is one file that exports `(bot) => { … }` and requires nothing. To share it, share the file: post it as a code
on OpenVibe.Codes; whoever copies it runs `bot.use(require('./their-copy.js'))`. It never holds a key or a token:
the sign-in belongs to whoever runs it.

## Where it reads and writes

`createChatBot({ chat })` takes any `chat` with `places()`, `listen({ line, live })` and `write({ platform, text,
reply_to })`. Today that is `createFakeChat()`, for trying and testing. Lines have the shape of OpenRestream's
`openre.chat.message` event. OpenRestream's own chat for bots, and state kept by OpenVibe instead of in memory, come
once OpenRestream serves them. Until then, pass your own `store` with `get(key)` and `set(key, value)`.
