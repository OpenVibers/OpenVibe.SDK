'use strict';
/** Song requests: !song <name> adds one (one waiting a person), !songs shows what is next, !next (a moderator) plays it. */
module.exports = (bot) => {
    const list = () => bot.state.get('songs', []);
    bot.on('command', 'song', async (cmd, msg) => {
        if (!cmd.rest) return msg.reply('Type !song and the name of the song.');
        const who = `${msg.platform}:${msg.writer.name}`;
        const songs = await bot.state.update('songs', (songs) => {
            if (songs.some((s) => s.who === who) || songs.length >= 50) return songs;
            return [...songs, { who, by: msg.writer.name, title: cmd.rest.slice(0, 100) }];
        }, []);
        const at = songs.findIndex((s) => s.who === who);
        msg.reply(at >= 0 ? `"${songs[at].title}" is number ${at + 1} on the list.` : 'The list is full. Try again later.');
    });
    bot.on('command', 'songs', async (cmd, msg) => {
        const songs = await list();
        msg.reply(songs.length ? `Next: ${songs.slice(0, 3).map((s, i) => `${i + 1}. ${s.title}`).join(' · ')}` : 'No songs yet. Type !song <name>.');
    });
    bot.on('command', 'next', async (cmd, msg) => {
        if (!msg.writer.mod) return;
        let song = null;
        await bot.state.update('songs', ([first, ...rest]) => { song = first || null; return rest; }, []);
        bot.say(song ? `Now playing "${song.title}", asked by ${song.by}.` : 'The list is empty.');
    });
};
