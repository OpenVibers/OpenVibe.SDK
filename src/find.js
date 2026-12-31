'use strict';
/**
 * openvibe-sdk/find: OpenVibe Find's answer, read the same way on every site, and a fake for tests. Browser-safe.
 *
 * OpenVibe.AI's POST /v1/find (the owner, 12-21: one finder for Exchange search, Shoes, Deals and the other sites) takes
 * a link, a photo, words or a mix and answers what the thing is, its facts, and the pages that say each one. The call
 * itself is exchange.find(input) (openvibe-sdk/exchange, with an Exchange key); this module holds what a site needs
 * around it, with no network:
 *
 *   const answer = await exchange.find({ url: 'https://…', profile: 'shoe_release' });
 *   if (!recognised(answer)) show(answer.gaps);                 // "Nothing in the photo could be named." — never a guess
 *   const boot = answer.things[0];
 *   confirmedValue(boot, 'pairs');                              // 150: the maker's page or two separate sites say so
 *   disagreements(boot);                                        // [{ field: 'pairs', value: 150, others: [{ value: 30, … }] }]
 *   factText(factOf(boot, 'price').value);                      // "JPY 39,600"
 *
 * A fact's status is `confirmed` (the maker's own site, or `agree` separate sites), `reported` (fewer), or `disputed`
 * (two values with the same standing). `others` keeps every value the pages differ on: a site shows them, it never
 * picks one. `sources` are numbers into answer.sources.
 *
 * createFindFake() answers like exchange.find with fixtures and no network: the Sonic x Timberland boot (150 pairs
 * confirmed, one page saying 30), and "nothing recognised" for any photo or words it has no fixture for. It keeps no
 * photo: `calls` records that one was given, never its bytes.
 */

/** The profiles OpenVibe.AI knows today (GET /v1/find/profiles has their fields). The server decides; a new one works here unchanged. */
const FIND_PROFILES = Object.freeze(['any', 'shoe_release', 'product', 'deal', 'ai_model', 'software_release', 'event', 'media_release']);
const FIND_STATUSES = Object.freeze(['confirmed', 'reported', 'disputed']);

const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const filled = (s) => typeof s === 'string' && s.trim() !== '';

/** The request fields OpenVibe.AI's POST /v1/find reads (server/search/find.js FIELDS), plus stream, which is refused. */
const FIND_FIELDS = Object.freeze(['url', 'image', 'q', 'profile', 'fields', 'schema', 'agree', 'official_domains', 'sources', 'max_things', 'depth', 'from',
    'freshness', 'include_domains', 'exclude_domains', 'free_only', 'language', 'region', 'max_cost_usd', 'purpose', 'private', 'stream']);

/**
 * The request as a plain object, each value read once: its own fields, and any field the server reads that the object
 * only inherits or hides (a class getter, a non-enumerable property). JSON writes only own enumerable fields, so without
 * this a max_cost_usd that a check reads could be missing from the body sent, and a paid find would run with no limit.
 * The image is copied the same way. A function (toJSON among them) is refused: JSON would drop it or let it rewrite the body.
 * An own __proto__ key (JSON.parse of a form or a forwarded body makes one) is refused: copied, it would become the copy's
 * prototype, so the check would read a cap or a url that JSON then leaves out of the body sent.
 */
function ownKeys(object, what) {
    const keys = Object.keys(object);
    if (keys.includes('__proto__')) throw new TypeError(`find: ${what}__proto__ is not a field`);
    return keys;
}

function snapshotOf(input) {
    const body = {};
    for (const name of ownKeys(input, '')) body[name] = input[name];
    for (const name of FIND_FIELDS) {
        if (Object.hasOwn(body, name)) continue;
        const value = input[name];
        if (value !== undefined) body[name] = value;
    }
    for (const [name, value] of Object.entries(body)) {
        if (typeof value === 'function') throw new TypeError(`find: ${name} is a function; pass plain values`);
    }
    if (isObj(body.image)) {
        const image = {};
        for (const name of ownKeys(body.image, 'image.')) image[name] = body.image[name];
        body.image = image;
    }
    return body;
}

