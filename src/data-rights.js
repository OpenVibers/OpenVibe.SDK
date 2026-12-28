'use strict';
/**
 * openvibe-sdk/data-rights — what we may do with other people's data.
 *
 * On 2026-12-04 OpenVibe.Trade began to show 6,100 stock closes from a free plan whose terms allow personal use only, and gave them out in its
 * API as well. Nobody had read the terms, and nothing in the code asked. OpenVibe.Sources has always refused a source without a terms note
 * (an adapter existing is not permission), but a service with its own client went around it. This is the same rule for those:
 *
 *   - every outside data source a service reads has an entry here, written by somebody who read its terms on the date it carries;
 *   - an entry says what is allowed, use by use. Anything else is not: an unknown source, an unread use and a "maybe" all answer no;
 *   - the code that shows or gives out data asks `may` / `only` first, so a wrong entry hides data instead of breaking a contract;
 *   - `scan` fails a service's tests when its code names an outside host without an entry.
 *
 * Uses:
 *   store     keep a copy in our database
 *   show      on our public pages, to anyone
 *   pass_on   through our own API, feeds, downloads or tools for agents
 *   sell      behind a payment, or as part of something paid
 *
 * `keep_hours` is how long a stored copy may be kept; without it there is no limit in the terms.
 *
 * This is bookkeeping, not legal advice. `ask` means the terms want a word with the owner of the data first; it counts as no.
 */
const USES = Object.freeze(['store', 'show', 'pass_on', 'sell']);
const REVIEW_DAYS = 180;

const yes = true, no = false, ask = 'ask';
const entry = (e) => Object.freeze({ ...e, hosts: Object.freeze(e.hosts || []), uses: Object.freeze(e.uses) });

