'use strict';
/**
 * openvibe-sdk/platforms: the one list of outside platforms answers at once from the copy in the package (every place
 * states every ability), finds a place by any spelling, says what OpenVibe may do there, names places in a sentence,
 * builds and reads channel addresses, and refresh() takes OpenRestream's newer list without a sign-in, at most once a
 * day, keeping the list it has when OpenRestream fails or answers something that is not a list.
 */
const assert = require('node:assert/strict');
const { stubServer, send, problem, run } = require('./helpers');
const { createClient } = require('../src/core');
const platforms = require('../src/platforms');
const { createPlatforms, readDocument } = platforms;
const COPY = require('../src/platforms-list');

const DAY = 24 * 60 * 60 * 1000;
const NEWER = {
    abilities: ['video', 'chat_read', 'chat_write', 'log', 'controls', 'link'],
    platforms: [
        { id: 'twitch', name: 'Twitch', aka: [], kind: 'key', group: 'global', colour: '#9146ff', can: { video: true, chat_read: true, chat_write: false, log: true, controls: false, link: true }, channel: null, offered: true },
        { id: 'newplace', name: 'New Place', aka: ['NP'], kind: 'key', group: 'global', colour: null, can: { video: true, chat_read: true }, channel: null },
        { id: 'Bad Id', name: 'Broken', can: {} },
    ],
};

