'use strict';
/**
 * One bot for every platform (openvibe-sdk/restream): write it once, it answers on Twitch, Kick, YouTube and OpenVibe
 * at the same time. A bot is a function of `bot`, so one file is the whole bot and sharing it is sharing that file:
 *
 *   module.exports = (bot) => {
 *       bot.on('command', 'hi', (cmd, msg) => msg.reply(`hi ${msg.writer.name}`));
 *   };
 *   const bot = createChatBot({ chat: createFakeChat() });   // the fake today; OpenRestream's chat once it serves one
 *   bot.use(hiBot);                                          // a bot from a file: module.exports = (bot) => { … }
 *   await bot.start();
 *
 * Events: 'message' (every line), 'command' (a line starting with "!", optionally one name), 'join' (the first line a
 * person ever writes in this channel, kept in state) and 'live' (true when the stream goes live, false when it ends).
 * `bot.say` writes on every platform, `msg.reply` where the line was born; `bot.timer` runs only while live;
 * `bot.poll` counts "!1"/"!2" (or the option's word) from every chat, one vote a person; `bot.state` is kept by the
 * store it is given (in memory when none is), its updates one at a time per key.
 *
 * The platforms' own rules are kept here, so a bot cannot get the streamer's account silenced: each platform's
 * longest line and a pace with room to spare (Twitch 20 lines in 30 s for a normal account, Kick publishes none,
 * a YouTube line costs 20 of 10,000 daily units). Lines over the pace wait; more than 20 waiting are dropped and
 * counted. A bot never reads its own lines or another bot's (echo, writer.bot), so two bots cannot loop.
 */

const PLACES = Object.freeze({
    twitch: { max: 500, lines: 15, perMs: 30000 },
    kick: { max: 500, lines: 15, perMs: 30000 },
    youtube: { max: 200, lines: 5, perMs: 60000 },
    openvibe: { max: 500, lines: 30, perMs: 30000 },
});
const OTHER = { max: 500, lines: 10, perMs: 30000 };
const WAITING_MAX = 20;
const MOD_BADGES = new Set(['broadcaster', 'moderator', 'owner']);