const SOURCES = Object.freeze({
    // ── Markets ──
    massive: entry({
        name: 'Massive (Polygon before), individual plans', hosts: ['api.massive.com', 'api.polygon.io'], terms: 'https://massive.com/legal/market-data-terms-of-service', checked: '2026-12-07',
        uses: { store: no, show: no, pass_on: no, sell: no },
        says: 'solely for your own personal, non-business and non-commercial use … does not permit you to share Information with anyone else',
        note: 'Free and paid individual plans alike. Showing it needs a business plan.',
    }),
    coingecko: entry({
        name: 'CoinGecko, free plans', hosts: ['api.coingecko.com', 'pro-api.coingecko.com'], terms: 'https://www.coingecko.com/en/api_terms', checked: '2026-12-07',
        uses: { store: yes, show: yes, pass_on: no, sell: no }, keep_hours: 24,
        says: 'You should refresh the cache at least every 24 hours (6.1.1); no selling, sublicensing, redistributing or syndicating without a signed agreement (4.1.6)',
        credit: { text: 'Powered by CoinGecko', href: 'https://www.coingecko.com' },
        note: 'Their licensing guide calls any API others can read redistribution, even a free one. The credit is a readable link beside the data (4.3). '
            + 'Commercial use needs a paid plan: once a page with it earns money, buy one or take it off.',
    }),
    'tradingview-widget': entry({
        name: 'TradingView widgets', hosts: ['s3.tradingview.com', 's.tradingview.com', 'www.tradingview-widget.com'], terms: 'https://www.tradingview.com/policies/', checked: '2026-12-07',
        uses: { store: no, show: yes, pass_on: no, sell: no },
        says: 'on the condition that TradingView attribution is clearly visible at all times … attribution should remain as was originally designed',
        credit: { text: 'Chart by TradingView', href: 'https://www.tradingview.com' },
        note: 'Shown inside their own frame: we never read or keep the numbers.',
    }),
    'databento-equs-summary': entry({
        name: 'Databento US Equities Summary', hosts: ['hist.databento.com'], terms: 'https://databento.com/equities', checked: '2026-12-07',
        uses: { store: ask, show: ask, pass_on: ask, sell: ask },
        says: 'our end users are allowed to use and redistribute the feed without further licensing (said of US Equities Mini)',
        note: 'Promising for daily closes. Their site says it of Mini, not of Summary: get a written yes first.',
    }),
    openfigi: entry({
        name: 'OpenFIGI', hosts: ['api.openfigi.com', 'www.openfigi.com'], terms: 'https://www.openfigi.com/docs/terms-of-service', checked: '2026-12-07',
        uses: { store: yes, show: yes, pass_on: yes, sell: yes },
        says: 'FIGI Identifiers may be freely reproduced, distributed, transmitted, used, modified … for any purpose, commercial or non-commercial',
    }),
    'sec-edgar': entry({
        name: 'SEC EDGAR', hosts: ['www.sec.gov', 'data.sec.gov', 'efts.sec.gov'], terms: 'https://www.sec.gov/privacy', checked: '2026-12-07',
        uses: { store: yes, show: yes, pass_on: yes, sell: yes },
        says: 'considered public information and may be copied or further distributed … without the SEC’s permission',
        credit: { text: 'Source: SEC EDGAR', href: 'https://www.sec.gov/edgar' },
    }),
    'bls-economic-releases': entry({
        name: 'U.S. Bureau of Labor Statistics, published economic schedules and releases', hosts: ['www.bls.gov'],
        terms: 'https://www.bls.gov/bls/linksite.htm', checked: '2026-12-28',
        uses: { store: yes, show: yes, pass_on: yes, sell: no },
        says: 'You are free to use our public domain material without specific permission',
        credit: { text: 'Source: U.S. Bureau of Labor Statistics', href: 'https://www.bls.gov' },
        note: 'Only agency-created public aggregate figures and schedules after lawful publication, with attribution. No restricted data, third-party pictures or illustrations, or agency emblem. No paid redistribution in this slice.',
    }),
    'dol-weekly-claims': entry({
        name: 'U.S. Department of Labor, ETA published unemployment insurance weekly claims', hosts: ['www.dol.gov', 'oui.doleta.gov'],
        terms: 'https://www.dol.gov/general/aboutdol/copyright/', checked: '2026-12-28',
        uses: { store: yes, show: yes, pass_on: yes, sell: no },
        says: 'Materials created by the federal government are generally part of the public domain and may be used, reproduced and distributed without permission.',
        credit: { text: 'Source: U.S. Department of Labor', href: 'https://www.dol.gov' },
        note: 'Only agency-created public aggregate claims and public schedules, with attribution after lawful publication. No third-party material, seals, logos or implied affiliation/endorsement. No paid redistribution in this slice.',
    }),
    'congress-disclosures': entry({
        name: 'House and Senate financial disclosures', hosts: ['disclosures-clerk.house.gov', 'efdsearch.senate.gov'], terms: 'https://www.law.cornell.edu/uscode/text/5/13107', checked: '2026-12-07',
        uses: { store: yes, show: yes, pass_on: yes, sell: no },
        says: 'unlawful … for any commercial purpose, other than by news and communications media for dissemination to the general public',
        note: 'Free for everyone, never behind a payment, never for credit ratings or fundraising.',
    }),
    // ── Games ──
    hypixel: entry({
        name: 'Hypixel Public API', hosts: ['api.hypixel.net'], terms: 'https://developer.hypixel.net/policies', checked: '2026-12-07',
        uses: { store: yes, show: yes, pass_on: no, sell: no },
        says: 'You may not create an application for the purpose of proxying the Public API to 3rd party developers.',
        credit: { text: 'Not affiliated with or endorsed by Hypixel', href: 'https://hypixel.net' },
    }),
    'runescape-wiki': entry({
        name: 'RuneScape Wiki real-time prices', hosts: ['prices.runescape.wiki'], terms: 'https://oldschool.runescape.wiki/w/RuneScape:Real-time_Prices', checked: '2026-12-07',
        uses: { store: yes, show: yes, pass_on: yes, sell: no },
        says: 'we want people to use these APIs as much as they need to build cool projects and tools',
        credit: { text: 'Prices from the RuneScape Wiki', href: 'https://prices.runescape.wiki' },
        note: 'The wiki is CC BY-NC-SA: credit it, keep it free. They ask for a User-Agent that says who we are.',
    }),
    // ── Places, homes, work ──
    wikidata: entry({
        name: 'Wikidata', hosts: ['www.wikidata.org', 'query.wikidata.org'], terms: 'https://www.wikidata.org/wiki/Wikidata:Licensing', checked: '2026-12-07',
        uses: { store: yes, show: yes, pass_on: yes, sell: yes }, says: 'released into the public domain under Creative Commons Zero',
    }),
    openstreetmap: entry({
        name: 'OpenStreetMap', hosts: ['www.openstreetmap.org', 'overpass-api.de', 'nominatim.openstreetmap.org'], terms: 'https://www.openstreetmap.org/copyright', checked: '2026-12-07',
        uses: { store: yes, show: yes, pass_on: yes, sell: yes },
        says: 'free to copy, distribute, transmit and adapt our data, as long as you credit OpenStreetMap and its contributors',
        credit: { text: '© OpenStreetMap contributors', href: 'https://www.openstreetmap.org/copyright' },
        note: 'ODbL: a database built on it is given out under the same licence.',
    }),
    census: entry({
        name: 'US Census Bureau Data API', hosts: ['api.census.gov', 'www.census.gov'], terms: 'https://www.census.gov/data/developers/about/terms-of-service.html', checked: '2026-12-07',
        uses: { store: yes, show: yes, pass_on: yes, sell: yes },
        says: 'services, which utilize or access the API, should display the following notice prominently',
        credit: { text: 'This product uses the Census Bureau Data API but is not endorsed or certified by the Census Bureau.', href: 'https://www.census.gov' },
    }),
    arbeitnow: entry({
        name: 'Arbeitnow job board API', hosts: ['www.arbeitnow.com', 'arbeitnow.com'], terms: 'https://www.arbeitnow.com/blog/job-board-api', checked: '2026-12-07',
        uses: { store: ask, show: ask, pass_on: ask, sell: no },
        says: 'For commercial use of the API, please get in touch and propose a monthly fee',
        credit: { text: 'Jobs from Arbeitnow', href: 'https://www.arbeitnow.com' },
    }),
});

