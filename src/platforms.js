'use strict';
/**
 * openvibe-sdk/platforms — the one list of outside platforms for every OpenVibe site: OpenRestream's catalogue
 * (openre.stream, GET /api/v1/platforms), with what OpenVibe may do on each place. No site keeps its own list.
 *
 *   import * as platforms from 'openvibe-sdk/platforms';   // or the platforms export of openvibe-sdk
 *   platforms.get('YT');                              // { id: 'youtube', name: 'YouTube', aka, kind, group, colour, can, channel }
 *   platforms.can('twitch', 'chat_read');             // true; abilities: video, chat_read, chat_write, log, controls, link
 *   platforms.names('chat_read');                     // 'Twitch, YouTube and Kick'
 *   platforms.names('video', { limit: 3 });           // 'Twitch, YouTube, Facebook and 104 more'
 *   platforms.channelUrl('twitch', 'SomeOne');        // 'https://www.twitch.tv/someone'
 *   platforms.fromUrl('https://kick.com/someone');    // { id: 'kick', platform, channel: 'someone', url }
 *   await platforms.refresh(client);                  // a server: the newer list, at most once a day
 *
 * It answers at once from the copy in the package (src/platforms-list.js), so nothing waits for a request and
 * nothing breaks when OpenRestream is away. refresh(client) takes OpenRestream's newer list at most once a day and
 * keeps the list it has when that fails; it never throws for that. What a place may do is its one entry's `can`.
 */
const COPY = require('./platforms-list');