const realTimers = {
    now: () => Date.now(),
    after(ms, fn) { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    every(ms, fn) { const t = setInterval(fn, ms); return () => clearInterval(t); },
};

function createMemoryStore() {
    const map = new Map();
    return {
        get: async (key) => (map.has(key) ? JSON.parse(map.get(key)) : undefined),
        set: async (key, value) => { map.set(key, JSON.stringify(value)); },
    };
}

const cut = (text, max) => { const c = [...String(text).replace(/\s+/g, ' ').trim()]; return c.length > max ? `${c.slice(0, max - 1).join('')}…` : c.join(''); };

function createChatBot({ chat, store = createMemoryStore(), timers = realTimers, name = 'bot', log = console } = {}) {
    if (!chat || typeof chat.listen !== 'function' || typeof chat.write !== 'function') throw new TypeError('createChatBot: pass { chat } with listen() and write()');
    const handlers = { message: [], command: [], join: [], live: [], error: [] };
    const pace = new Map();
    const stops = new Set();
    const chains = new Map();
    let live = false;
    let listening = null;

    function fail(err) {
        if (handlers.error.length) for (const h of handlers.error) h(err);
        else log.warn(`[${name}] ${err && err.message}`);
    }
    async function fire(type, args) {
        for (const h of handlers[type]) {
            if (type === 'command' && h.name && h.name !== args[0].name) continue;
            try { await h.fn(...args); } catch (err) { fail(err); }
        }
    }

    const read = async (key, fallback) => { const v = await store.get(`${name}:${key}`); return v === undefined ? fallback : v; };
    const state = {
        /** What an update asked for before this read is already in it. */
        get: async (key, fallback) => { await chains.get(key); return read(key, fallback); },
        set: (key, value) => state.update(key, () => value),
        /** fn(old) → new, one at a time for a key, so two platforms counting at once lose nothing. */
        update(key, fn, fallback) {
            const next = (chains.get(key) || Promise.resolve()).then(async () => { const v = await fn(await read(key, fallback)); await store.set(`${name}:${key}`, v); return v; });
            chains.set(key, next.catch(() => {}));
            return next;
        },
    };

    function write(platform, text, replyTo) {
        const rule = PLACES[platform] || OTHER;
        const line = { platform, text: cut(text, rule.max), reply_to: replyTo || null };
        if (!line.text) return;
        let p = pace.get(platform);
        if (!p) pace.set(platform, (p = { sent: [], waiting: [], dropped: 0, stop: null }));
        if (p.waiting.length >= WAITING_MAX) { p.dropped++; return; }
        p.waiting.push(line);
        pump(platform, p, rule);
    }
    function pump(platform, p, rule) {
        if (p.stop) return;
        while (p.waiting.length) {
            const t = timers.now();
            p.sent = p.sent.filter((x) => t - x < rule.perMs);
            if (p.sent.length >= rule.lines) {
                p.stop = timers.after(rule.perMs - (t - p.sent[0]), () => { p.stop = null; pump(platform, p, rule); });
                return;
            }
            p.sent.push(t);
            const line = p.waiting.shift();
            // Never tried again: a slow answer may have posted it, and two copies are worse than one missing.
            Promise.resolve().then(() => chat.write(line)).catch(fail);
        }
    }

    const bot = {
        name,
        state,
        get live() { return live; },
        /** on('message' | 'join' | 'live' | 'error', fn), on('command', fn) or on('command', 'quote', fn). */
        on(type, a, b) {
            if (!handlers[type]) throw new TypeError(`bot.on: no event "${type}" (message, command, join, live, error)`);
            const fn = typeof a === 'function' ? a : b;
            if (typeof fn !== 'function') throw new TypeError('bot.on: pass a function');
            if (type === 'error') handlers.error.push(fn);
            else handlers[type].push({ name: typeof a === 'string' ? a.replace(/^!/, '').toLowerCase() : null, fn });
            return bot;
        },
        use(fn) { fn(bot); return bot; },
        /** The same words on every platform the stream's chat is on. */
        say(text) { for (const platform of chat.places()) write(platform, text); },
        reply(msg, text) { write(msg.platform, text, msg.id); },
        /** fn() every ms, only while the stream is live. Returns stop(). */
        timer(ms, fn) {
            const stop = timers.every(ms, () => { if (live) Promise.resolve().then(fn).catch(fail); });
            stops.add(stop);
            return () => { stop(); stops.delete(stop); };
        },
        /** One poll across every chat: → { question, options: [{ text, votes }], winner, total }. */
        poll(question, options, { seconds = 60 } = {}) {
            const votes = new Map();
            const words = options.map((o) => String(o).toLowerCase());
            bot.say(`Poll: ${question} ${options.map((o, i) => `!${i + 1} ${o}`).join(' · ')} (${seconds} s)`);
            const count = (cmd, msg) => {
                const i = /^\d+$/.test(cmd.name) ? Number(cmd.name) - 1 : words.indexOf(cmd.name);
                if (i >= 0 && i < options.length) votes.set(`${msg.platform}:${msg.writer.id || msg.writer.login || msg.writer.name}`, i);
            };
            const h = { name: null, fn: count };
            handlers.command.push(h);
            return new Promise((resolve) => {
                const stop = timers.after(seconds * 1000, () => {
                    stops.delete(stop);
                    handlers.command.splice(handlers.command.indexOf(h), 1);
                    const tally = options.map((text, i) => ({ text: String(text), votes: [...votes.values()].filter((v) => v === i).length }));
                    const top = Math.max(...tally.map((o) => o.votes));
                    const winner = top > 0 && tally.filter((o) => o.votes === top).length === 1 ? tally.find((o) => o.votes === top).text : null;
                    bot.say(`${question} ${tally.map((o) => `${o.text} ${o.votes}`).join(' · ')}${winner ? ` → ${winner}` : ''}`);
                    resolve({ question, options: tally, winner, total: votes.size });
                });
                stops.add(stop);
            });
        },
        async start() {
            if (listening) return bot;
            listening = await chat.listen({
                line: (raw) => onLine(raw).catch(fail),
                live: (on) => { if (Boolean(on) !== live) { live = Boolean(on); fire('live', [live]); } },
            });
            return bot;
        },
        async stop() {
            for (const s of stops) s();
            stops.clear();
            for (const p of pace.values()) if (p.stop) { p.stop(); p.stop = null; }
            if (listening && listening.stop) await listening.stop();
            listening = null;
        },
        /** Lines dropped because more than 20 waited, per platform. */
        dropped: () => Object.fromEntries([...pace].map(([k, p]) => [k, p.dropped])),
    };

    async function onLine(raw) {
        if (!raw || raw.echo === true || !raw.writer || raw.writer.bot === true || !raw.text) return;
        const writer = { ...raw.writer, mod: raw.writer.owner === true || (raw.writer.badges || []).some((b) => MOD_BADGES.has(b.id)) };
        const msg = { id: raw.id, platform: raw.platform, room: raw.room, text: String(raw.text), writer, reply: (text) => bot.reply(msg, text) };
        const who = `seen:${msg.platform}:${writer.id || writer.login || writer.name}`;
        let first = false;
        if (handlers.join.length) await state.update(who, (seen) => { first = !seen; return true; }, false);
        if (first) await fire('join', [msg]);
        await fire('message', [msg]);
        const m = /^!(\S+)\s*(.*)$/s.exec(msg.text.trim());
        if (m) await fire('command', [{ name: m[1].toLowerCase(), args: m[2] ? m[2].split(/\s+/) : [], rest: m[2] }, msg]);
    }

    return bot;
}

/**
 * Pretend platforms, to run and test a bot before going live: nothing leaves the machine.
 *   const chat = createFakeChat({ places: ['twitch', 'kick', 'youtube'] });
 *   chat.goLive(); chat.type('kick', 'sam', '!quote'); chat.said → [{ platform, text, reply_to }]
 */
function createFakeChat({ places = ['twitch', 'kick', 'youtube', 'openvibe'] } = {}) {
    let on = null;
    let n = 0;
    const fake = {
        said: [],
        places: () => [...places],
        listen: (handlers) => { on = handlers; return { stop: () => { on = null; } }; },
        write: async (line) => { fake.said.push(line); return { id: `bot-${++n}` }; },
        goLive: () => on && on.live(true),
        end: () => on && on.live(false),
        /** A person writes. who is a name or { id, name, owner, badges, bot }. */
        type(platform, who, text) {
            const w = typeof who === 'string' ? { id: who.toLowerCase(), login: who.toLowerCase(), name: who } : who;
            const line = { id: `${platform}-${++n}`, platform, room: 'fake', text, writer: { badges: [], owner: false, ...w }, echo: false };
            return on ? on.line(line) : Promise.resolve();
        },
    };
    return fake;
}

module.exports = { createChatBot, createFakeChat, createMemoryStore, PLACES };
