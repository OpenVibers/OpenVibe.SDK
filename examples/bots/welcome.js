'use strict';
/** Welcome a newcomer: the first time somebody writes in your chat, on any platform, the bot says hello there. */
module.exports = (bot) => {
    bot.on('join', async (msg) => {
        const n = await bot.state.update('welcomed', (n) => n + 1, 0);
        msg.reply(`Welcome, ${msg.writer.name}! You are newcomer number ${n} this stream. Say hi!`);
    });
    bot.on('live', (on) => { if (on) bot.state.set('welcomed', 0); });
};