const DAY = 24 * 60 * 60 * 1000;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Lowercase, without accents, marks or spaces, as OpenRestream searches: "Robot Streamer" and "robotstreamer" meet. */
const fold = (s) => String(s == null ? '' : s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const bare = (host) => String(host).toLowerCase().replace(/^(www|m)\./, '');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function readChannel(c) {
    if (!c || typeof c !== 'object') return null;
    if (typeof c.url !== 'string' || !/^https:\/\/[^/]+\/.*\{channel\}/.test(c.url) || typeof c.pattern !== 'string' || c.pattern.length > 200) return null;
    try { new RegExp(c.pattern); } catch { return null; }
    return Object.freeze({ label: String(c.label || 'channel'), pattern: c.pattern, ...(c.normalize === 'lowercase' ? { normalize: 'lowercase' } : {}), url: c.url });
}

/** OpenRestream's answer (or the copy) as the list the SDK uses; places it cannot read are left out. Null when none is left. */
function readDocument(doc) {
    if (!doc || !Array.isArray(doc.platforms)) return null;
    const abilities = Array.isArray(doc.abilities) && doc.abilities.every((a) => typeof a === 'string' && ID_RE.test(a)) ? [...doc.abilities] : [...COPY.abilities];
    const seen = new Set();
    const platforms = [];
    for (const p of doc.platforms) {
        if (!p || typeof p.id !== 'string' || !ID_RE.test(p.id) || seen.has(p.id) || typeof p.name !== 'string' || !p.name || !p.can || typeof p.can !== 'object') continue;
        seen.add(p.id);
        platforms.push(Object.freeze({
            id: p.id, name: p.name,
            aka: Object.freeze((Array.isArray(p.aka) ? p.aka : []).filter((a) => typeof a === 'string' && a)),
            kind: typeof p.kind === 'string' ? p.kind : null, group: typeof p.group === 'string' ? p.group : null,
            colour: typeof p.colour === 'string' && /^#[0-9A-Fa-f]{6}$/.test(p.colour) ? p.colour.toUpperCase() : null,
            can: Object.freeze(Object.fromEntries(abilities.map((a) => [a, p.can[a] === true]))),
            channel: readChannel(p.channel),
        }));
    }
    return platforms.length ? { abilities: Object.freeze(abilities), platforms: Object.freeze(platforms) } : null;
}

function createPlatforms({ copy = COPY, now = Date.now } = {}) {
    let list, abilities, byKey, source = 'copy', checkedAt = 0, error = null, inflight = null;
    function use(doc, from) {
        ({ abilities, platforms: list } = doc);
        byKey = new Map();
        for (const p of list) byKey.set(p.id, p);    // an id wins over another place's spelling
        for (const p of list) for (const k of [p.id, p.name, ...p.aka].map(fold)) if (k && !byKey.has(k)) byKey.set(k, p);
        source = from;
    }
    use(readDocument(copy), 'copy');

    /** Every place, in OpenRestream's order. */
    const all = () => list;
    /** The place for an id or any of its spellings ('yt', 'YouTube Live', 'Robot Streamer'), or null. */
    const get = (idOrSpelling) => (idOrSpelling && typeof idOrSpelling === 'object' ? (list.includes(idOrSpelling) ? idOrSpelling : null)
        : byKey.get(idOrSpelling) || byKey.get(fold(idOrSpelling))) || null;
    /** Whether OpenVibe may do `ability` with the place; false for a place this list does not know. */
    function can(idOrSpelling, ability) {
        if (!abilities.includes(ability)) throw new TypeError(`platforms.can: "${ability}" is not an ability (${abilities.join(', ')})`);
        const p = get(idOrSpelling);
        return Boolean(p && p.can[ability] === true);
    }
    /** The places with an ability (or a list of ids), as a sentence: 'Twitch, YouTube and Kick', 'A, B and 98 more'. */
    function names(abilityOrIds, { limit = Infinity } = {}) {
        const places = Array.isArray(abilityOrIds) ? abilityOrIds.map(get).filter(Boolean)
            : abilityOrIds == null ? list : list.filter((p) => can(p, abilityOrIds));
        const words = places.map((p) => p.name);
        const shown = Number.isFinite(limit) && limit >= 1 && words.length > limit ? [...words.slice(0, Math.floor(limit)), `${words.length - Math.floor(limit)} more`] : words;
        return shown.length < 2 ? (shown[0] || '') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
    }
    /** A channel's name as the place takes it, or null when it is not one. */
    function channelName(p, name) {
        if (!p || !p.channel || typeof name !== 'string') return null;
        let n = name.trim();
        if (p.channel.normalize === 'lowercase') n = n.toLowerCase();
        return new RegExp(p.channel.pattern).test(n) ? n : null;
    }
    /** The address of a channel on a place ('https://www.twitch.tv/someone'), or null. */
    function channelUrl(idOrSpelling, name) {
        const p = get(idOrSpelling);
        const n = channelName(p, name);
        return n === null ? null : p.channel.url.replace('{channel}', encodeURIComponent(n));
    }
    /** The place and channel of an address ('twitch.tv/someone', 'https://www.youtube.com/channel/UC…'), or null. */
    function fromUrl(url) {
        let u;
        try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(String(url).trim()) ? String(url).trim() : `https://${String(url).trim()}`); } catch { return null; }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        const path = u.pathname.replace(/\/+$/, '');
        for (const p of list) {
            if (!p.channel) continue;
            const t = new URL(p.channel.url.replace('{channel}', 'OVCHANNEL'));
            if (bare(t.hostname) !== bare(u.hostname)) continue;
            const m = new RegExp(`^${t.pathname.split('OVCHANNEL').map(escapeRe).join('([^/]+)')}$`, 'i').exec(path);
            let channel = null;
            try { channel = m && channelName(p, decodeURIComponent(m[1])); } catch { channel = null; }
            if (channel !== null) return { id: p.id, platform: p, channel, url: channelUrl(p, channel) };
        }
        return null;
    }
    const state = () => ({ source, count: list.length, checked_at: checkedAt ? new Date(checkedAt).toISOString() : null, error });
    /**
     * A server: take OpenRestream's newer list, at most once a day (force: now). It keeps the list it has when
     * OpenRestream fails or answers something that is not a list. → { source: 'copy' | 'openre', count, checked_at, error }.
     */
    function refresh(client, { baseUrl, force = false, signal } = {}) {
        if (!client || typeof client.request !== 'function') throw new TypeError('platforms.refresh: pass a client from openvibe-sdk/core');
        if (inflight) return inflight;
        if (!force && checkedAt && now() - checkedAt < DAY) return Promise.resolve(state());
        checkedAt = now();
        inflight = (async () => {
            try {
                const { data } = await client.request({ service: 'openre', baseUrl, path: '/api/v1/platforms', auth: false, credentials: 'omit', signal });
                const doc = readDocument(data);
                if (!doc) throw Object.assign(new Error('not a list of platforms'), { code: 'sdk.bad_response' });
                use(doc, 'openre');
                error = null;
            } catch (e) {
                error = (e && e.code) || 'sdk.network_error';
            } finally {
                inflight = null;
            }
            return state();
        })();
        return inflight;
    }
    return { get abilities() { return abilities; }, all, get, can, names, channelUrl, fromUrl, refresh, state };
}

const shared = createPlatforms();
module.exports = {
    ABILITIES: shared.abilities,     // the copy's; a refreshed list answers shared.can() with its own
    all: shared.all, get: shared.get, can: shared.can, names: shared.names,
    channelUrl: shared.channelUrl, fromUrl: shared.fromUrl, refresh: shared.refresh, state: shared.state,
    createPlatforms, readDocument, fold,
};
