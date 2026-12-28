'use strict';
// What we may do with other people's data (2026-12-07: Trade showed and gave out stock closes from a plan for personal use only).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const r = require('../src/data-rights');

test('only a plain yes is a yes: unknown sources, unread uses and "ask" are no', () => {
    assert.equal(r.may('massive', 'show'), false);
    assert.equal(r.may('massive', 'pass_on'), false);
    assert.equal(r.may('coingecko', 'show'), true);
    assert.equal(r.may('coingecko', 'pass_on'), false, 'shown is not given out');
    assert.equal(r.may('coingecko:pax-gold', 'show'), true, 'a source may say which item of it');
    assert.equal(r.may('databento-equs-summary', 'show'), false, 'ask counts as no');
    for (const id of ['', null, undefined, 'never-heard-of-it', 'constructor', '__proto__', 'toString']) assert.equal(r.may(id, 'show'), false, String(id));
    assert.throws(() => r.may('coingecko', 'publish'), /not a use/, 'a misspelled use is a mistake, not a no');
});

test('why says it in the source\'s own words, with the page and the date', () => {
    assert.equal(r.why('sec-edgar', 'show'), '');
    assert.match(r.why('massive', 'show'), /personal, non-business.*massive\.com.*2026-12-07/);
    assert.match(r.why('databento-equs-summary', 'show'), /ask them first/);
    assert.match(r.why('new-thing', 'show'), /nobody has read its terms/);
});

test('only and allowed keep what may be used', () => {
    const rows = [{ source: 'massive', n: 1 }, { source: 'coingecko', n: 2 }, { source: 'coingecko:pax-gold', n: 3 }, { source: null, n: 4 }, { n: 5 }];
    assert.deepEqual(r.only(rows, 'show').map((x) => x.n), [2, 3]);
    assert.deepEqual(r.only([{ from: 'sec-edgar' }, { from: 'massive' }], 'pass_on', (x) => x.from), [{ from: 'sec-edgar' }]);
    assert.deepEqual(r.only(null, 'show'), []);
    assert.ok(r.allowed('show').includes('coingecko') && !r.allowed('show').includes('massive'));
});

