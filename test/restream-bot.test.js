'use strict';
/** One bot for every platform (openvibe-sdk/restream createChatBot) against pretend platforms and a fake clock: replies
 *  go where the line was born, say goes everywhere, each platform's pace and longest line hold, own and bots' lines are
 *  never read, polls and the quiz count every chat, state updates lose nothing, and the five example bots work. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('./helpers');
const { createChatBot, createFakeChat, createMemoryStore } = require('../src/restream');

function fakeTimers() {
    let t = 1000;
    const jobs = [];
    const add = (at, fn, every) => { const j = { at, fn, every }; jobs.push(j); return () => { j.gone = true; }; };
    return {
        now: () => t,
        after: (ms, fn) => add(t + ms, fn, 0),
        every: (ms, fn) => add(t + ms, fn, ms),
        async advance(ms) {
            const end = t + ms;
            for (;;) {
                const next = jobs.filter((j) => !j.gone && j.at <= end).sort((a, b) => a.at - b.at)[0];
                if (!next) break;
                t = next.at;
                if (next.every) next.at += next.every; else next.gone = true;
                next.fn();
                await settle();
            }
            t = end;
        },
    };
}
const settle = () => new Promise((r) => setImmediate(r));
const mod = { id: 'max', name: 'Max', owner: false, badges: [{ id: 'moderator', version: '1' }] };

async function setup(bots, opts = {}) {
    const chat = createFakeChat();
    const timers = fakeTimers();
    const bot = createChatBot({ chat, timers, ...opts });
    for (const b of [].concat(bots)) bot.use(typeof b === 'string' ? require(`../examples/bots/${b}`) : b);
    await bot.start();
    const type = async (...a) => { await chat.type(...a); await settle(); };
    return { chat, timers, bot, type, said: () => chat.said.map((l) => `${l.platform}: ${l.text}`) };
}

run([
    ['every example bot is one file under 40 lines', async () => {
        for (const name of ['welcome', 'songs', 'quotes', 'counter', 'quiz']) {
            const lines = fs.readFileSync(path.join(__dirname, '..', 'examples', 'bots', `${name}.js`), 'utf8').trimEnd().split('\n').length;
            assert.ok(lines < 40, `${name}.js has ${lines} lines`);
            assert.equal(typeof require(`../examples/bots/${name}`), 'function');
        }
    }],
    ['a reply goes where the line was born, say goes to every platform, a command by name', async () => {
        const { type, said, chat } = await setup((bot) => {
            bot.on('command', 'hi', (cmd, msg) => msg.reply(`hi ${msg.writer.name} ${cmd.args.join('+')}`));
            bot.on('command', 'all', () => bot.say('to everybody'));
        });
        await type('kick', 'Sam', '!HI there you');
        assert.deepEqual(chat.said, [{ platform: 'kick', text: 'hi Sam there+you', reply_to: chat.said[0].reply_to }]);
        assert.match(chat.said[0].reply_to, /^kick-/);
        await type('youtube', 'Ann', '!all');
        assert.deepEqual(said().slice(1), ['twitch: to everybody', 'kick: to everybody', 'youtube: to everybody', 'openvibe: to everybody']);
        await type('twitch', 'Ann', 'hi without a bang');
        assert.equal(chat.said.length, 5);
    }],
    ['its own lines and other bots\' lines are never read, so two bots cannot loop', async () => {
        const chat = createFakeChat();
        let feed;
        const listen = chat.listen;
        chat.listen = (on) => { feed = on; return listen(on); };
        const bot = createChatBot({ chat, timers: fakeTimers() }).on('message', (msg) => msg.reply(`echo ${msg.text}`));
        await bot.start();
        await chat.type('twitch', { id: 'nb', name: 'Nightbot', bot: true }, 'hello');
        await feed.line({ id: 't1', platform: 'twitch', room: 'r', text: 'echo hello', writer: { id: 'me', name: 'Me' }, echo: true });
        await chat.type('kick', 'Sam', '');
        await settle();
        assert.deepEqual(chat.said, []);
        await chat.type('kick', 'Sam', 'hello');
        await settle();
        assert.deepEqual(chat.said.map((l) => l.text), ['echo hello']);
        await bot.stop();
    }],
    ['each platform keeps its pace and its longest line; lines over the pace wait, past 20 waiting they are dropped', async () => {
        const { bot, timers, chat } = await setup([]);
        for (let i = 0; i < 40; i++) bot.reply({ platform: 'twitch', id: `l${i}` }, `line ${i}`);
        await settle();
        assert.equal(chat.said.length, 15, 'Twitch: 15 lines in 30 s');
        assert.deepEqual(bot.dropped(), { twitch: 5 });
        await timers.advance(29000);
        assert.equal(chat.said.length, 15);
        await timers.advance(1000);
        assert.equal(chat.said.length, 30);
        await timers.advance(30000);
        assert.equal(chat.said.length, 35);
        assert.equal(chat.said.at(-1).text, 'line 34');
        bot.reply({ platform: 'youtube', id: 'y' }, 'x'.repeat(300));
        await settle();
        assert.equal([...chat.said.at(-1).text].length, 200);
        assert.ok(chat.said.at(-1).text.endsWith('…'));
    }],
    ['a poll counts every chat, one vote a person (the last one), and says the result everywhere', async () => {
        const { bot, timers, type, said } = await setup([]);
        const result = bot.poll('Next game?', ['Chess', 'Go'], { seconds: 30 });
        await settle();
        assert.equal(said()[0], 'twitch: Poll: Next game? !1 Chess · !2 Go (30 s)');
        await type('twitch', 'Ann', '!1');
        await type('kick', 'Ann', '!2');
        await type('youtube', 'Bo', '!go');
        await type('twitch', 'Cy', '!2');
        await type('twitch', 'Cy', '!1');
        await type('twitch', 'Dee', '!3');
        await timers.advance(30000);
        assert.deepEqual(await result, { question: 'Next game?', options: [{ text: 'Chess', votes: 2 }, { text: 'Go', votes: 2 }], winner: null, total: 4 });
        assert.equal(said().at(-1), 'openvibe: Next game? Chess 2 · Go 2');
        await type('twitch', 'Eve', '!1');
        await timers.advance(60000);
        assert.equal(said().length, 8, 'a vote after the end is not counted and says nothing');
    }],
    ['a timer runs only while the stream is live', async () => {
        const { bot, timers, chat } = await setup([]);
        const seen = [];
        bot.on('live', (on) => seen.push(on));
        bot.timer(60000, () => bot.say('Follow me!'));
        await timers.advance(120000);
        assert.equal(chat.said.length, 0);
        chat.goLive();
        await timers.advance(120000);
        assert.equal(chat.said.length, 8);
        chat.end();
        await timers.advance(120000);
        assert.equal(chat.said.length, 8);
        assert.deepEqual(seen, [true, false]);
        assert.equal(bot.live, false);
    }],
    ['state.update is one at a time: a slow store and two platforms counting at once lose nothing', async () => {
        const mem = createMemoryStore();
        const slow = { get: async (k) => { const v = await mem.get(k); await settle(); return v; }, set: mem.set }; // read now, answer late
        const { type, chat } = await setup('counter', { store: slow });
        await Promise.all([type('twitch', mod, '!count +'), type('kick', { ...mod, owner: true, badges: [] }, '!count +'), type('youtube', mod, '!count +')]);
        for (let i = 0; i < 5; i++) await settle();
        await type('openvibe', 'Ann', '!count -');
        assert.equal(chat.said.at(-1).text, 'Count: 3', 'somebody who is not a moderator only reads it');
        await Promise.all([type('twitch', mod, '!count +'), type('kick', 'Sam', '!count')]);
        const after = chat.said.slice(16).map((l) => l.text);   // YouTube's sixth line in a minute waits: 7, not 8
        assert.deepEqual(after, Array(7).fill('Count: 4'), 'a read waits for the update asked before it');
        await type('twitch', mod, '!count 0');
        assert.equal(chat.said.at(-1).text, 'Count: 0');
    }],
    ['a failing handler does not stop the others, and says so on error', async () => {
        const errors = [];
        const { type, said } = await setup((bot) => {
            bot.on('error', (e) => errors.push(e.message));
            bot.on('message', () => { throw new Error('boom'); });
            bot.on('message', (msg) => msg.reply('still here'));
        });
        await type('kick', 'Sam', 'hello');
        assert.deepEqual(errors, ['boom']);
        assert.deepEqual(said(), ['kick: still here']);
    }],
    ['welcome: the first line of a person on a platform, once', async () => {
        const { type, said, chat } = await setup('welcome');
        chat.goLive();
        await Promise.all([type('kick', 'Sam', 'hello'), type('kick', 'Sam', 'hello again')]);
        await type('kick', 'Sam', 'and again');
        await type('twitch', 'Ann', 'yo');
        assert.deepEqual(said(), ['kick: Welcome, Sam! You are newcomer number 1 this stream. Say hi!', 'twitch: Welcome, Ann! You are newcomer number 2 this stream. Say hi!']);
    }],
    ['songs: one waiting a person, a moderator plays the next', async () => {
        const { type, said } = await setup('songs');
        await type('twitch', 'Ann', '!song Never Gonna Give You Up');
        await type('twitch', 'Ann', '!song Another one');
        await type('kick', 'Bo', '!song Take On Me');
        await type('youtube', 'Cy', '!songs');
        await type('youtube', 'Cy', '!next');
        await type('twitch', mod, '!next');
        assert.deepEqual(said(), [
            'twitch: "Never Gonna Give You Up" is number 1 on the list.',
            'twitch: "Never Gonna Give You Up" is number 1 on the list.',
            'kick: "Take On Me" is number 2 on the list.',
            'youtube: Next: 1. Never Gonna Give You Up · 2. Take On Me',
            'twitch: Now playing "Never Gonna Give You Up", asked by Ann.',
            'kick: Now playing "Never Gonna Give You Up", asked by Ann.',
            'youtube: Now playing "Never Gonna Give You Up", asked by Ann.',
            'openvibe: Now playing "Never Gonna Give You Up", asked by Ann.',
        ]);
    }],
    ['quotes: a moderator keeps one, anybody reads it by number', async () => {
        const { type, said } = await setup('quotes');
        await type('kick', 'Sam', '!addquote not a mod');
        await type('twitch', mod, '!addquote I never lag');
        await type('youtube', 'Ann', '!quote 1');
        assert.deepEqual(said(), ['twitch: Quote 1 kept.', 'youtube: #1: I never lag']);
    }],
    ['quiz: the first right answer from any platform wins the point', async () => {
        const { type, said, chat } = await setup('quiz');
        await type('twitch', mod, '!quiz');
        const q = chat.said[0].text;
        const answer = /spider/.test(q) ? 'eight' : /red planet/.test(q) ? 'Mars' : 'Pacific';
        await type('youtube', 'Ann', 'no idea');
        await type('kick', 'Sam', answer);
        await type('twitch', 'Bo', answer);
        await type('kick', 'Sam', '!points');
        assert.deepEqual(said().slice(4), ['twitch: Sam got it first! 1 point.', 'kick: Sam got it first! 1 point.', 'youtube: Sam got it first! 1 point.', 'openvibe: Sam got it first! 1 point.', 'kick: Sam, you have 1 point.']);
    }],
]);