/**
 * Checks a find request before it is sent: a url, an image or q (or a mix), an image as exactly one of { url } or
 * { data_url }, q up to 500 characters. q beside a link or a photo is a hint and may be empty, as the server takes it (a
 * form's empty hint box); q alone must say something. A number that is none (NaN, Infinity: a conversion that failed)
 * is refused too: JSON writes it as null, and a spending limit of null is no limit. Everything else is the server's to
 * check. → the request to send: a plain copy (snapshotOf), so what was checked is exactly what JSON writes; throws a
 * TypeError.
 */
function checkFindInput(input) {
    if (!isObj(input)) throw new TypeError('find: pass { url, image, q, profile, … }');
    const body = snapshotOf(input);
    const { url, image, q, profile } = body;
    if (url != null && !filled(url)) throw new TypeError('find: url is a non-empty string');
    if (q != null && (typeof q !== 'string' || q.length > 500)) throw new TypeError('find: q is up to 500 characters');
    if (image != null) {
        if (!isObj(image)) throw new TypeError('find: image is { url } or { data_url }');
        const keys = Object.keys(image);
        if (keys.length !== 1 || !['url', 'data_url'].includes(keys[0]) || !filled(image[keys[0]])) throw new TypeError('find: image is { url } or { data_url }, one of them');
    }
    if (url == null && image == null && !filled(q)) throw new TypeError('find: give a url, an image or q');
    if (profile != null && !filled(profile)) throw new TypeError('find: profile is a profile id, like shoe_release');
    for (const [name, value] of Object.entries(body)) {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError(`find: ${name} is not a number (${value})`);
    }
    if (body.max_cost_usd != null && !(typeof body.max_cost_usd === 'number' && body.max_cost_usd > 0)) throw new TypeError('find: max_cost_usd is a number of dollars above 0');
    if ('stream' in body) throw new TypeError('find: there is no stream; the whole answer comes at once');
    // The server reads a schema instead of fields and answers 400 to both (server/search/find.js fieldsOf); the fake must too.
    if (body.fields != null && body.schema != null) throw new TypeError('find: give fields or schema, not both');
    return body;
}

/**
 * Whether this is an answer a page can read without checking each part again: every thing has a name and its facts, every
 * fact its field, value, status and pages, every source its number and address, the gaps are sentences, and the receipt
 * is Find's (engine 'find'), names the profile it read with, says what it cost and counts what it left out (things_dropped
 * and facts_dropped, each a whole number when given, so a page can say "2 more were left out"); a photo's seen says
 * recognised or not, its words are a list of words and its name, kind, maker and why are words or null. Parts this module does not know are
 * left alone. exchange.find() refuses an answer that is not one.
 */
function isFindAnswer(answer) {
    const all = (list, ok) => Array.isArray(list) && list.every(ok);
    const pages = (x) => all(x.sources, Number.isInteger);
    const fact = (f) => isObj(f) && filled(f.field) && f.value != null && filled(f.status) && pages(f)
        && (f.others == null || all(f.others, (o) => isObj(o) && o.value != null && pages(o)));
    // seen (only for a photo): a page shows seen.words.join(' · ') and seen.name, so each part is what FindSeen says.
    const text = (x) => x == null || typeof x === 'string';
    // What the receipt says was left out (things_dropped, facts_dropped): missing is 0, as the server leaves a 0 out; given, a count.
    const count = (x) => x === undefined || (Number.isInteger(x) && x >= 0);
    const seen = (v) => v === undefined || (isObj(v) && typeof v.recognised === 'boolean' && text(v.name) && text(v.kind) && text(v.maker) && text(v.why)
        && (v.words === undefined || all(v.words, (w) => typeof w === 'string')) && (v.confidence === undefined || typeof v.confidence === 'string'));
    return isObj(answer)
        && all(answer.things, (t) => isObj(t) && filled(t.name) && all(t.facts, fact))
        && seen(answer.seen)
        && all(answer.sources, (s) => isObj(s) && Number.isInteger(s.n) && filled(s.url))
        && all(answer.gaps, (g) => typeof g === 'string')
        && isObj(answer.receipt) && answer.receipt.engine === 'find' && filled(answer.receipt.profile)
        && typeof answer.receipt.cost_usd === 'number' && Number.isFinite(answer.receipt.cost_usd)
        && count(answer.receipt.things_dropped) && count(answer.receipt.facts_dropped);
}