test('every entry is complete: read on a date, with its page, a quote, all four uses, and no host twice', () => {
    const hosts = new Map();
    for (const [id, s] of Object.entries(r.SOURCES)) {
        assert.match(id, /^[a-z0-9-]+$/);
        assert.match(s.checked, /^20\d\d-\d\d-\d\d$/, id);
        assert.ok(Date.parse(s.checked) <= Date.now() + 86_400_000, `${id}: read in the future`);
        assert.match(s.terms, /^https:\/\//, id);
        assert.ok(s.says.length >= 30, `${id} quotes its terms`);
        assert.deepEqual(Object.keys(s.uses).sort(), [...r.USES].sort(), `${id} answers every use`);
        for (const v of Object.values(s.uses)) assert.ok([true, false, 'ask'].includes(v), id);
        if (s.uses.sell === true || s.uses.pass_on === true) assert.equal(s.uses.show, true, `${id}: what may be given out may be shown`);
        if (s.credit) assert.ok(s.credit.text && /^https:\/\//.test(s.credit.href), `${id}: the credit has words and a link`);
        assert.ok(s.keep_hours === undefined || (s.keep_hours > 0 && s.uses.store === true), `${id}: a limit on keeping needs the right to keep`);
        assert.ok(s.hosts.length, `${id} names its hosts`);
        for (const h of s.hosts) { assert.ok(!hosts.has(h), `${h} is in ${hosts.get(h)} and ${id}`); hosts.set(h, id); }
        assert.ok(Object.isFrozen(s) && Object.isFrozen(s.uses), `${id} cannot be changed while running`);
    }
});

test('due: terms read half a year ago are read again', () => {
    const day = 86_400_000, read = Date.parse('2026-12-07T00:00:00Z');
    assert.deepEqual(r.due({ now: read + 100 * day }), []);
    assert.ok(r.due({ now: read + 200 * day }).some((x) => x.id === 'massive' && x.terms && x.checked));
});

test('keepMs: how long a copy may be kept', () => {
    assert.equal(r.keepMs('coingecko:pax-gold'), 24 * 3_600_000);
    assert.equal(r.keepMs('sec-edgar'), Infinity);
    for (const id of ['massive', 'databento-equs-summary', 'nobody']) assert.equal(r.keepMs(id), 0, id);
});

test('credit: what the source asks for', () => {
    assert.deepEqual(r.credit('coingecko:kinesis-silver'), { text: 'Powered by CoinGecko', href: 'https://www.coingecko.com' });
    assert.equal(r.credit('wikidata'), null);
    assert.equal(r.credit('nobody'), null);
});

test('scan: a new client for a source nobody has read fails the service\'s own test', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-rights-'));
    fs.mkdirSync(path.join(root, 'server/clients'), { recursive: true });
    fs.writeFileSync(path.join(root, 'server/clients/ok.js'), "fetch('https://data.sec.gov/x'); fetch('https://openvibe.network/y');\n");
    fs.writeFileSync(path.join(root, 'server/clients/new.js'), "// https://docs.newdata.example/start\nconst BASE = 'https://api.newdata.example/v1';\n");
    const ignore = [/(^|\.)openvibe\./];
    assert.deepEqual(r.scan({ root, dirs: ['server/clients'], ignore }), [
        { host: 'docs.newdata.example', file: path.join('server/clients', 'new.js'), line: 1 },
        { host: 'api.newdata.example', file: path.join('server/clients', 'new.js'), line: 2 }]);
    fs.rmSync(path.join(root, 'server/clients/new.js'));
    assert.deepEqual(r.scan({ root, dirs: ['server/clients'], ignore }), []);
    assert.throws(() => r.scan({ root, dirs: ['server/gone'] }), /does not exist/, 'a moved folder is not a pass');
    fs.rmSync(root, { recursive: true, force: true });
});

test('publicAggregate: aggregates only, small counts hidden, opt-outs excluded', () => {
    const ev = (group, who, n = 1) => Array.from({ length: n }, () => ({ group, who }));
    const rows = [
        ...ev('blog', 'a'), ...ev('blog', 'b'), ...ev('blog', 'c'), ...ev('blog', 'd'), ...ev('blog', 'c'),
        ...ev('video', 'a'), ...ev('video', 'b'), ...ev('video', 'c'), ...ev('video', 'd'), ...ev('video', 'e'),
        ...ev('chat', 'z', 9)];
    const opts = { groupOf: (x) => x.group, subjectOf: (x) => x.who };
    assert.deepEqual(r.publicAggregate(rows, opts), [{ group: 'video', people: 5, events: 5 }],
        'only the five-person group is public: four people, and one person nine times, are too small');
    assert.ok(!JSON.stringify(r.publicAggregate(rows, opts)).includes('"a"'), 'no per-person row survives into a public answer');
    assert.deepEqual(r.publicAggregate(rows, { ...opts, optedOut: new Set(['e']) }), [],
        'opting one of the five out drops the group under the floor: it disappears entirely');
    assert.deepEqual(r.publicAggregate(rows, { ...opts, minPeople: 1 }), [{ group: 'video', people: 5, events: 5 }],
        'the floor cannot be talked down');
    assert.deepEqual(r.publicAggregate(rows, { ...opts, minPeople: 6 }), [], 'a stricter floor is honored');
});

test('publicAggregate: anonymous rows count as events, never as people; ungrouped rows are skipped', () => {
    const rows = [
        { group: 'edge', who: 'a' }, { group: 'edge', who: 'b' }, { group: 'edge', who: 'c' },
        { group: 'edge', who: 'd' }, { group: 'edge', who: 'e' },
        { group: 'edge', who: null }, { group: 'edge', who: null },
        { group: null, who: 'a' }];
    const opts = { groupOf: (x) => x.group, subjectOf: (x) => x.who };
    assert.deepEqual(r.publicAggregate(rows, opts), [{ group: 'edge', people: 5, events: 7 }]);
    assert.deepEqual(r.publicAggregate([], opts), []);
    assert.deepEqual(r.publicAggregate(null, opts), []);
});

test('publicAggregate: numeric buckets (hourly summaries) keep their type and value', () => {
    const rows = [];
    for (const hour of [2026122010, 2026122009]) {
        for (const who of ['a', 'b', 'c', 'd', 'e']) rows.push({ hour, who });
    }
    const out = r.publicAggregate(rows, { groupOf: (x) => x.hour, subjectOf: (x) => x.who });
    assert.deepEqual(out.map((g) => g.group), [2026122009, 2026122010], 'buckets come back as the numbers they went in as, in order');
    assert.equal(typeof out[0].group, 'number');
});

test('publicAggregate: boolean buckets (bot/human) keep their type; other key kinds are refused', () => {
    const rows = [];
    for (const bot of [true, false]) for (const who of ['a', 'b', 'c', 'd', 'e']) rows.push({ bot, who });
    const out = r.publicAggregate(rows, { groupOf: (x) => x.bot, subjectOf: (x) => x.who });
    assert.deepEqual(out.map((g) => g.group), [false, true], 'boolean buckets come back as booleans, false first');
    assert.equal(typeof out[0].group, 'boolean');
    assert.throws(
        () => r.publicAggregate([{ k: {}, who: 'a' }], { groupOf: (x) => x.k, subjectOf: (x) => x.who }),
        /string, number or boolean/, 'an object bucket is a programming mistake, not a group to publish');
    assert.throws(
        () => r.publicAggregate([{ k: 10n, who: 'a' }], { groupOf: (x) => x.k, subjectOf: (x) => x.who }),
        /string, number or boolean/);
});

test('hideSmallCounts: pre-aggregated public numbers pass only at or above the floor', () => {
    const groups = [{ group: 'a', people: 4, events: 40 }, { group: 'b', people: 5, events: 50 }, { group: 'c', people: 9, events: 90 }];
    assert.deepEqual(r.hideSmallCounts(groups).map((g) => g.group), ['b', 'c']);
    assert.deepEqual(r.hideSmallCounts(groups, { minPeople: 1 }).map((g) => g.group), ['b', 'c'], 'the floor cannot be talked down');
    assert.deepEqual(r.hideSmallCounts(groups, { minPeople: 10 }), []);
    assert.deepEqual(r.hideSmallCounts(null), []);
    assert.deepEqual(r.hideSmallCounts([{ group: 'x', n: 3 }, { group: 'y', n: 7 }], { peopleOf: (g) => g.n }).map((g) => g.group), ['y']);
});

test('publicAggregate: a person is a stable, nonblank ID string; objects, blanks and numbers are refused', () => {
    const five = ['a', 'b', 'c', 'd'].map((who) => ({ group: 'blog', who }));
    const opts = { groupOf: (x) => x.group, subjectOf: (x) => x.who };
    // One opted-out person handed over as several objects: by identity they were five people and the group published.
    const person = () => ({ id: 'e' });
    const asObjects = [...five, { group: 'blog', who: person() }, { group: 'blog', who: person() }];
    assert.throws(() => r.publicAggregate(asObjects, { ...opts, optedOut: [person()] }), /stable, nonblank person ID/,
        'an object is not a person ID: it would count one person twice and slip past their opt-out');
    assert.throws(() => r.publicAggregate(asObjects, opts), /stable, nonblank person ID/);
    for (const bad of ['', '   ', ' e', 'e ', 5, true, Symbol('e')]) {
        assert.throws(() => r.publicAggregate([{ group: 'blog', who: bad }], opts), /stable, nonblank person ID/, String(typeof bad === 'symbol' ? 'symbol' : JSON.stringify(bad)));
    }
    for (const bad of [{ id: 'e' }, '', ' e', 5]) {
        assert.throws(() => r.publicAggregate(five, { ...opts, optedOut: [bad] }), /optedOut entry must be a stable/,
            'an opt-out that could never match a subject is a mistake, not a silent publish');
    }
    const withE = [...five, { group: 'blog', who: 'e' }, { group: 'blog', who: 'e' }];
    assert.deepEqual(r.publicAggregate(withE, opts), [{ group: 'blog', people: 5, events: 6 }]);
    assert.deepEqual(r.publicAggregate(withE, { ...opts, optedOut: ['e'] }), [], 'the same person as an ID string is excluded wherever they appear');
    assert.deepEqual(r.publicAggregate(withE, { ...opts, optedOut: (who) => who === 'e' }), []);
    assert.deepEqual(r.publicAggregate([...withE, { group: 'blog', who: undefined }], opts), [{ group: 'blog', people: 5, events: 7 }],
        'null and undefined stay anonymous rows');
});

test('docs: public people are counted by the stable account, never by the daily-rotating visitor hash', () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'data-rights.md'), 'utf8');
    const m = /subjectOf: \(e\) => e\.(\w+)/.exec(doc);
    assert.ok(m, 'the documented example names its subject');
    // One signed-in person seen on five days: the analytics visitor hash is new each day, the account is not.
    const events = ['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'].map((day, i) => ({
        time: `${day}T10:00:00Z`, site: 'blog.openvibe.network', visitor: `${i}`.repeat(64), account: 'usr_01JF0000000000000000000000',
    }));
    const byField = (field) => r.publicAggregate(events, { groupOf: (e) => e.site, subjectOf: (e) => e[field] });
    assert.ok(Object.hasOwn(events[0], m[1]), `the documented subject (${m[1]}) is a field analytics events carry, not a guess`);
    assert.equal(byField('visitor').length, 1, 'by visitor hash, one person over five days passes the floor as five people');
    assert.deepEqual(byField(m[1]), [], `the documented subject (${m[1]}) keeps one person one person across days`);
});

