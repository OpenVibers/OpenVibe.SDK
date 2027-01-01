'use strict';
/** A quiz across platforms: a moderator types !quiz, the first right answer from any chat wins a point, !points shows yours. */
const QUESTIONS = [
    { q: 'How many legs does a spider have?', a: ['8', 'eight'] },
    { q: 'Which planet is called the red planet?', a: ['mars'] },
    { q: 'What is the largest ocean?', a: ['pacific', 'the pacific'] },
];
module.exports = (bot) => {
    let open = null;
    bot.on('command', 'quiz', (cmd, msg) => {
        if (!msg.writer.mod) return;
        open = QUESTIONS[Math.floor(Math.random() * QUESTIONS.length)];
        bot.say(`Quiz: ${open.q} First right answer wins a point.`);
    });
    bot.on('message', async (msg) => {
        const answer = msg.text.trim().toLowerCase();
        if (!open || answer.startsWith('!') || !open.a.includes(answer)) return;
        open = null;
        const who = `${msg.platform}:${msg.writer.id || msg.writer.name}`;
        const points = await bot.state.update(`points:${who}`, (p) => p + 1, 0);
        bot.say(`${msg.writer.name} got it first! ${points} point${points === 1 ? '' : 's'}.`);
    });
    bot.on('command', 'points', async (cmd, msg) => {
        const points = await bot.state.get(`points:${msg.platform}:${msg.writer.id || msg.writer.name}`, 0);
        msg.reply(`${msg.writer.name}, you have ${points} point${points === 1 ? '' : 's'}.`);
    });
};
