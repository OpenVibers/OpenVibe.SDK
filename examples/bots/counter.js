'use strict';
/** A counter for everybody on every platform: !count shows it, a moderator types !count +, !count - or !count 0. */
module.exports = (bot) => {
    bot.on('command', 'count', async (cmd, msg) => {
        const step = { '+': 1, '-': -1 }[cmd.args[0]];
        let n;
        if (msg.writer.mod && step) n = await bot.state.update('count', (n) => n + step, 0);
        else if (msg.writer.mod && cmd.args[0] === '0') n = await bot.state.update('count', () => 0, 0);
        else n = await bot.state.get('count', 0);
        bot.say(`Count: ${n}`);
    });
};
