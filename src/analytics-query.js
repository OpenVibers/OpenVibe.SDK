'use strict';

/**
 * openvibe-sdk/analytics-query: the analytics query API (plan-analytics-1219.md, module 7).
 *
 *   const client = createClient({ token });                    // an openvibe-sdk/core client
 *   const analytics = createAnalyticsQueryClient(client);
 *   const answer = await analytics.query({
 *       metrics: ['views', 'visitors'], dimensions: ['day', 'site'],
 *       filters: [{ field: 'kind', op: 'eq', value: 'page' }],
 *       range: { from: '2026-12-01', to: '2026-12-19', granularity: 'day' },
 *       compare: 'previous_period', timezone: 'Europe/Berlin', limit: 100,
 *   });
 *
 * POST /v1/analytics/query on the Network, with the request the analytics-query-request@1 contract names: what is
 * counted, what it is grouped by, the rows that count, the window and the size of one bucket, and the period it is
 * compared with. The answer is the analytics-query-result@1 one: the rows (one per group of the dimensions) and the
 * totals over the window, plus the compared period when one was asked for.
 *
 * The answer carries aggregates only: counts and rates, never a person - no visitor, no session, no account, no
 * address - and a count under five comes back null. Every name, operator, window, zone and page size is checked
 * before the request, and the answer is checked against the contract, so a nonsense query never reaches the network
 * and an answer that carries a person never reaches the caller.
 */
const { OpenVibeError } = require('./core/errors');

const METRICS = new Set(['events', 'views', 'visitors', 'sessions', 'errors', 'bytes', 'duration_ms']);
const DIMENSIONS = new Set(['site', 'route', 'method', 'status', 'kind', 'client', 'device', 'referrer', 'utm', 'country', 'day', 'hour']);
const OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains', 'starts_with']);
const LIST_OPS = new Set(['in', 'not_in']);
const GRANULARITIES = new Set(['hour', 'day', 'week', 'month']);
const COMPARES = new Set(['none', 'previous_period', 'previous_year']);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const ZONE = /^(UTC|[A-Za-z]+\/[A-Za-z_]+)$/;
// A person's canonical subject: an answer that carries one carries a person, not an aggregate.
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// The fields the answer declares, and the fields a bucket and a compared period declare.
const ANSWER_FIELDS = new Set(['buckets', 'totals', 'compare', 'next_cursor', 'truncated', 'generated_at']);
const COMPARE_FIELDS = new Set(['totals', 'buckets']);
const BUCKET_FIELDS = new Set(['key', 'values']);
const MAX_LIMIT = 1000;
const MAX_CURSOR = 300;
const MAX_VALUE = 300;
const MAX_LIST = 50;

function invalid(what) {
    return new TypeError(`openvibe-sdk/analytics-query: ${what}`);
}

function badAnswer(what) {
    return new OpenVibeError({ code: 'sdk.bad_response', message: `openvibe-sdk/analytics-query: ${what}` });
}

/** How many characters a string has: the contract counts characters, not UTF-16 code units. */
function chars(value) {
    return Array.from(String(value)).length;
}

/** Whether a string is a real UTC moment: 24:00:00 and 2026-02-30T10:00:00Z both name another day. */
function isMoment(value) {
    if (typeof value !== 'string' || !MOMENT.test(value)) return false;
    const ms = Date.parse(value);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** Whether a name is a time zone the platform knows: the Intl database is the list. */
function isZone(name) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: name }); return true; } catch { return false; }
}

/**
 * A day or a UTC moment, as the moment it names: 2026-02-30 is not a day. A day is that day's start, and as the end
 * of a range it is that day's end - so a window that ends on a day covers that day.
 */