test('publicAggregate and hideSmallCounts: NaN and Infinity are refused, never published as null or passed', () => {
    const people = ['a', 'b', 'c', 'd', 'e'];
    for (const bad of [NaN, Infinity, -Infinity]) {
        const rows = people.map((who) => ({ hour: bad, who }));
        assert.throws(() => r.publicAggregate(rows, { groupOf: (x) => x.hour, subjectOf: (x) => x.who }), /finite number/,
            `${bad} as a bucket would serialize as null`);
    }
    for (const bad of [Infinity, -Infinity, NaN, 'Infinity', 'many', '', undefined, null, {}]) {
        assert.throws(() => r.hideSmallCounts([{ group: 'a', people: bad }]), /people count must be a finite number/, String(bad));
    }
    assert.throws(() => r.hideSmallCounts([{ group: 'a', n: Infinity }], { peopleOf: (g) => g.n }), /finite number/);
    assert.deepEqual(r.hideSmallCounts([{ group: 'a', people: '7' }, { group: 'b', people: 5n }, { group: 'c', people: '4' }]).map((g) => g.group),
        ['a', 'b'], 'a COUNT as Postgres returns it (a string or a bigint) is still a count');
});

test('official US public release records require reviewed rights and attribution', () => {
    for (const [id, hosts, credit] of [
        ['bls-economic-releases', ['www.bls.gov'], 'Source: U.S. Bureau of Labor Statistics'],
        ['dol-weekly-claims', ['www.dol.gov', 'oui.doleta.gov'], 'Source: U.S. Department of Labor'],
    ]) {
        assert.deepEqual(r.sourceOf(id).hosts, hosts);
        for (const use of ['store', 'show', 'pass_on']) assert.equal(r.may(id, use), true, `${id}: ${use}`);
        assert.equal(r.may(id, 'sell'), false);
        assert.equal(r.credit(id).text, credit);
    }
    assert.equal(r.may('unreviewed-release-feed', 'store'), false);
    assert.equal(r.may('unreviewed-release-feed', 'pass_on'), false);
});