run([
    ['the copy answers at once: every place, in order, with every ability as true or false', async () => {
        const list = platforms.all();
        assert.equal(list.length, COPY.platforms.length);
        assert.ok(list.length > 100, 'the whole catalogue, not a handful');
        assert.deepEqual(list.slice(0, 2).map((p) => p.id), ['twitch', 'youtube']);
        assert.deepEqual([...platforms.ABILITIES], ['video', 'chat_read', 'chat_write', 'log', 'controls', 'link']);
        for (const p of list) {
            assert.deepEqual(Object.keys(p.can), [...platforms.ABILITIES], p.id);
            assert.ok(Object.values(p.can).every((v) => typeof v === 'boolean'), p.id);
            if (p.can.chat_write || p.can.log) assert.ok(p.can.chat_read, `${p.id}: chat is read before it is sent or kept`);
        }
        assert.ok(Object.isFrozen(list) && Object.isFrozen(list[0]) && Object.isFrozen(list[0].can), 'nobody changes the shared list by hand');
        assert.deepEqual(platforms.state(), { source: 'copy', count: list.length, checked_at: null, error: null });
    }],

    ['get finds a place by its id or any spelling, and nothing else', async () => {
        assert.equal(platforms.get('youtube').name, 'YouTube');
        for (const s of ['YT', 'yt', 'YouTube Live', 'you tube']) assert.equal(platforms.get(s).id, 'youtube', s);
        assert.equal(platforms.get('Twitter').id, 'x');
        assert.equal(platforms.get('Meta').id, 'facebook', 'a spelling two places share belongs to the first');
        for (const s of ['nowhere', '', null, undefined, 42, { id: 'twitch', can: { log: true } }]) assert.equal(platforms.get(s), null, String(s));
    }],

    ['can answers from the one entry; a misspelt ability throws, an unknown place is no', async () => {
        assert.equal(platforms.can('twitch', 'chat_read'), true);
        for (const a of ['chat_read', 'chat_write', 'log']) assert.equal(platforms.can('rumble', a), false, a);
        assert.equal(platforms.can('rumble', 'video'), true);
        assert.equal(platforms.can('facebook', 'chat_read'), false);
        assert.equal(platforms.can('nowhere', 'video'), false);
        assert.throws(() => platforms.can('twitch', 'chat'), TypeError);
    }],

    ['names makes a sentence, with a limit and "and N more"', async () => {
        assert.equal(platforms.names(['twitch', 'youtube', 'kick']), 'Twitch, YouTube and Kick');
        // the list grows (a place gains its chat): the sentence names exactly the places that can, whoever they are
        const chats = platforms.all().filter((p) => p.can.chat_read).map((p) => p.name);
        assert.ok(chats.length >= 3 && platforms.names('chat_read') === `${chats.slice(0, -1).join(', ')} and ${chats[chats.length - 1]}`, platforms.names('chat_read'));
        assert.equal(platforms.names('controls'), '', 'no outside place has robots to drive');
        assert.equal(platforms.names(['kick', 'yt']), 'Kick and YouTube');
        assert.equal(platforms.names(['nowhere']), '');
        const more = platforms.all().filter((p) => p.can.video).length - 3;
        assert.equal(platforms.names('video', { limit: 3 }), `Twitch, YouTube, Facebook and ${more} more`);
        assert.equal(platforms.names('chat_read', { limit: chats.length }), platforms.names('chat_read'), 'no "and 0 more"');
        assert.ok(platforms.names(null, { limit: 2 }).endsWith(`and ${platforms.all().length - 2} more`));
        assert.throws(() => platforms.names('chats'), TypeError);
    }],

    ['channelUrl builds an address the place takes; fromUrl reads one back', async () => {
        assert.equal(platforms.channelUrl('twitch', ' SomeOne '), 'https://www.twitch.tv/someone');
        assert.equal(platforms.channelUrl('yt', 'UCabcdefghij'), 'https://www.youtube.com/channel/UCabcdefghij');
        assert.equal(platforms.channelUrl('twitch', 'not/a name'), null);
        assert.equal(platforms.channelUrl('facebook', 'someone'), null, 'a place without a channel address');
        assert.equal(platforms.channelUrl('nowhere', 'someone'), null);
        const t = platforms.fromUrl('https://www.twitch.tv/SomeOne/');
        assert.deepEqual([t.id, t.channel, t.url, t.platform.name], ['twitch', 'someone', 'https://www.twitch.tv/someone', 'Twitch']);
        assert.equal(platforms.fromUrl('twitch.tv/someone').channel, 'someone');
        assert.equal(platforms.fromUrl('https://m.twitch.tv/someone').id, 'twitch');
        assert.equal(platforms.fromUrl('https://kick.com/some-one').channel, 'some-one');
        assert.equal(platforms.fromUrl('https://www.youtube.com/channel/UCabcdefghij').id, 'youtube');
        for (const u of ['https://example.com/someone', 'https://evil-twitch.tv/someone', 'https://www.twitch.tv/a/b', 'ftp://twitch.tv/someone', 'https://www.twitch.tv/%E0', 'not a url at all', '']) {
            assert.equal(platforms.fromUrl(u), null, u);
        }
    }],

    ['refresh takes the newer list without a sign-in, then waits a day', async () => {
        let at = 1_000_000;
        const srv = await stubServer((req, res) => (req.url === '/api/v1/platforms' ? send(res, 200, NEWER) : send(res, 404, {})));
        try {
            const list = createPlatforms({ now: () => at });
            const client = createClient({ token: 'person-token', baseUrls: { openre: srv.url }, retries: 0 });
            const [a, b] = [list.refresh(client), list.refresh(client)];
            assert.equal(a, b, 'two refreshes at once ask once');
            assert.deepEqual(await a, { source: 'openre', count: 2, checked_at: new Date(at).toISOString(), error: null });
            assert.equal(srv.requests.length, 1);
            assert.equal(srv.requests[0].headers.authorization, undefined, 'the list is public: no token goes with it');
            assert.deepEqual(list.all().map((p) => p.id), ['twitch', 'newplace'], 'a place it cannot read is left out');
            assert.equal(list.get('np').name, 'New Place');
            assert.equal(list.can('twitch', 'chat_write'), false, 'turning an ability off is one line in OpenRestream');
            assert.equal(list.can('newplace', 'log'), false, 'an ability it does not state is no');
            assert.equal(list.get('twitch').colour, '#9146FF');
            at += DAY - 1;
            await list.refresh(client);
            assert.equal(srv.requests.length, 1, 'not again within a day');
            await list.refresh(client, { force: true });
            assert.equal(srv.requests.length, 2, 'force asks now');
            assert.equal(platforms.get('newplace'), null, 'the shared list is another one');
        } finally { await srv.close(); }
    }],

    ['refresh keeps the list it has when OpenRestream fails or answers no list, and never throws for that', async () => {
        let at = 5_000_000;
        let answer = 'down';
        const srv = await stubServer((req, res) => {
            if (answer === 'down') return problem(res, 503, 'openre.busy', 'busy');
            if (answer === 'junk') return send(res, 200, { platforms: 'everything' });
            if (answer === 'empty') return send(res, 200, { abilities: NEWER.abilities, platforms: [{ id: 'BAD', name: '', can: {} }] });
            return send(res, 200, NEWER);
        });
        try {
            const list = createPlatforms({ now: () => at });
            const client = createClient({ baseUrls: { openre: srv.url }, retries: 0 });
            let st = await list.refresh(client);
            assert.deepEqual([st.source, st.count, st.error], ['copy', COPY.platforms.length, 'openre.busy']);
            assert.equal(list.get('kick').name, 'Kick', 'the copy still answers');
            at += DAY;
            answer = 'junk';
            st = await list.refresh(client);
            assert.deepEqual([st.source, st.error], ['copy', 'sdk.bad_response']);
            at += DAY;
            answer = 'ok';
            st = await list.refresh(client);
            assert.deepEqual([st.source, st.count, st.error], ['openre', 2, null]);
            at += DAY;
            answer = 'empty';
            st = await list.refresh(client);
            assert.deepEqual([st.source, st.count, st.error], ['openre', 2, 'sdk.bad_response'], 'the newer list stays too');
            await srv.close();
            at += DAY;
            st = await list.refresh(client);
            assert.equal(st.count, 2);
            assert.ok(st.error, 'OpenRestream away is an error in the state, not a throw');
            assert.throws(() => list.refresh({}), TypeError);
        } finally { await srv.close(); }
    }],

    ['readDocument keeps only what it can read', async () => {
        assert.equal(readDocument(null), null);
        assert.equal(readDocument({ platforms: [] }), null);
        const doc = readDocument({ platforms: [
            { id: 'a', name: 'A', can: { video: true }, channel: { label: 'x', pattern: '^[a-z]+$', url: 'http://a.example/{channel}' } },
            { id: 'b', name: 'B', can: { video: true }, channel: { label: 'x', pattern: '([', url: 'https://b.example/{channel}' } },
            { id: 'a', name: 'Again', can: {} },
        ] });
        assert.deepEqual(doc.platforms.map((p) => [p.id, p.channel]), [['a', null], ['b', null]], 'only https addresses and patterns that compile; one entry an id');
        assert.deepEqual(Object.keys(doc.platforms[0].can), [...COPY.abilities]);
    }],
]);