function instant(value, what, endOfDay) {
    if (typeof value !== 'string') throw invalid(`${what} must be a day (YYYY-MM-DD) or a UTC moment`);
    let ms;
    if (DAY.test(value)) {
        ms = Date.parse(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00'}Z`);
        if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) throw invalid(`${what} is not a day: ${value}`);
    } else if (MOMENT.test(value)) {
        // A moment that names a day that does not exist (2026-02-30T10:00:00Z) or an hour of 24 parses to
        // another moment, so the parsed moment has to be the one that was written.
        if (!isMoment(value)) throw invalid(`${what} is not a moment: ${value}`);
        ms = Date.parse(value);
    } else {
        throw invalid(`${what} must be a day (YYYY-MM-DD) or a UTC moment: ${value}`);
    }
    return ms;
}

/** The names the query asks for: each one known, and none of them twice. */
function names(value, known, what, max, optional) {
    if (!Array.isArray(value) || value.length > max || (!optional && !value.length)) {
        throw invalid(`${what} must be a list of at most ${max}`);
    }
    const out = [];
    for (const name of value) {
        if (typeof name !== 'string' || !known.has(name)) throw invalid(`${what} names an unknown value: ${name}`);
        if (out.includes(name)) throw invalid(`${what} names ${name} twice`);
        out.push(name);
    }
    return out;
}

/** One filter: the field, the operator and the value it is compared with. */
function filterOf(filter) {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw invalid('a filter must be an object');
    const { field, op, value } = filter;
    if (typeof field !== 'string' || !DIMENSIONS.has(field)) throw invalid(`a filter names an unknown field: ${field}`);
    if (typeof op !== 'string' || !OPS.has(op)) throw invalid(`a filter names an unknown op: ${op}`);
    if (LIST_OPS.has(op)) {
        if (!Array.isArray(value) || !value.length || value.length > MAX_LIST) throw invalid(`a filter with ${op} takes a list of 1-${MAX_LIST} values`);
        for (const v of value) if (typeof v !== 'string' || chars(v) > MAX_VALUE) throw invalid(`a filter value is at most ${MAX_VALUE} characters`);
        return { field, op, value: value.slice() };
    }
    if (typeof value !== 'string' || chars(value) > MAX_VALUE) throw invalid(`a filter value is at most ${MAX_VALUE} characters`);
    return { field, op, value };
}

/** The window: a start, an end and the size of one bucket. */
function rangeOf(range) {
    if (!range || typeof range !== 'object' || Array.isArray(range)) throw invalid('range must be an object');
    for (const key of Object.keys(range)) {
        if (key !== 'from' && key !== 'to' && key !== 'granularity') throw invalid(`range carries an unknown key: ${key}`);
    }
    const { from, to, granularity } = range;
    if (typeof granularity !== 'string' || !GRANULARITIES.has(granularity)) throw invalid(`range.granularity is one of ${[...GRANULARITIES].join(', ')}`);
    if (instant(from, 'range.from', false) > instant(to, 'range.to', true)) throw invalid('range.from is after range.to');
    return { from, to, granularity };
}

/** The measures of a row or of the totals: a known measure, and a number or null (a count under five). */
function measures(values, what) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw badAnswer(`${what} is not an object`);
    for (const [name, value] of Object.entries(values)) {
        if (!METRICS.has(name)) throw badAnswer(`${what} names an unknown measure: ${name}`);
        if (value !== null && !(typeof value === 'number' && Number.isFinite(value) && value >= 0)) throw badAnswer(`${what} carries a count that is not a number: ${name}`);
    }
    return values;
}

/** One row: what it is grouped by (never a person) and the measures it carries. */
function bucketOf(bucket) {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) throw badAnswer('a bucket is not an object');
    for (const field of Object.keys(bucket)) if (!BUCKET_FIELDS.has(field)) throw badAnswer(`a bucket carries an unknown field: ${field}`);
    if (!bucket.key || typeof bucket.key !== 'object' || Array.isArray(bucket.key)) throw badAnswer('a bucket carries no key');
    for (const [name, value] of Object.entries(bucket.key)) {
        if (!DIMENSIONS.has(name)) throw badAnswer(`a bucket is grouped by an unknown dimension: ${name}`);
        // What a dimension carries is a name or a number: an object in there is a row the contract does not
        // have, and a person's subject id is a person, not an aggregate.
        if (!(typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))) {
            throw badAnswer(`a bucket carries a dimension that is not a name: ${name}`);
        }
        if (typeof value === 'string' && SUBJECT.test(value)) throw badAnswer(`a bucket carries a person: ${name}`);
    }
    measures(bucket.values, 'a bucket carries no values');
    return bucket;
}

