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
