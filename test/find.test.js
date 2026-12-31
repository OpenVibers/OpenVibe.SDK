'use strict';
// OpenVibe Find in the SDK: exchange.find posts to OpenVibe.AI's /v1/find once (it is charged, so never retried) and
// checks the request first; openvibe-sdk/find reads the answer (150 pairs confirmed, the page that says 30 kept beside
// it) and fakes it for tests (a photo of nothing names nothing, and the photo's bytes are never kept). The browser
// bundle has the same module.
const assert = require('node:assert/strict');
const { createExchangeClient, ExchangeError } = require('../src/exchange');
const find = require('../src/find');
const sdk = require('../index');
const http = require('node:http');

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

(async () => {
    // 1. exchange.find: one POST to /v1/find with the request as given, and the profiles list.
    const calls = [];
    let status = 200;
    const fetchImpl = async (url, init) => {
        calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization });
        if (String(url).endsWith('/v1/find/profiles')) return json(200, { data: [{ id: 'shoe_release', fields: [] }], types: ['text'] });
        if (status !== 200) return json(status, { detail: 'busy' });
        return json(200, { ...find.FIND_FIXTURES.sonicTimberland, receipt: { engine: 'find', profile: 'shoe_release', cost_usd: 0.012 } });
    };
    const input = { url: 'https://www.instagram.com/p/example/', q: 'limited to 150 pairs?', profile: 'shoe_release', region: 'JP' };

    // Find is off until it is given an origin: the Exchange's ingress (api.openvibe.exchange) answers 404 for /v1/find
    // today, so a client made with the defaults refuses and sends nothing, rather than a request that cannot land.
    const plain = createExchangeClient({ developerKey: 'test-key', maxRetries: 3, retryBaseMs: 0, fetchImpl });
    await assert.rejects(plain.find(input), (err) => err instanceof TypeError && /findUrl/.test(err.message));
    await assert.rejects(plain.find.profiles(), (err) => err instanceof TypeError && /findUrl/.test(err.message));
    assert.equal(calls.length, 0, 'nothing is sent to an ingress that does not serve /v1/find');
    assert.throws(() => createExchangeClient({ developerKey: 'test-key', findUrl: 'ftp://find.example', fetchImpl }), /findUrl is an http\(s\) origin/);
    // findUrl is a bare origin: the client adds /v1/find, so a path would call /v1/v1/find; a query, fragment or
    // credentials would be sent with every paid request. Each is refused when the client is made.
    for (const bad of ['https://find.example/v1', 'https://find.example/v1/', 'https://find.example/api', 'https://find.example/?x=1', 'https://find.example/?',
        'https://find.example#v1', 'https://user:pass@find.example', 'find.example', 'javascript:alert(1)', '']) {
        assert.throws(() => createExchangeClient({ developerKey: 'test-key', findUrl: bad, fetchImpl }), /findUrl is an http\(s\) origin/, bad);
    }
    for (const [given, url] of [['https://find.example', 'https://find.example/v1/find'], ['https://FIND.example:8443//', null], ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080/v1/find']]) {
        if (url == null) { assert.throws(() => createExchangeClient({ developerKey: 'test-key', findUrl: given, fetchImpl }), /findUrl/, given); continue; }
        calls.length = 0;
        await createExchangeClient({ developerKey: 'test-key', findUrl: given, fetchImpl }).find({ q: 'boot' });
        assert.equal(calls[0].url, url, `one /v1, at the origin given: ${given}`);
    }
    calls.length = 0;

    const exchange = createExchangeClient({ developerKey: 'test-key', findUrl: 'https://find.example.test/', maxRetries: 3, retryBaseMs: 0, fetchImpl });
    const answer = await exchange.find(input);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'https://find.example.test/v1/find', 'the call goes to the origin given, not the Exchange\'s default');
    assert.deepEqual(calls[0].body, input);
    assert.equal(calls[0].auth, 'Bearer test-key');
    assert.equal(answer.receipt.engine, 'find');
    const profiles = await exchange.find.profiles();
    assert.equal(profiles.data[0].id, 'shoe_release');
    assert.equal(calls[1].method, 'GET');
    assert.equal(calls[1].url, 'https://find.example.test/v1/find/profiles');

    // A busy server is not asked again: a find is charged what ran.
    status = 503;
    calls.length = 0;
    await assert.rejects(exchange.find({ q: 'sonic timberland boot' }), (err) => err instanceof ExchangeError && err.status === 503);
    assert.equal(calls.length, 1, 'a find is never retried');
    status = 200;

    // A paid find never advises a replay when its outcome is uncertain, and never follows a redirect (which would send
    // the paid request again, elsewhere). Every case below is one request and an ExchangeError with retryable: false.
    const paidCalls = [];
    let reply;
    const paidFetch = async (url, init) => {
        paidCalls.push({ url: String(url), method: init.method, redirect: init.redirect, body: init.body });
        const out = await reply(url, init);
        // A fetch that follows redirects (the default) sends the request again to Location; 'manual' hands back the 3xx.
        if (out.status >= 300 && out.status < 400 && init.redirect !== 'manual' && init.redirect !== 'error') {
            return paidFetch(new URL(out.headers.get('location'), url).toString(), init);
        }
        return out;
    };
    const paid = createExchangeClient({ developerKey: 'test-key', findUrl: 'https://find.example.test', maxRetries: 3, retryBaseMs: 0, fetchImpl: paidFetch });
    const okAnswer = () => json(200, { things: [], sources: [], gaps: ['x'], receipt: { engine: 'find', profile: 'any', cost_usd: 0.012 } });
    const redirectTo = (status, location) => () => new Response(null, { status, headers: { location } });
    const uncertain = [
        ['a 500', () => json(500, { detail: 'boom' }), 500],
        ['a 502 from the gateway', () => json(502, { detail: 'bad gateway' }), 502],
        ['a 503', () => json(503, { detail: 'busy' }), 503],
        ['a 504', () => json(504, { detail: 'timeout' }), 504],
        ['no answer (the network)', () => { throw new TypeError('socket hang up'); }, null],
        ['a 307 redirect', redirectTo(307, 'https://elsewhere.example/v1/find'), 307],
        ['a 308 redirect', redirectTo(308, '/v2/find'), 308],
        ['a 302 redirect', redirectTo(302, 'https://elsewhere.example/'), 302],
        ['an opaque redirect (a browser)', () => Object.defineProperty(new Response(null, { status: 200 }), 'type', { value: 'opaqueredirect' }), null],
        ['a success that is not JSON', () => new Response('<html>ok</html>', { status: 200 }), 200],
        ['a success of JSON null', () => json(200, null), 200],
        ['a success with no things', () => json(200, { answer: 'a boot' }), 200],
        ['a success that is a list', () => json(200, [{ things: [] }]), 200],
        // Things alone is not an answer: a site reads answer.gaps and answer.receipt.cost_usd, which the server always sends.
        ['a success with things only', () => json(200, { things: [] }), 200],
        ['a success with no receipt', () => json(200, { things: [], sources: [], gaps: [] }), 200],
        ['a success whose receipt has no cost', () => json(200, { things: [], sources: [], gaps: [], receipt: { engine: 'find' } }), 200],
        ['a success whose cost is text', () => json(200, { things: [], sources: [], gaps: [], receipt: { engine: 'find', profile: 'any', cost_usd: '0.012' } }), 200],
        // The receipt is Find's own and names its profile, as the server always writes it: a page reads receipt.profile.
        ['a success whose receipt has only a cost', () => json(200, { things: [], sources: [], gaps: [], receipt: { cost_usd: 0 } }), 200],
        ['a success whose receipt is another engine\'s', () => json(200, { things: [], sources: [], gaps: [], receipt: { engine: 'search', profile: 'any', cost_usd: 0 } }), 200],
        ['a success whose receipt has no profile', () => json(200, { things: [], sources: [], gaps: [], receipt: { engine: 'find', cost_usd: 0 } }), 200],
        ['a success whose receipt has an empty profile', () => json(200, { things: [], sources: [], gaps: [], receipt: { engine: 'find', profile: ' ', cost_usd: 0 } }), 200],
        ['a success whose profile is no text', () => json(200, { things: [], sources: [], gaps: [], receipt: { engine: 'find', profile: 7, cost_usd: 0 } }), 200],
        // Entries that are not whole: a page reads things[0].name and each fact's pages without looking first.
        ...[['a thing that is null', { things: [null] }], ['a thing without a name', { things: [{ facts: [] }] }], ['a thing without facts', { things: [{ name: 'Boot' }] }],
            ['a fact without its pages', { things: [{ name: 'Boot', facts: [{ field: 'pairs', value: 150, status: 'confirmed' }] }] }],
            ['a source without an address', { sources: [{ n: 1 }] }], ['a gap that is no sentence', { gaps: [null] }]]
            .map(([what, part]) => [`a success with ${what}`, () => json(200, { things: [], sources: [], gaps: [], receipt: { engine: 'find', profile: 'any', cost_usd: 0 }, ...part }), 200]),
        ['a success with gaps that are not a list', () => json(200, { things: [], sources: [], gaps: 'none', receipt: { engine: 'find', profile: 'any', cost_usd: 0 } }), 200],
    ];
    for (const [what, answerWith, wantStatus] of uncertain) {
        paidCalls.length = 0;
        reply = answerWith;
        await assert.rejects(paid.find({ q: 'sonic timberland boot' }), (err) => {
            assert.ok(err instanceof ExchangeError, `${what}: an ExchangeError, not ${err && err.name}`);
            assert.equal(err.retryable, false, `${what}: a paid find with an uncertain outcome is not retryable`);
            assert.equal(err.status, wantStatus, what);
            return true;
        }, what);
        assert.equal(paidCalls.length, 1, `${what}: sent once, never again and never to a redirect's Location`);
        assert.equal(paidCalls[0].redirect, 'manual', `${what}: the paid request does not follow redirects`);
    }
    // An abort is uncertain too: the request may have landed.
    reply = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    const ac = new AbortController();
    const aborted = paid.find({ q: 'boot' }, { signal: ac.signal });
    ac.abort();
    await assert.rejects(aborted, (err) => err instanceof ExchangeError && err.retryable === false);
    // A 429 or a 401 is a refusal before anything ran: it says retryable (later, by the caller), and is still sent once.
    for (const code of [429, 401]) {
        paidCalls.length = 0;
        reply = () => json(code, { detail: 'no' });
        await assert.rejects(paid.find({ q: 'boot' }), (err) => err instanceof ExchangeError && err.status === code && err.retryable === true);
        assert.equal(paidCalls.length, 1);
    }
    // A slow find is waited for: OpenVibe.AI answers a find within 150 s (FIND_TIME_MS) with what it found by then, and
    // charges what ran. Hanging up at the client's 60 s default would leave a charged find with no answer. The clock is
    // the client's own timers, fired by hand: no real waiting.
    const timed = (callIt) => {
        const timers = [];
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (fn, ms) => { const t = { fn, ms, unref() { return t; } }; timers.push(t); return t; };
        let promise;
        try { promise = callIt(); } finally { global.setTimeout = realSetTimeout; }
        return { promise, timers, run: (upTo) => timers.filter((t) => t.ms <= upTo).forEach((t) => t.fn()) };
    };
    let answerNow = null;
    reply = (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
        answerNow = () => resolve(okAnswer());
    });
    for (const late of [60000, 150000, 169999]) {
        paidCalls.length = 0;
        const slow = timed(() => paid.find({ q: 'sonic timberland boot', depth: 'deep' }));
        assert.equal(slow.timers.length, 1, 'one deadline for the paid call');
        slow.run(late);
        answerNow();
        assert.deepEqual((await slow.promise).gaps, ['x'], `a find that answers after ${late} ms is waited for`);
        assert.equal(paidCalls.length, 1);
    }
    // At 170 s the client hangs up, once, and says the outcome is uncertain.
    paidCalls.length = 0;
    const stuck = timed(() => paid.find({ q: 'boot' }));
    stuck.run(170000);
    await assert.rejects(stuck.promise, (err) => err instanceof ExchangeError && err.retryable === false, 'at 170 s the client hangs up');
    assert.equal(paidCalls.length, 1, 'a find that timed out is not sent again');
    // Two finds at once each keep their own wait.
    paidCalls.length = 0;
    const answers = [];
    reply = (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
        answers.push(() => resolve(okAnswer()));
    });
    const both = timed(() => [paid.find({ q: 'boot' }), paid.find({ q: 'sonic' })]);
    assert.deepEqual(both.timers.map((t) => t.ms), [170000, 170000]);
    both.run(169999);
    answers.forEach((go) => go());
    assert.equal((await Promise.all(both.promise)).length, 2, 'two finds at once both answer');
    assert.equal(paidCalls.length, 2);
    // A client given a longer timeout keeps it for a find; the free profiles list keeps the client's own timeout.
    reply = (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
        answerNow = () => resolve(okAnswer());
    });
    const patient = createExchangeClient({ developerKey: 'test-key', findUrl: 'https://find.example', timeoutMs: 300000, fetchImpl: paidFetch });
    const longer = timed(() => patient.find({ q: 'boot' }));
    assert.equal(longer.timers[0].ms, 300000, 'a longer client timeout is kept');
    longer.run(299999);
    answerNow();
    assert.deepEqual((await longer.promise).gaps, ['x']);
    const noRetry = createExchangeClient({ developerKey: 'test-key', findUrl: 'https://find.example', maxRetries: 0, fetchImpl: paidFetch });
    const list = timed(() => noRetry.find.profiles());
    assert.equal(list.timers[0].ms, 60000, 'the profiles list keeps the client timeout');
    list.run(60000);
    await assert.rejects(list.promise, (err) => err instanceof ExchangeError);
    // A limit that is no number is refused before anything is sent: JSON would write it as null, which is no limit.
    paidCalls.length = 0;
    reply = okAnswer;
    for (const bad of [{ max_cost_usd: NaN }, { max_cost_usd: Infinity }, { max_cost_usd: 0 }, { max_cost_usd: '0.05' }, { sources: NaN }, { agree: Number('two') }, { max_things: -Infinity }]) {
        await assert.rejects(paid.find({ q: 'boot', ...bad }), TypeError, JSON.stringify(Object.keys(bad)));
    }
    assert.equal(paidCalls.length, 0, 'nothing was sent');
    const whole = { ...JSON.parse(JSON.stringify(find.FIND_FIXTURES.sonicTimberland)), receipt: { engine: 'find', profile: 'shoe_release', cost_usd: 0.01 } };
    reply = () => json(200, whole);
    const wholeAnswer = await paid.find({ q: 'boot', max_cost_usd: 0.05 });
    assert.equal(wholeAnswer.things[0].facts.length, whole.things[0].facts.length, 'a whole answer passes as it is');
    assert.equal(wholeAnswer.receipt.profile.toUpperCase(), 'SHOE_RELEASE', 'an accepted answer\'s receipt names its profile');
    // The limit that was checked is the limit sent. JSON writes only own enumerable fields and calls toJSON, so a cap a
    // class getter or a hidden field gives would be dropped (a find with no limit), and a getter could say one thing to the
    // check and another to JSON. The request is copied once, as read, and that copy is what is checked and sent.
    class Ask { get q() { return 'boot'; } get max_cost_usd() { return 0.05; } }
    let reads = 0;
    const flipping = { q: 'boot', get max_cost_usd() { reads++; return reads === 1 ? 0.05 : 100; } };
    const hidden = Object.defineProperty({ q: 'boot' }, 'max_cost_usd', { value: 0.05, enumerable: false });
    const inherited = Object.assign(Object.create({ max_cost_usd: 0.05 }), { q: 'boot' });
    for (const [what, ask] of [['a class with getters', new Ask()], ['a getter that changes', flipping], ['a hidden field', hidden], ['an inherited field', inherited]]) {
        paidCalls.length = 0;
        await paid.find(ask);
        assert.equal(paidCalls.length, 1, what);
        assert.deepEqual(JSON.parse(paidCalls[0].body), { q: 'boot', max_cost_usd: 0.05 }, `${what}: the checked cap is in the body sent`);
    }
    assert.equal(reads, 1, 'a getter is read once');
    // A class getter that gives a bad cap is refused like a plain one; a toJSON (which would rewrite the body) is refused.
    paidCalls.length = 0;
    class Unlimited { get q() { return 'boot'; } get max_cost_usd() { return NaN; } }
    await assert.rejects(paid.find(new Unlimited()), TypeError, 'a getter giving NaN');
    await assert.rejects(paid.find({ q: 'boot', max_cost_usd: 0.05, toJSON: () => ({ q: 'boot' }) }), TypeError, 'a toJSON that drops the cap');
    await assert.rejects(paid.find({ q: 'boot', image: Object.create({ url: 'https://img.example/a.jpg' }) }), TypeError, 'an image with only inherited fields');
    assert.equal(paidCalls.length, 0, 'nothing was sent');
    // An own __proto__ key (JSON.parse of a forwarded body or form makes one) would become the copy's prototype: the check
    // would read its cap or url, and JSON would send the request without them (a paid find with no limit). Refused, unsent.
    const protoAsks = [['a cap under __proto__', '{"q":"boot","__proto__":{"max_cost_usd":0.05}}'], ['a url under __proto__', '{"__proto__":{"url":"https://shop.example/boot"}}'],
        ['an image with __proto__ beside its url', '{"q":"boot","image":{"url":"https://img.example/a.jpg","__proto__":{"data_url":"data:,"}}}']];
    for (const [what, raw] of protoAsks) {
        await assert.rejects(paid.find(JSON.parse(raw)), (err) => err instanceof TypeError && /__proto__ is not a field/.test(err.message), what);
        assert.throws(() => find.checkFindInput(JSON.parse(raw)), /__proto__ is not a field/, what);
        await assert.rejects(find.createFindFake().find(JSON.parse(raw)), /__proto__ is not a field/, `the fake: ${what}`);
    }
    assert.equal(paidCalls.length, 0, 'a request with an own __proto__ key is never sent');
    // A redirect from any fetch is the paid redirect error, even when its body's cancel throws or returns no promise: a
    // bare TypeError here would read as "refused, nothing sent", and a caller would send the paid request again.
    for (const [what, cancel] of [['a cancel that returns nothing', () => undefined], ['a cancel that throws', () => { throw new Error('no'); }]]) {
        paidCalls.length = 0;
        reply = () => ({ ok: false, status: 307, type: 'basic', headers: new Headers({ location: '/elsewhere' }), body: { cancel }, json: async () => null });
        await assert.rejects(paid.find({ q: 'boot' }), (err) => {
            assert.ok(err instanceof ExchangeError, `${what}: an ExchangeError, not ${err && err.name}`);
            assert.equal(err.code, 'redirect', what);
            assert.equal(err.retryable, false, what);
            return true;
        }, what);
        assert.equal(paidCalls.length, 1, `${what}: sent once`);
    }
    const plainCopy = find.checkFindInput(new Ask());
    assert.equal(Object.getPrototypeOf(plainCopy), Object.prototype, 'checkFindInput gives the plain request that is sent');
    assert.deepEqual(plainCopy, { q: 'boot', max_cost_usd: 0.05 });
    // The fake checks and records the same copy.
    const askFake = find.createFindFake();
    await askFake.find(new Ask());
    assert.deepEqual(askFake.calls, [{ q: 'boot', max_cost_usd: 0.05 }]);
    paidCalls.length = 0;
    reply = okAnswer;
    assert.deepEqual((await paid.find({ q: 'boot' })).gaps, ['x'], 'a well-formed answer still comes back');
    assert.equal(paidCalls.length, 1);
    // A photo's seen is read too (seen.words.join(), seen.name.trim()): a part of it that is not what FindSeen says is a
    // malformed answer, not one typed as an answer. What OpenVibe.AI sends for a photo it named, or for a plain wall, passes.
    const bundled = (await import('../browser/openvibe-sdk.mjs')).find;
    const esmFind = await import('../esm/find.mjs');
    const withSeen = (seen) => ({ things: [], seen, sources: [], gaps: [], receipt: { engine: 'find', profile: 'any', cost_usd: 0.004 } });
    for (const [what, seen] of [['words as a number', { recognised: true, name: 'Boot', words: 4 }], ['a word that is not words', { recognised: true, words: ['SONIC', 7] }],
        ['a name that is a number', { recognised: true, name: 4 }], ['kind as a list', { recognised: false, kind: ['shoe'] }], ['maker as an object', { recognised: true, maker: {} }],
        ['why as a number', { recognised: false, why: 0 }], ['confidence as a number', { recognised: true, confidence: 1 }], ['recognised missing', { name: 'Boot', words: [] }],
        ['recognised as a word', { recognised: 'yes' }], ['seen as a list', [{ recognised: true }]], ['seen as null', null], ['seen as words', 'a boot']]) {
        assert.equal(find.isFindAnswer(withSeen(seen)), false, what);
        assert.equal(bundled.isFindAnswer(withSeen(seen)), false, `the bundle: ${what}`);
        assert.equal(esmFind.isFindAnswer(withSeen(seen)), false, `the ESM entry: ${what}`);
        paidCalls.length = 0;
        reply = () => json(200, withSeen(seen));
        await assert.rejects(paid.find({ image: { url: 'https://img.example/a.jpg' } }), (err) => err instanceof ExchangeError && err.code === 'malformed_response' && err.retryable === false, `exchange.find: ${what}`);
        assert.equal(paidCalls.length, 1, `${what}: sent once`);
    }
    for (const [what, seen] of [['a photo it named', { recognised: true, name: 'Timberland 6-Inch Boot', kind: 'shoe', maker: 'Timberland', words: ['SONIC', 'TIMBERLAND'], confidence: 'high', why: null }],
        ['a plain wall', { recognised: false, name: null, kind: null, maker: null, words: [], confidence: 'low', why: 'a plain wall' }], ['the fake\'s', { recognised: false }]]) {
        assert.equal(find.isFindAnswer(withSeen(seen)), true, what);
        reply = () => json(200, withSeen(seen));
        assert.deepEqual((await paid.find({ image: { url: 'https://img.example/a.jpg' } })).seen, seen, what);
    }
    // What the receipt says was left out (AI server/search/find.js: things_dropped, facts_dropped, left out when 0) is a
    // count a page shows ("2 more were left out"): an answer from before the server counted has none and passes; one that
    // is not a whole number is a malformed answer, in every entry, and exchange.find says so once, never as "none dropped".
    const withReceipt = (extra) => ({ things: [], sources: [], gaps: ['x'], receipt: { engine: 'find', profile: 'any', cost_usd: 0.004, ...extra } });
    for (const [what, extra] of [['things_dropped as words', { things_dropped: '2' }], ['things_dropped below 0', { things_dropped: -1 }],
        ['things_dropped as a fraction', { things_dropped: 1.5 }], ['things_dropped as null', { things_dropped: null }], ['things_dropped as true', { things_dropped: true }],
        ['facts_dropped as words', { facts_dropped: 'three' }], ['facts_dropped below 0', { facts_dropped: -2 }], ['facts_dropped as an object', { facts_dropped: {} }]]) {
        assert.equal(find.isFindAnswer(withReceipt(extra)), false, what);
        assert.equal(bundled.isFindAnswer(withReceipt(extra)), false, `the bundle: ${what}`);
        assert.equal(esmFind.isFindAnswer(withReceipt(extra)), false, `the ESM entry: ${what}`);
        paidCalls.length = 0;
        reply = () => json(200, withReceipt(extra));
        await assert.rejects(paid.find({ q: 'boot' }), (err) => err instanceof ExchangeError && err.code === 'malformed_response' && err.retryable === false, `exchange.find: ${what}`);
        assert.equal(paidCalls.length, 1, `${what}: sent once`);
    }
    for (const [what, extra] of [['none counted (before the server counted, or 0 left out)', {}], ['two things and three facts left out', { things_dropped: 2, facts_dropped: 3 }],
        ['a 0 sent anyway', { things_dropped: 0, facts_dropped: 0 }]]) {
        assert.equal(find.isFindAnswer(withReceipt(extra)), true, what);
        assert.equal(bundled.isFindAnswer(withReceipt(extra)), true, `the bundle: ${what}`);
        reply = () => json(200, withReceipt(extra));
        assert.equal((await paid.find({ q: 'boot' })).receipt.things_dropped, extra.things_dropped, what);
    }
    reply = okAnswer;
    // The profiles list (a free GET) is checked the same way: a malformed success is an error, not null.
    reply = () => new Response('not json', { status: 200 });
    await assert.rejects(paid.find.profiles(), (err) => err instanceof ExchangeError && err.code === 'malformed_response');
    reply = () => json(200, { types: [] });
    await assert.rejects(paid.find.profiles(), (err) => err instanceof ExchangeError && err.code === 'malformed_response');
    reply = () => json(200, { data: [] });
    await assert.rejects(paid.find.profiles(), (err) => err instanceof ExchangeError && err.code === 'malformed_response', 'a list with no types is not the profiles');
    // Other calls keep their rules: a free search's 503 is still worth retrying.
    assert.equal(new ExchangeError('busy', { status: 503 }).retryable, true);
    assert.equal(new ExchangeError('gone').retryable, true);

    // The same with Node's own fetch and a real server: a 307 is answered once, its Location is never asked.
    const hits = [];
    const server = http.createServer((req, res) => {
        hits.push(`${req.method} ${req.url}`);
        if (req.url === '/v1/find') { res.writeHead(307, { location: '/elsewhere/v1/find' }); res.end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ things: [], sources: [], gaps: [], receipt: { engine: 'find', profile: 'any', cost_usd: 0.5 } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const real = createExchangeClient({ developerKey: 'test-key', findUrl: `http://127.0.0.1:${server.address().port}`, maxRetries: 3, retryBaseMs: 0 });
        await assert.rejects(real.find({ q: 'boot' }), (err) => err instanceof ExchangeError && err.status === 307 && err.retryable === false);
        assert.deepEqual(hits, ['POST /v1/find'], 'the paid request was sent once and not replayed to the redirect');
    } finally {
        server.close();
    }

    // A request with nothing to go by, or a malformed photo, is refused before anything is sent.
    calls.length = 0;
    for (const bad of [{}, { profile: 'shoe_release' }, { q: '' }, { q: '   ' }, { q: 5 }, { url: 'https://x.example/', q: 5 }, { q: 'x'.repeat(501) }, { image: { url: 'a', data_url: 'b' } }, { image: 'data:image/png;base64,AA' }, { q: 'x', stream: true }, null]) {
        await assert.rejects(exchange.find(bad), TypeError, JSON.stringify(bad));
    }
    assert.equal(calls.length, 0, 'nothing was sent for a bad request');
    // fields or a schema, never both: the server answers 400 to both (find.js fieldsOf), so the client and the fake refuse
    // before anything is sent. Either one alone, or a null beside the other (the server reads null as not given), is sent.
    const schema = { type: 'object', properties: { brand: { type: 'string', 'x-owner': true }, was: { type: 'string', format: 'money', 'x-earlier': true } } };
    const fieldsAndSchema = { q: 'boot', fields: ['brand', { name: 'was', type: 'money', earlier: true }], schema };
    await assert.rejects(exchange.find(fieldsAndSchema), (err) => err instanceof TypeError && /fields or schema, not both/.test(err.message));
    await assert.rejects(exchange.find({ ...fieldsAndSchema, fields: [] }), /fields or schema, not both/, 'an empty fields list is still fields');
    await assert.rejects(find.createFindFake().find(fieldsAndSchema), /fields or schema, not both/, 'the fake refuses it as the server does');
    assert.throws(() => bundled.checkFindInput(fieldsAndSchema), /fields or schema, not both/, 'the bundle too');
    assert.equal(calls.length, 0, 'nothing was sent for fields and a schema');
    for (const one of [{ q: 'boot', schema }, { q: 'boot', fields: fieldsAndSchema.fields }, { q: 'boot', fields: null, schema }, { q: 'boot', fields: fieldsAndSchema.fields, schema: null }]) {
        calls.length = 0;
        await exchange.find(one);
        assert.equal(calls.length, 1, JSON.stringify(one));
        assert.deepEqual(calls[0].body, JSON.parse(JSON.stringify(one)), 'the marks (owner, earlier, x-owner, x-earlier) are sent as given');
    }
    calls.length = 0;
    // An empty hint beside a link or a photo is a request the server takes (a form's empty hint box): it is sent as given.
    for (const good of [{ image: { url: 'https://img.example/boot.jpg' }, q: '' }, { url: 'https://shop.example/boot', q: '' }, { url: 'https://shop.example/boot', q: '  ' }]) {
        calls.length = 0;
        await exchange.find(good);
        assert.equal(calls.length, 1, JSON.stringify(good));
        assert.deepEqual(calls[0].body, good);
        assert.deepEqual(find.checkFindInput(good), good);
    }
    calls.length = 0;

    // 2. Reading the answer: the boot from real pages.
    assert.equal(find.recognised(answer), true);
    const boot = answer.things[0];
    assert.equal(find.confirmedValue(boot, 'pairs'), 150, 'the maker and a second site say 150');
    assert.deepEqual(find.disagreements(boot), [{ field: 'pairs', value: 150, status: 'confirmed', others: [{ value: 30, status: 'reported', sources: [3] }] }]);
    assert.equal(answer.sources[2].url, 'https://www.soleretriever.com/', 'the page that says 30 stays visible');
    assert.equal(find.factText(find.factOf(boot, 'price').value), 'JPY 39,600');
    assert.equal(find.factText(1500), '1,500');
    // A price is shown with every decimal it has: USD 0.125 is never 0.13, nor 0.1234 shown as 0.123.
    assert.equal(find.factText({ amount: 0.125, currency: 'USD' }), 'USD 0.125');
    assert.equal(find.factText({ amount: 1234.5678, currency: 'EUR' }), 'EUR 1,234.5678');
    assert.equal(find.factText({ amount: 0.0000001, currency: 'USD' }), 'USD 0.0000001');
    // However small, a nonzero amount is never shown as 0: every digit the number has, never e-notation.
    assert.equal(find.factText({ amount: 1e-21, currency: 'USD' }), 'USD 0.000000000000000000001');
    assert.equal(find.factText({ amount: 1.5e-25, currency: 'USD' }), 'USD 0.00000000000000000000000015');
    assert.equal(find.factText({ amount: 0.1 + 0.2, currency: 'USD' }), 'USD 0.30000000000000004');
    const tiniest = find.factText({ amount: 5e-324, currency: 'USD' });
    assert.match(tiniest, /^USD 0\.0{323}5$/, 'the smallest double is not zero');
    assert.equal(find.factText({ amount: -0.000000000000000000000125, currency: 'USD' }), 'USD -0.000000000000000000000125');
    assert.equal(find.factText({ amount: 1e21, currency: 'JPY' }), 'JPY 1,000,000,000,000,000,000,000');
    assert.equal(find.factText({ amount: 0, currency: 'USD' }), 'USD 0');
    assert.equal(find.factText(-0), '0');
    assert.equal(find.factText({ amount: 1234.0000000000000000001, currency: 'EUR' }, 'de'), 'EUR 1.234');
    assert.equal(find.factText({ amount: 1234.5e-25, currency: 'EUR' }, 'de'), 'EUR 0,00000000000000000000012345');
    assert.equal(find.factText({ amount: 12, currency: null }), '12');
    // A locale's digits are used on both sides of the point, never Arabic-Indic before it and ASCII after.
    assert.equal(find.factText({ amount: 1234.25, currency: 'USD' }, 'ar-EG'), `USD ${(1234.25).toLocaleString('ar-EG')}`);
    assert.equal(find.factText(0.125, 'th-TH-u-nu-thai'), (0.125).toLocaleString('th-TH-u-nu-thai'));
    assert.equal(find.factText({ amount: 1e-21, currency: 'USD' }, 'fa'), `USD ۰٫${'۰'.repeat(20)}۱`);
    assert.equal(find.factText(1.25, 'en-u-nu-mathbold'), (1.25).toLocaleString('en-u-nu-mathbold'));
    assert.equal(find.factText(0.1234), '0.1234');
    assert.equal(find.factText(null), '');
    assert.equal(find.factOf(boot, 'style_code'), null);
    assert.equal(find.confirmedValue({ facts: [{ field: 'pairs', value: 30, status: 'reported', sources: [3] }] }, 'pairs'), null, 'a reported value is not confirmed');
    assert.equal(find.recognised({ things: [], gaps: ['x'] }), false);
    assert.equal(find.recognised(null), false);

    // 3. The fake: the boot by its words, nothing for a photo it has no fixture for, and no photo kept.
    const fake = find.createFindFake();
    assert.equal(find.recognised(await find.createFindFake().find({ url: 'https://www.timberland.co.jp/sonic', q: '' })), true, 'the fake takes an empty hint too');
    const byWords = await fake.find({ q: 'Sonic x Timberland 6-inch', profile: 'shoe_release' });
    assert.equal(find.confirmedValue(byWords.things[0], 'pairs'), 150);
    assert.deepEqual(byWords.receipt, { engine: 'find', profile: 'shoe_release', cost_usd: 0, fake: true });
    byWords.things[0].facts.length = 0;
    const again = await fake.find({ url: 'https://www.timberland.co.jp/sonic' });
    assert.ok(again.things[0].facts.length > 0, 'each answer is a fresh copy');
    const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const nothing = await fake.find({ image: { data_url: photo }, profile: 'shoe_release' });
    assert.equal(find.recognised(nothing), false, 'a photo of no shoe names nothing');
    assert.deepEqual(nothing.gaps, ['Nothing in the photo could be named.']);
    assert.deepEqual(nothing.seen, { recognised: false });
    assert.deepEqual((await fake.find({ q: 'a kettle' })).gaps, ['No page said enough about it.']);
    assert.deepEqual(fake.calls[2], { profile: 'shoe_release', image: { given: true } });
    assert.ok(!JSON.stringify(fake.calls).includes('iVBOR'), 'the fake keeps no photo');
    await assert.rejects(fake.find({ profile: 'any' }), TypeError, 'the fake checks requests as the client does');
    const own = find.createFindFake({ answers: { qwen: { things: [{ name: 'Qwen 4', facts: [] }], sources: [], gaps: [] } } });
    assert.equal((await own.find({ q: 'new Qwen model' })).things[0].name, 'Qwen 4');
    assert.equal(find.recognised(await own.find({ q: 'timberland' })), false, 'own answers replace the defaults');
    assert.ok((await fake.profiles()).data.some((p) => p.id === 'shoe_release'));

    // 4. Every entry has it: the package root, the ESM file and the browser bundle.
    assert.equal(sdk.find.createFindFake, find.createFindFake);
    const esm = await import('../esm/find.mjs');
    assert.equal(typeof esm.createFindFake, 'function');
    const browser = await import('../browser/openvibe-sdk.mjs');
    assert.equal(browser.find.confirmedValue(browser.find.FIND_FIXTURES.sonicTimberland.things[0], 'pairs'), 150);
    assert.equal(browser.find.factText({ amount: 0.125, currency: 'USD' }), 'USD 0.125', 'the bundle has the same money text');
    assert.equal(browser.find.factText({ amount: 1e-21, currency: 'USD' }), 'USD 0.000000000000000000001', 'the bundle never shows a tiny amount as 0');
    assert.equal(browser.find.factText({ amount: 1234.25, currency: 'USD' }, 'ar-EG'), `USD ${(1234.25).toLocaleString('ar-EG')}`, 'the bundle writes one kind of digit');
    assert.equal(browser.find.checkFindInput({ url: 'https://shop.example/boot', q: '' }).q, '', 'the bundle takes an empty hint');
    assert.deepEqual(browser.find.checkFindInput(new Ask()), { q: 'boot', max_cost_usd: 0.05 }, 'the bundle sends the cap a getter gives');
    assert.throws(() => browser.find.checkFindInput(JSON.parse(protoAsks[0][1])), /__proto__ is not a field/, 'the bundle refuses an own __proto__ key');
    assert.throws(() => esm.checkFindInput(JSON.parse(protoAsks[0][1])), /__proto__ is not a field/, 'the ESM entry refuses an own __proto__ key');
    assert.equal(browser.find.isFindAnswer({ things: [], sources: [], gaps: [], receipt: { cost_usd: 0 } }), false, 'the bundle wants Find\'s receipt with its profile');
    assert.equal(esm.isFindAnswer({ things: [], sources: [], gaps: [], receipt: { engine: 'find', cost_usd: 0 } }), false, 'the ESM entry too');
    assert.equal(find.isFindAnswer({ things: [], sources: [], gaps: [], receipt: { engine: 'find', profile: 'any', cost_usd: 0 } }), true);

    console.log('find: ok');
})().catch((err) => { console.error(err); process.exit(1); });
