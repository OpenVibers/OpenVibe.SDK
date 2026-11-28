'use strict';
/**
 * openvibe-sdk/insights: one way in to the network's numbers (plan §4 "one way in for everyone", §V.1 Insights).
 *
 *   const insights = createInsightsClient(client);
 *   const { totals } = await insights.metrics.query({ days: 7 });              // Report: how many, since when
 *   const traffic = await insights.metrics.query({ metric: 'traffic', days: 1 }); // people apart from bots
 *   const { board } = await insights.ratings.get('chat.arena');                  // Compare: which one is better
 *   const offers = await insights.offers.find('qwen/qwen3-coder');               // Exchange: who serves it, at what price
 *
 * Every call is a public read (no token is sent): Report answers "how many, how fast, since when", Compare (the judge
 * of record, Bench's ratings) "which one, for me, now", and Exchange the price and the offers that serve a model. Each
 * answer is the service's own document, passed through as it came; a number a service does not have is left out,
 * never a zero.
 */
const REPORT_URL = 'https://openvibe.report';
const COMPARE_URL = 'https://openvibe.compare';
const EXCHANGE_URL = 'https://api.openvibe.exchange';
/** Report's windows, in days. */
const DAYS = Object.freeze([1, 7, 30, 90]);
/** Report's documents: the network's totals by day, and traffic with people apart from bots (Report /traffic). */
const METRICS = Object.freeze({ stats: '/api/v1/stats', traffic: '/api/v1/traffic' });
const KIND_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const MODEL_RE = /^[a-z0-9][a-z0-9._:-]*(\/[a-z0-9][a-z0-9._:-]*)*$/;

function createInsightsClient(client, { reportUrl = REPORT_URL, compareUrl = COMPARE_URL, exchangeUrl = EXCHANGE_URL } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('openvibe-sdk/insights: createInsightsClient(client) needs an openvibe-sdk client');
    const get = (service, baseUrl, path, query, signal) => client.json({ service, baseUrl, path, query: query || undefined, signal, auth: false });

    return {
        metrics: {
            /** Report's numbers for the last `days` (1, 7, 30 or 90): metric 'stats' (the default) or 'traffic'. */
            query({ metric = 'stats', days = 7, signal } = {}) {
                const path = METRICS[metric];
                if (!path) throw new TypeError(`openvibe-sdk/insights: metric is one of ${Object.keys(METRICS).join(', ')}`);
                if (!DAYS.includes(Number(days))) throw new TypeError(`openvibe-sdk/insights: days is one of ${DAYS.join(', ')}`);
                return get('report', reportUrl, path, { days: Number(days) }, signal);
            },
        },
        ratings: {
            /** The kinds Compare rates (chat.arena, code, …), each with its judge and metrics. */
            kinds({ signal } = {}) { return get('compare', compareUrl, '/api/v1/kinds', null, signal); },
            /** One kind's board (bench.ratings@1): rows rated by the judge of record; below the minimum games, withheld. */
            get(kind, { category, signal } = {}) {
                const k = String(kind == null ? '' : kind);
                if (!KIND_RE.test(k)) throw new TypeError('openvibe-sdk/insights: ratings.get(kind) takes a kind id such as chat.arena');
                return get('compare', compareUrl, `/api/v1/ratings/${encodeURIComponent(k)}`, category ? { category: String(category) } : null, signal);
            },
        },
        offers: {
            /** The offers that serve one model on Exchange (its catalog document: providers, prices, measured speed). */
            find(model, { signal } = {}) {
                const slug = String(model == null ? '' : model).trim().toLowerCase();
                if (!MODEL_RE.test(slug)) throw new TypeError('openvibe-sdk/insights: offers.find(model) takes a model id such as qwen/qwen3-coder');
                return get('exchange', exchangeUrl, `/api/v1/exchange/models/${slug.split('/').map(encodeURIComponent).join('/')}`, null, signal);
            },
        },
    };
}

module.exports = { createInsightsClient, DAYS, METRICS, REPORT_URL, COMPARE_URL, EXCHANGE_URL };