/** True when the answer names at least one thing. An answer that names nothing says why in `gaps`. */
const recognised = (answer) => isObj(answer) && Array.isArray(answer.things) && answer.things.some((t) => isObj(t) && filled(t.name));

/** One field's fact on a thing, or null. */
function factOf(thing, field) {
    if (!isObj(thing) || !Array.isArray(thing.facts)) return null;
    return thing.facts.find((f) => f && f.field === field) || null;
}

/** A field's value only when it is confirmed, else null: what a site may show without "reported". */
function confirmedValue(thing, field) {
    const f = factOf(thing, field);
    return f && f.status === 'confirmed' ? f.value : null;
}

/** The facts the pages differ on, each with every other value and its pages. */
function disagreements(thing) {
    if (!isObj(thing) || !Array.isArray(thing.facts)) return [];
    return thing.facts.filter((f) => f && Array.isArray(f.others) && f.others.length)
        .map((f) => ({ field: f.field, value: f.value, status: f.status, others: f.others.map((o) => ({ ...o })) }));
}

/** A finite number's exact decimal digits as JavaScript writes it, never in e-notation: 1e-7 → ['', '0', '0000001']. */
function decimalDigits(n) {
    const [mantissa, expText] = String(Math.abs(n)).split('e');
    const exp = expText ? Number(expText) : 0;
    const [whole, frac = ''] = mantissa.split('.');
    const digits = whole + frac;
    const point = whole.length + exp;  // where the decimal point falls in `digits`
    const padded = point <= 0 ? '0'.repeat(1 - point) + digits : point > digits.length ? digits + '0'.repeat(point - digits.length) : digits;
    const at = point <= 0 ? 1 : point;
    const intPart = padded.slice(0, at).replace(/^0+(?=\d)/, '');
    const fracPart = padded.slice(at).replace(/0+$/, '');
    return [n < 0 ? '-' : '', intPart, fracPart];
}

/**
 * A number with its separators and every decimal it has, however many: USD 0.125 is never 0.13, and a nonzero amount,
 * however small (5e-324), is never shown as 0. The digits are the number's own; the separators and the way digits are
 * written are the locale's, the same on both sides of the point (ar-EG: ١٬٢٣٤٫٢٥, never ١٬٢٣٤٫25).
 */
function plainNumber(n, locale) {
    if (!Number.isFinite(n)) return String(n);
    const [sign, intPart, fracPart] = decimalDigits(n);
    let parts;
    try { parts = new Intl.NumberFormat(locale).formatToParts(-1.5); } catch { parts = new Intl.NumberFormat('en').formatToParts(-1.5); }
    const sep = (type, dflt) => (parts.find((p) => p.type === type) || { value: dflt }).value;
    let whole, used = locale;
    try { whole = BigInt(intPart).toLocaleString(locale); } catch { whole = BigInt(intPart).toLocaleString('en'); used = 'en'; }
    // The locale's own digits for the decimals too: a locale that writes ١٢٣ writes its decimals that way.
    const glyphs = [...new Intl.NumberFormat(used, { useGrouping: false }).formatToParts(1234567890).find((p) => p.type === 'integer').value];
    const digit = glyphs.length === 10 ? [...'0123456789'].map((d) => glyphs[(Number(d) + 9) % 10]) : null;
    const frac = digit ? [...fracPart].map((d) => digit[Number(d)]).join('') : fracPart;
    return `${sign && (intPart !== '0' || fracPart) ? sep('minusSign', '-') : ''}${whole}${fracPart ? sep('decimal', '.') + frac : ''}`;
}

/** A fact's value as short text: a price is "JPY 39,600" or "USD 0.125", a number has its separators, text stays as it is. */
function factText(value, locale = 'en') {
    if (value == null) return '';
    if (isObj(value) && typeof value.amount === 'number') {
        const amount = plainNumber(value.amount, locale);
        return value.currency ? `${value.currency} ${amount}` : amount;
    }
    if (typeof value === 'number') return plainNumber(value, locale);
    return String(value);
}

