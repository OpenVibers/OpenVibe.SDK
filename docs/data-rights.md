# openvibe-sdk/data-rights

What we may do with other people's data. On 2026-12-04 OpenVibe.Trade began to show 6,100 stock closes from a free plan whose terms
allow personal use only, and gave them out in its API too. Nobody had read the terms, and nothing in the code asked. OpenVibe.Sources
refuses a source without a terms note; a service with a client of its own went around that. This is the same rule for those services.

```js
const rights = require('openvibe-sdk/data-rights');

rights.may('massive', 'show');             // false
rights.only(quotes, 'pass_on');            // the rows our API may give out (row.source)
rights.allowed('show');                    // ids for  split_part(source, ':', 1) = ANY($1)
rights.credit('coingecko');                // { text: 'Powered by CoinGecko', href: 'https://www.coingecko.com' }
rights.keepMs('coingecko');                // a day: older copies are deleted
rights.why('massive', 'show');             // one line with the terms' own words, the page and the date
```

## The four uses

| Use | Means |
|---|---|
| `store` | keep a copy in our database |
| `show` | on our public pages |
| `pass_on` | through our own API, feeds, downloads or tools for agents |
| `sell` | behind a payment, or as part of something paid |

A site that may show a price may often not pass it on: most free plans allow the first with a credit and forbid the second. Some also
limit how long a copy is kept (`keep_hours`).

## Adding a source

1. Open its terms and read them. Not a summary, not a comparison site.
2. Add an entry to `src/data-rights.js`: the hosts, the terms page, today's date, a yes, no or `ask` for each use, and the sentence that
   decides it, word for word.
3. In doubt write `ask`. It counts as no until somebody has a written answer; then the note says who answered and when.
4. If it wants a credit, add its words and link, and show them beside the data.

Until then the service's test fails:

```js
const { scan } = require('openvibe-sdk/data-rights');
assert.deepStrictEqual(scan({ root: path.join(__dirname, '..'), dirs: ['server/clients'], ignore: [/(^|\.)openvibe\./] }), []);
```

## Reading them again

Terms change. `due()` lists entries read more than half a year ago; they keep working, and somebody reads them again and moves the date.

## Numbers the public may see

Analytics answers built for the public follow the review's three rules (2026-12-20): aggregates only, small counts hidden, nothing about a person public. `publicAggregate(rows, { groupOf, subjectOf, optedOut })` turns raw event rows into per-group `{ group, people, events }` numbers: people are counted distinctly, opted-out people are excluded before counting (their events publish nowhere), and a group under `MIN_PUBLIC_PEOPLE` (5) distinct people is omitted entirely — never rounded, never shown smaller. The floor can be raised per call (`minPeople`), never lowered. Rows without a subject (null or undefined) count as events but never as people. For numbers already aggregated by a query or rollup, `hideSmallCounts(groups, { peopleOf })` applies the same floor; a people count that is missing or not a finite number (NaN, Infinity) throws instead of being compared.

A subject is a stable person ID: a nonblank string without surrounding whitespace, the account (`usr_…`). Anything else throws: an object (one person as two objects would count twice and slip past their opt-out), a blank string, a number. Opt-out entries follow the same rule. The analytics `visitor` hash is not a person: it rotates every day, so one person seen on five days would count as five people, and it never matches an opt-out. Count people by `account`; a number that counts visitors must keep each group inside one day (the day in the bucket). A numeric bucket must be finite: NaN and Infinity throw, as they would publish as `null`.

```js
const { publicAggregate } = require('openvibe-sdk/data-rights');
const rows = publicAggregate(events, {
    groupOf: (e) => e.site, subjectOf: (e) => e.account, optedOut: optOutAccounts,
});
```

This is bookkeeping, not legal advice.