/** The entry of a source. `coingecko:pax-gold` is CoinGecko. */
function sourceOf(id) {
    const key = String(id == null ? '' : id).split(':')[0].trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(SOURCES, key) ? SOURCES[key] : null;
}

/** May we use this source's data this way? Only a plain yes is a yes. */
function may(id, use) {
    if (!USES.includes(use)) throw new TypeError(`data-rights: "${use}" is not a use (${USES.join(', ')})`);
    const s = sourceOf(id);
    return Boolean(s && s.uses[use] === true);
}

/** Why not, in one line for a log or an admin page; '' when it is allowed. */
function why(id, use) {
    if (may(id, use)) return '';
    const s = sourceOf(id);
    if (!s) return `${id || 'a source without a name'}: nobody has read its terms yet (openvibe-sdk/data-rights)`;
    return `${s.name}: ${s.uses[use] === ask ? 'ask them first' : `not allowed to ${use.replace('_', ' ')}`}. "${s.says}" (${s.terms}, read ${s.checked})`;
}

/** The rows whose source may be used this way. `idOf` reads the source's id from a row (default: row.source). */
function only(rows, use, idOf = (row) => row && row.source) {
    const known = new Map();
    return (rows || []).filter((row) => {
        const id = String(idOf(row) == null ? '' : idOf(row)).split(':')[0];
        if (!known.has(id)) known.set(id, may(id, use));
        return known.get(id);
    });
}

/** The ids a query may read for a use, for `split_part(source, ':', 1) = ANY($1)`. */
const allowed = (use) => Object.keys(SOURCES).filter((id) => may(id, use));

/** The credit the source asks for: { text, href }, or null. */
function credit(id) { const s = sourceOf(id); return s && s.credit ? { ...s.credit } : null; }

/** How long a stored copy may be kept, in milliseconds: 0 when it may not be stored, Infinity without a limit. */
function keepMs(id) { return may(id, 'store') ? (sourceOf(id).keep_hours ? sourceOf(id).keep_hours * 3_600_000 : Infinity) : 0; }

/** Entries whose terms were read more than `days` ago: read them again. They keep working meanwhile. */
function due({ now = Date.now(), days = REVIEW_DAYS } = {}) {
    return Object.entries(SOURCES).filter(([, s]) => now - Date.parse(`${s.checked}T00:00:00Z`) > days * 86_400_000).map(([id, s]) => ({ id, name: s.name, terms: s.terms, checked: s.checked }));
}

const HOST = /https?:\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/gi;

/**
 * Outside hosts named in a service's data code without an entry here. For a service's own test:
 *
 *   assert.deepStrictEqual(scan({ root: path.join(__dirname, '..'), dirs: ['server/clients'], ignore: [/(^|\.)openvibe\./] }), []);
 *
 * → [{ host, file, line }]. Lines that are only a comment are read too: a link to a provider's documentation is where a new client starts.
 */
function scan({ root, dirs, ignore = [] }) {
    const fs = require('fs'), path = require('path');
    const hosts = new Set(Object.values(SOURCES).flatMap((s) => s.hosts));
    const skip = (host) => hosts.has(host) || ignore.some((x) => (x instanceof RegExp ? x.test(host) : x === host));
    const out = [];
    const walk = (p) => {
        if (!fs.existsSync(p)) throw new Error(`data-rights scan: ${p} does not exist`);
        if (fs.statSync(p).isDirectory()) { for (const f of fs.readdirSync(p).sort()) if (f !== 'node_modules') walk(path.join(p, f)); return; }
        if (!/\.(c|m)?js$/.test(p)) return;
        fs.readFileSync(p, 'utf8').split('\n').forEach((text, i) => {
            for (const m of text.matchAll(HOST)) { const host = m[1].toLowerCase(); if (!skip(host)) out.push({ host, file: path.relative(root, p), line: i + 1 }); }
        });
    };
    for (const d of dirs) walk(path.join(root, d));
    return out;
}

/** The smallest group of people a public number may describe. Under five, a count is about identifiable
 * people, not a crowd (the analytics data-rights review). Callers may raise it, never lower it. */