/** The first test from real pages (plan-find-1221): the maker and a news page say 150 pairs, Sole Retriever says 30. */
const SONIC_TIMBERLAND = Object.freeze({
    things: [{
        name: 'Sonic the Hedgehog 35th Anniversary x Timberland 6-Inch Boot', kind: 'shoe', maker: 'Timberland', confidence: 'high',
        facts: [
            { field: 'brand', value: 'Timberland', status: 'confirmed', sources: [1, 2, 3], official: true },
            { field: 'with', value: 'Sonic the Hedgehog', status: 'confirmed', sources: [1, 2, 3], official: true },
            { field: 'price', value: { amount: 39600, currency: 'JPY' }, status: 'confirmed', sources: [1, 2], official: true },
            { field: 'pairs', value: 150, status: 'confirmed', sources: [1, 2], official: true, others: [{ value: 30, status: 'reported', sources: [3] }] },
            { field: 'release', value: '2026-12-23', status: 'confirmed', sources: [1, 2], official: true },
            { field: 'raffle_opens', value: '2026-12-21T10:00:00+09:00', status: 'confirmed', sources: [1], official: true },
            { field: 'raffle_closes', value: '2026-12-23T09:59:00+09:00', status: 'confirmed', sources: [1], official: true },
            { field: 'who_can_enter', value: 'People living in Japan', status: 'confirmed', sources: [1], official: true },
        ],
        matches: [],
    }],
    sources: [
        { n: 1, url: 'https://www.timberland.co.jp/', title: 'Timberland Japan', published: '2026-12-18' },
        { n: 2, url: 'https://news.example/sonic-timberland', title: 'Sonic x Timberland boot, 150 pairs', published: '2026-12-19' },
        { n: 3, url: 'https://www.soleretriever.com/', title: 'Sole Retriever', published: '2026-12-19' },
    ],
    gaps: [],
});

const FIND_FIXTURES = Object.freeze({ sonicTimberland: SONIC_TIMBERLAND });
const NOTHING_IN_PHOTO = 'Nothing in the photo could be named.';
const NOTHING_SAID = 'No page said enough about it.';

/**
 * A fake exchange.find for tests: { find(input), profiles(), calls }. `answers` maps a word to an answer; the first
 * word found in the request's q or url answers (default: 'timberland' and 'sonic' → the boot). Anything else names
 * nothing, with the reason in `gaps`. Each answer is a fresh copy with a receipt that says it is fake.
 */
function createFindFake({ answers = { timberland: SONIC_TIMBERLAND, sonic: SONIC_TIMBERLAND } } = {}) {
    if (!isObj(answers)) throw new TypeError('createFindFake: answers maps a word to an answer');
    const calls = [];
    const words = Object.keys(answers).map((w) => [w.toLowerCase(), answers[w]]);
    return {
        calls,
        async find(input) {
            const asked = checkFindInput(input);
            const { image, ...rest } = asked;
            calls.push({ ...rest, ...(image ? { image: { given: true } } : {}) });
            const profile = asked.profile || 'any';
            const hay = `${asked.q || ''} ${asked.url || ''}`.toLowerCase();
            const hit = words.find(([w]) => hay.includes(w));
            const receipt = { engine: 'find', profile, cost_usd: 0, fake: true };
            if (hit) return { ...JSON.parse(JSON.stringify(hit[1])), receipt };
            return { things: [], ...(image ? { seen: { recognised: false } } : {}), sources: [], gaps: [image ? NOTHING_IN_PHOTO : NOTHING_SAID], receipt };
        },
        async profiles() {
            return { data: FIND_PROFILES.map((id) => ({ id })), types: ['text', 'code', 'number', 'money', 'date', 'url'] };
        },
    };
}

module.exports = {
    FIND_PROFILES, FIND_STATUSES, FIND_FIXTURES,
    checkFindInput, isFindAnswer, recognised, factOf, confirmedValue, disagreements, factText, createFindFake,
};