/**
 * The analytics query client: one way to ask the network its own numbers. The core client carries the token and
 * names the Network (its own network service, or the baseUrl given here).
 */
function createAnalyticsQueryClient(client, { baseUrl } = {}) {
    if (!client || typeof client.json !== 'function') throw invalid('createAnalyticsQueryClient: a client with json() is required');

    return {
        /**
         * The counts the query asks for: the rows (one per group of the dimensions) and the totals over the
         * window, and the compared period when the query asked for one. A count under five is null in the answer.
         */
        query(options = {}) {
            if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid('query takes an options object');
            const { metrics, dimensions = [], filters = [], range, compare, timezone, limit, cursor, signal } = options;
            if (!Array.isArray(filters)) throw invalid('filters must be a list');
            const body = {
                metrics: names(metrics, METRICS, 'metrics', 7, false),
                dimensions: names(dimensions, DIMENSIONS, 'dimensions', 4, true),
                filters: filters.map(filterOf),
                range: rangeOf(range),
            };
            if (compare != null) {
                if (!COMPARES.has(compare)) throw invalid(`compare is one of ${[...COMPARES].join(', ')}`);
                body.compare = compare;
            }
            if (timezone != null) {
                if (typeof timezone !== 'string' || !ZONE.test(timezone)) throw invalid('timezone is UTC or a zone like Europe/Berlin');
                if (!isZone(timezone)) throw invalid(`timezone is not a zone: ${timezone}`);
                body.timezone = timezone;
            }
            if (limit != null) {
                if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalid(`limit is 1-${MAX_LIMIT}`);
                body.limit = limit;
            }
            if (cursor != null) {
                if (typeof cursor !== 'string' || !cursor.length || chars(cursor) > MAX_CURSOR) throw invalid(`cursor is at most ${MAX_CURSOR} characters`);
                body.cursor = cursor;
            }
            return client.json({
                service: 'network', baseUrl, audience: 'openvibe.network',
                path: '/v1/analytics/query', method: 'POST', json: body,
                redirect: 'error', idempotent: true, idempotencyKey: false, signal,
            }).then((answer) => {
                if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw badAnswer('the answer is not an object');
                // Only the fields the answer declares: a field nobody declared is a field nobody knows, and the
                // answer carries aggregates only.
                for (const field of Object.keys(answer)) if (!ANSWER_FIELDS.has(field)) throw badAnswer(`the answer carries an unknown field: ${field}`);
                if (!Array.isArray(answer.buckets)) throw badAnswer('the answer carries no buckets');
                for (const bucket of answer.buckets) bucketOf(bucket);
                measures(answer.totals, 'the answer carries no totals');
                if (answer.compare != null) {
                    if (typeof answer.compare !== 'object' || Array.isArray(answer.compare)) throw badAnswer('the compared period is not an object');
                    for (const field of Object.keys(answer.compare)) if (!COMPARE_FIELDS.has(field)) throw badAnswer(`the compared period carries an unknown field: ${field}`);
                    if (answer.compare.totals != null) measures(answer.compare.totals, 'the compared totals');
                    if (answer.compare.buckets != null) {
                        if (!Array.isArray(answer.compare.buckets)) throw badAnswer('the compared buckets are not a list');
                        for (const bucket of answer.compare.buckets) bucketOf(bucket);
                    }
                }
                if (answer.next_cursor != null && (typeof answer.next_cursor !== 'string' || chars(answer.next_cursor) > MAX_CURSOR)) throw badAnswer('the next cursor is not a short string');
                if (answer.truncated != null && typeof answer.truncated !== 'boolean') throw badAnswer('truncated is not a boolean');
                if (answer.generated_at != null && !isMoment(answer.generated_at)) throw badAnswer('generated_at is not a UTC moment');
                return answer;
            });
        },
    };
}

module.exports = { createAnalyticsQueryClient };