const MIN_PUBLIC_PEOPLE = 5;

const publicFloor = (minPeople) => Math.max(MIN_PUBLIC_PEOPLE, Math.floor(Number(minPeople) || 0));

/** A person is a stable ID: a nonblank string without surrounding whitespace (an account, `usr_…`). An object
 * is not an ID (one person as two objects would count twice and slip past an opt-out), a blank string is not
 * one person, and a number or a padded string would miss an opt-out listed as the plain string. */
const personId = (who, where) => {
    if (typeof who === 'string' && who.trim() !== '' && who === who.trim()) return who;
    const shown = typeof who === 'string' ? JSON.stringify(who) : typeof who;
    throw new TypeError(`${where} must be a stable, nonblank person ID string, not ${shown}`);
};

const optedOutOf = (optedOut) => {
    if (typeof optedOut === 'function') return optedOut;
    const set = new Set();
    for (const who of optedOut || []) set.add(personId(who, 'publicAggregate: an optedOut entry'));
    return (who) => set.has(who);
};

/** A numeric bucket or count is a finite number: NaN and Infinity serialize as null and Infinity passes any floor. */
const finite = (n, what, shown = String(n)) => {
    if (!Number.isFinite(n)) throw new TypeError(`${what} must be a finite number, not ${shown}`);
    return n;
};

/**
 * Public numbers from raw event rows (the analytics review: public answers are aggregates only, counts
 * under five are hidden, nothing about a person is public). Returns one row per group — { group, people,
 * events } — with people counted distinctly and opted-out people excluded before anything is counted, so
 * an opted-out person's events contribute to nothing published. A group under the floor is omitted
 * entirely, never shown as a smaller number. Rows whose group reads null are skipped; rows without a
 * subject (null or undefined: anonymous edge counts) count as events but never as people. A subject is a
 * stable person ID string (see personId): a daily-rotating visitor hash is not one, since one person becomes
 * a new "person" every day and cannot be matched to an opt-out. A bucket is a string, a finite number
 * (hourly summaries) or a boolean (bot/human): anything else is a programming mistake and throws, like
 * `may()` on an unknown use, rather than publishing a group nobody's formatter can render.
 */
function publicAggregate(rows, { groupOf, subjectOf, optedOut = null, minPeople = MIN_PUBLIC_PEOPLE } = {}) {
    const out = optedOutOf(optedOut);
    const floor = publicFloor(minPeople);
    const groups = new Map();
    for (const row of rows || []) {
        const group = groupOf ? groupOf(row) : null;
        if (group == null || group === '') continue;
        const kind = typeof group;
        if (kind !== 'string' && kind !== 'number' && kind !== 'boolean') {
            throw new TypeError(`publicAggregate: groupOf must return a string, number or boolean bucket, not ${kind}`);
        }
        if (kind === 'number') finite(group, 'publicAggregate: a numeric bucket');
        const raw = subjectOf ? subjectOf(row) : null;
        const who = raw == null ? null : personId(raw, 'publicAggregate: subjectOf');
        if (who != null && out(who)) continue;
        let g = groups.get(group);
        if (!g) { g = { group, people: new Set(), events: 0 }; groups.set(group, g); }
        g.events++;
        if (who != null) g.people.add(who);
    }
    return [...groups.values()]
        .filter((g) => g.people.size >= floor)
        .map((g) => ({ group: g.group, people: g.people.size, events: g.events }))
        .sort((a, b) => (String(a.group) < String(b.group) ? -1 : String(a.group) > String(b.group) ? 1 : 0));
}

/** A rollup's people count: a number, a bigint or a numeric string (a COUNT as Postgres returns it). A count
 * that is missing or does not read as a finite number is a mistake and throws: it cannot be checked against
 * the floor, and Infinity would pass it. */
const peopleCount = (n) => {
    const v = typeof n === 'number' ? n : typeof n === 'bigint' ? Number(n)
        : typeof n === 'string' && n.trim() !== '' ? Number(n) : NaN;
    return finite(v, 'hideSmallCounts: a people count', typeof n === 'string' ? JSON.stringify(n) : String(n));
};

/** The same floor for numbers already aggregated (rollups, query results): drop the groups under it. */
function hideSmallCounts(groups, { minPeople = MIN_PUBLIC_PEOPLE, peopleOf = (g) => g && g.people } = {}) {
    const floor = publicFloor(minPeople);
    return (groups || []).filter((g) => peopleCount(peopleOf(g)) >= floor);
}

module.exports = {
    SOURCES, USES, REVIEW_DAYS, MIN_PUBLIC_PEOPLE, may, why, only,
    allowed, credit, keepMs, due, scan, sourceOf, publicAggregate, hideSmallCounts,
};
