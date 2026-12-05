'use strict';
/**
 * openvibe-sdk/trade — OpenVibe.Trade for apps: instruments with their sourced observations and filings, the sources'
 * freshness, prices (stocks at each day's close, coins, gold and silver) and their history, insiders and the trades and
 * signals in their SEC filings, investment funds' 13F holdings, Congress's stock trades (House and Senate), in-game
 * economies, news, and the paper-portfolio leaderboard (all public); and, for the person who authorized the app, their
 * watchlists and alert rules. Routes at https://openvibe.trade/api/v1; tokens for audience openvibe.trade. An app acts
 * only for its on_behalf_of person. Trade states what sources said, with times; it gives no advice and trades nothing.
 *
 *   const { data } = await trade.congress.trades({ chamber: 'senate', side: 'P', limit: 20 });
 *   const person = await trade.people.get('1214156');                                 // an insider by SEC CIK
 *   const { data: up } = await trade.quotes.list({ kind: 'equity', sort: 'gainers' });
 *   const fund = await trade.funds.get('1067983');                                   // a 13F filer by CIK
 *
 *   const trade = createTradeClient(createClient({ tokenProvider }));
 *   const { instrument } = await trade.instruments.resolve('AAPL');                  // CIK, ticker, exact name
 *   const obs = await trade.instruments.observations('AAPL', { metric: 'price', limit: 30 });
 *   const { watchlist } = await trade.watchlists.create({ name: 'Robots' });
 *   await trade.watchlists.add(watchlist.id, 'AAPL');
 *   await trade.alerts.create({ symbol: 'AAPL', kind: 'filing_type', form_types: ['8-K'] });
 *
 * Capabilities (public since openvibe-contracts 0.208.0): trade.instrument.resolve, trade.watchlist.create, .read,
 * .update and .delete, trade.alert.create, .read and .delete. A person's watchlists and alerts are theirs alone
 * (another person's is 404). Creating a watchlist or an alert is never retried on its own. Alerts are delivered as
 * trade.alert.triggered events, never by email.
 */
const enc = encodeURIComponent;
const ALERT_KINDS = ['threshold', 'filing_type', 'new_document'];
const QUOTE_KINDS = ['crypto', 'commodity', 'equity', 'fund', 'index', 'currency'];
const SIGNAL_KINDS = ['big_sale', 'stake_sold', 'first_sale', 'cluster_selling', 'own_money_buy'];
const RANGES = ['1d', '7d', '30d', '1y', 'all'];
const oneOf = (v, list, what) => {
    if (v != null && !list.includes(v)) throw new TypeError(`trade: ${what} is one of ${list.join(', ')}`);
    return v;
};
const cik = (v) => {
    if (!/^\d{1,10}$/.test(String(v == null ? '' : v))) throw new TypeError('trade: an SEC CIK (digits)');
    return String(v);
};

