'use strict';
/** Quotes: !addquote <words> (a moderator) keeps one, !quote says a random one, !quote 3 says number 3. */
module.exports = (bot) => {
    bot.on('command', 'addquote', async (cmd, msg) => {
        if (!msg.writer.mod || !cmd.rest) return;
        const quotes = await bot.state.update('quotes', (q) => [...q, cmd.rest.slice(0, 300)], []);
        msg.reply(`Quote ${quotes.length} kept.`);
    });
    bot.on('command', 'quote', async (cmd, msg) => {
        const quotes = await bot.state.get('quotes', []);
        if (!quotes.length) return msg.reply('No quotes yet.');
        const n = Number(cmd.args[0]);
        const i = Number.isInteger(n) && n >= 1 && n <= quotes.length ? n - 1 : Math.floor(Math.random() * quotes.length);
        msg.reply(`#${i + 1}: ${quotes[i]}`);
    });
};
