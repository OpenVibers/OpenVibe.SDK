#!/usr/bin/env node
'use strict';
/**
 * Try a bot on your own machine against pretend platforms: nothing is sent anywhere.
 *
 *   node examples/bots/try.js examples/bots/quotes.js
 *   > kick sam !quote            a person on a platform writes a line
 *   > twitch alex* !addquote Hi  a * after the name makes them a moderator
 *   > live / end                 the stream goes live or ends
 */
const path = require('node:path');
const readline = require('node:readline');
const { createChatBot, createFakeChat } = require('../../src/restream');

const chat = createFakeChat();
chat.write = async (line) => { console.log(`  [${line.platform}] bot: ${line.text}`); return { id: 'x' }; };
const bot = createChatBot({ chat }).use(require(path.resolve(process.argv[2] || path.join(__dirname, 'welcome.js'))));

bot.start().then(() => {
    console.log('Type: <platform> <name> <line>, or live, or end.');
    readline.createInterface({ input: process.stdin }).on('line', (input) => {
        const [platform, name = '', ...words] = input.trim().split(/\s+/);
        if (platform === 'live') return chat.goLive();
        if (platform === 'end') return chat.end();
        const mod = name.endsWith('*');
        chat.type(platform, { id: name.replace('*', ''), name: name.replace('*', ''), owner: mod }, words.join(' '));
    }).on('close', () => bot.stop());
});