function createTradeClient(client, { baseUrl } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createTradeClient: pass an openvibe-sdk/core client');
    const at = { service: 'trade', baseUrl, audience: 'openvibe.trade' };
    const call = (opts) => client.json({ ...at, ...opts });
    const sym = (s) => {
        if (!s || typeof s !== 'string') throw new TypeError("trade: an instrument's symbol");
        return enc(s);
    };
    const list = (id, rest = '') => {
        if (!id || typeof id !== 'string') throw new TypeError("trade: a watchlist's id");
        return `/api/v1/watchlists/${enc(id)}${rest}`;
    };

    return {
        instruments: {
            /** A ticker, SEC CIK or exact company name → the instrument (several name matches are "ambiguous"). */
            resolve: (q, { kind, signal } = {}) => call({ path: '/api/v1/instruments/resolve', query: { q, kind }, signal }),
            list: ({ limit, offset, signal } = {}) => call({ path: '/api/v1/instruments', query: { limit, offset }, signal }),
            get: (symbol, { signal } = {}) => call({ path: `/api/v1/instruments/${sym(symbol)}`, signal }),
            /** History with freshness, for one metric or all. */
            observations: (symbol, { metric, before, limit, signal } = {}) => call({ path: `/api/v1/instruments/${sym(symbol)}/observations`, query: { metric, before, limit }, signal }),
            documents: (symbol, { limit, offset, signal } = {}) => call({ path: `/api/v1/instruments/${sym(symbol)}/documents`, query: { limit, offset }, signal }),
        },
        /** Every source and how fresh it is. */
        sources: ({ signal } = {}) => call({ path: '/api/v1/sources', signal }),
        quotes: {
            /** The latest prices of a kind (equity: each day's close, the most traded first); sort gainers or losers. */
            list: ({ kind, sort, limit, signal } = {}) => call({ path: '/api/v1/quotes', query: { kind: oneOf(kind, QUOTE_KINDS, 'kind'), sort: oneOf(sort, ['gainers', 'losers'], 'sort'), limit }, signal }),
            get: (symbol, { signal } = {}) => call({ path: `/api/v1/quotes/${sym(symbol)}`, signal }),
            history: (symbol, { range, signal } = {}) => call({ path: `/api/v1/history/${sym(symbol)}`, query: { range: oneOf(range, RANGES, 'range') }, signal }),
        },
        people: {
            /** Insiders and executives by name. */
            find: (q, { limit, signal } = {}) => {
                if (!q || typeof q !== 'string') throw new TypeError('trade.people.find: a name');
                return call({ path: '/api/v1/people', query: { q, limit }, signal });
            },
            /** A person by SEC CIK: roles, holdings with their value, their automatic portfolio, signals, every row. */
            get: (id, { signal } = {}) => call({ path: `/api/v1/people/${cik(id)}`, signal }),
            /** Who sold (or bought) the most in the last days. */
            movers: ({ side, days, limit, signal } = {}) => call({ path: '/api/v1/people/movers', query: { side: oneOf(side, ['sales', 'buys'], 'side'), days, limit }, signal }),
        },
        /** Insider purchases and sales on the market, newest first; page with next_before. */
        insiders: ({ side, symbol, min_usd: minUsd, before, limit, signal } = {}) => call({ path: '/api/v1/insiders', query: { side: oneOf(side, ['sales', 'buys', 'all'], 'side'), symbol, min_usd: minUsd, before, limit }, signal }),
        /** Signals read from the filings (big sales, stakes sold, first sales, clusters, buys with their own money). */
        signals: ({ kind, before, limit, signal } = {}) => {
            const kinds = kind == null ? null : (Array.isArray(kind) ? kind : [kind]).map((k) => oneOf(k, SIGNAL_KINDS, 'kind'));
            return call({ path: '/api/v1/signals', query: { kind: kinds ? kinds.join(',') : undefined, before, limit }, signal });
        },
        news: ({ limit, signal } = {}) => call({ path: '/api/v1/news', query: { limit }, signal }),
        funds: {
            list: ({ signal } = {}) => call({ path: '/api/v1/funds', signal }),
            /** A fund by SEC CIK: its 13F holdings and what changed. */
            get: (id, { signal } = {}) => call({ path: `/api/v1/funds/${cik(id)}`, signal }),
            /** The funds holding a ticker. */
            holders: (symbol, { signal } = {}) => call({ path: `/api/v1/holders/${sym(symbol)}`, signal }),
        },
        congress: {
            /** Members' reported trades (STOCK Act), newest first; by ticker, member, side (P or S) or chamber. */
            trades: ({ symbol, member, side, chamber, sort, limit, offset, signal } = {}) => call({ path: '/api/v1/congress/trades', query: { symbol, member, side: oneOf(side, ['P', 'S'], 'side'),
                chamber: oneOf(chamber, ['house', 'senate'], 'chamber'), sort: oneOf(sort, ['traded', 'filed'], 'sort'), limit, offset }, signal }),
            members: ({ days, chamber, signal } = {}) => call({ path: '/api/v1/congress/members', query: { days, chamber: oneOf(chamber, ['house', 'senate'], 'chamber') }, signal }),
            member: (id, { signal } = {}) => call({ path: `/api/v1/congress/members/${enc(String(id))}`, signal }),
            popular: ({ days, signal } = {}) => call({ path: '/api/v1/congress/popular', query: { days }, signal }),
        },
        games: {
            list: ({ signal } = {}) => call({ path: '/api/v1/games', signal }),
            /** A game's market (osrs, hypixel): items by trading, gainers, losers, price or name. */
            items: (game, { sort, q, limit, offset, signal } = {}) => call({ path: `/api/v1/games/${enc(String(game))}`, query: { sort, q, limit, offset }, signal }),
            item: (game, id, { range, signal } = {}) => call({ path: `/api/v1/games/${enc(String(game))}/${enc(String(id))}`, query: { range }, signal }),
        },
        portfolios: {
            /** Paper portfolios their owners chose to show, by return (paper money). */
            leaderboard: ({ limit, signal } = {}) => call({ path: '/api/v1/portfolios/leaderboard', query: { limit }, signal }),
            get: (id, { signal } = {}) => call({ path: `/api/v1/portfolios/${enc(String(id))}`, signal }),
        },
        watchlists: {
            list: ({ signal } = {}) => call({ path: '/api/v1/watchlists', signal }),
            get: (id, { signal } = {}) => call({ path: list(id), signal }),
            create: ({ name } = {}, { signal } = {}) => {
                if (!name || typeof name !== 'string') throw new TypeError('trade.watchlists.create: a name');
                return call({ method: 'POST', path: '/api/v1/watchlists', json: { name }, idempotencyKey: false, signal });
            },
            rename: (id, name, { signal } = {}) => call({ method: 'PATCH', path: list(id), json: { name }, idempotent: true, signal }),
            add: (id, symbol, { signal } = {}) => call({ method: 'PUT', path: list(id, `/items/${sym(symbol)}`), signal }),
            removeItem: (id, symbol, { signal } = {}) => call({ method: 'DELETE', path: list(id, `/items/${sym(symbol)}`), signal }),
            remove: (id, { signal } = {}) => call({ method: 'DELETE', path: list(id), signal }),
        },
        alerts: {
            list: ({ signal } = {}) => call({ path: '/api/v1/alerts', signal }),
            deliveries: ({ limit, signal } = {}) => call({ path: '/api/v1/alerts/deliveries', query: { limit }, signal }),
            /** threshold (metric, operator, threshold, unit), filing_type (form_types) or new_document, for a symbol. */
            create: (rule, { signal } = {}) => {
                if (!rule || !rule.symbol || !ALERT_KINDS.includes(rule.kind)) throw new TypeError(`trade.alerts.create: a symbol and kind (${ALERT_KINDS.join(', ')})`);
                return call({ method: 'POST', path: '/api/v1/alerts', json: rule, idempotencyKey: false, signal });
            },
            remove: (id, { signal } = {}) => call({ method: 'DELETE', path: `/api/v1/alerts/${enc(String(id))}`, signal }),
        },
    };
}

module.exports = { createTradeClient };
