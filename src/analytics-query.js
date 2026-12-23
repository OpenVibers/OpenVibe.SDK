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
 * address - and a count under five comes back null: a count that is published is a whole number of five or more. Every name, operator, window, zone and page size is checked
 * before the request, and the answer is checked against the contract, so a nonsense query never reaches the network
 * and an answer that carries a person never reaches the caller.
 */
const { OpenVibeError } = require('./core/errors');

const METRICS = new Set(['events', 'views', 'visitors', 'sessions', 'errors', 'bytes', 'duration_ms']);
const DIMENSIONS = new Set(['site', 'route', 'method', 'status', 'kind', 'client', 'device', 'referrer', 'utm', 'country', 'day', 'hour']);
const OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains', 'starts_with']);
const LIST_OPS = new Set(['in', 'not_in']);
// The size of one bucket: an hour or a day. The week and the month are not buckets the answer carries yet -
// the engine refuses them - so a query that asks for one is refused here too.
const GRANULARITIES = new Set(['hour', 'day']);
const COMPARES = new Set(['none', 'previous_period', 'previous_year']);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
// The spelling of a zone is the contract's: UTC, a zone with a place in it (Europe/Berlin), a place with more
// than one part (America/Indiana/Indianapolis), a dash in the name (America/Port-au-Prince) and the one-name
// zones the platform still knows (Japan, EST). Whether the platform knows the zone is a separate question, and
// isZone() asks it.
const ZONE = /^(UTC|[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*)$/;
// A person's canonical subject: an answer that carries one carries a person, not an aggregate.
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// The fields the answer declares, and the fields a bucket and a compared period declare.
const ANSWER_FIELDS = new Set(['buckets', 'totals', 'compare', 'next_cursor', 'truncated', 'generated_at', 'in_progress']);
const COMPARE_FIELDS = new Set(['totals', 'buckets']);
const BUCKET_FIELDS = new Set(['key', 'values']);
// The period of one bucket: an hour or a day. The running period of an answer is named by one of them.
const PERIODS = new Set(['day', 'hour']);
// The classes the contract gives the kind, the client and the device.
const KINDS = new Set(['page', 'api', 'asset', 'websocket', 'feed', 'beacon']);
const CLIENTS = new Set(['browser', 'link', 'android', 'cli', 'api_key', 'agent', 'bot', 'unknown']);
const DEVICES = new Set(['desktop', 'mobile', 'tablet', 'other', 'unknown']);
// The canonical labels the store keeps (the answer contract, analytics-query-result@1): the site by its own id,
// the route template as a path, the method in capitals, the host the visit came from, the campaign word and the
// two-letter country. A label outside its own rule is not a label the answer carries.
const SITE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ROUTE = /^\/[A-Za-z0-9_:/.*{}@+-]{0,199}$/;
const METHOD = /^[A-Z][A-Z-]{0,19}$/;
const REFERRER = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const UTM = /^[a-zA-Z0-9][a-zA-Z0-9_+-]{0,99}$/;
const COUNTRY = /^[A-Z]{2}$/;
const MAX_LIMIT = 1000;
// The rows an answer carries: a thousand at most - in the rows of the period and in the rows of the period it
// is compared with.
const MAX_ROWS = 1000;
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

/** Whether a string is a real calendar day: 2026-02-30 is not one. */
function isDay(value) {
    if (typeof value !== 'string' || !DAY.test(value)) return false;
    const ms = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** Whether a string is the hour a row covers: a real day, and an hour, a minute and a second that exist. */
function isHour(value) {
    if (typeof value !== 'string' || !HOUR.test(value)) return false;
    const at = value.indexOf('T');
    if (!isDay(value.slice(0, at))) return false;
    const [hh, mm, ss] = value.slice(at + 1, -1).split(':').map(Number);
    return hh <= 23 && mm <= 59 && ss <= 59;
}

/** A string of at most so many characters (characters, not UTF-16 code units). */
function shortString(value, max) {
    return typeof value === 'string' && chars(value) <= max;
}

/**
 * The shape, the range and the length the contract gives each dimension of a row's key. A dimension that is
 * outside its own rule is not a row the contract has.
 */
const DIMENSION_RULES = {
    day: (v) => isDay(v),
    hour: (v) => isHour(v),
    site: (v) => typeof v === 'string' && SITE.test(v),
    // The label of a thing that was not there: no route template, no host, no campaign, no country.
    route: (v) => v === null || (typeof v === 'string' && ROUTE.test(v)),
    method: (v) => typeof v === 'string' && METHOD.test(v),
    status: (v) => Number.isInteger(v) && v >= 100 && v <= 599,
    kind: (v) => KINDS.has(v),
    client: (v) => CLIENTS.has(v),
    device: (v) => DEVICES.has(v),
    referrer: (v) => v === null || (typeof v === 'string' && REFERRER.test(v)),
    utm: (v) => v === null || (typeof v === 'string' && UTM.test(v)),
    country: (v) => v === null || (typeof v === 'string' && COUNTRY.test(v)),
};

/** Whether the answer carries a field at all: an absent field and a field that is null are two different things. */
function carries(answer, field) {
    return Object.prototype.hasOwnProperty.call(answer, field);
}

/**
 * A day or a UTC moment, as the moment it names, at the precision it was written: the whole seconds and the
 * fraction of a second. A day is that day's start, and as the end of a range it is the end of that day's last
 * second - so a window that ends on a day covers that whole day, every fraction of that second included, and
 * the next midnight is not in it.
 */
function instant(value, what, endOfDay) {
    if (typeof value !== 'string') throw invalid(`${what} must be a day (YYYY-MM-DD) or a UTC moment`);
    if (DAY.test(value)) {
        const ms = Date.parse(`${value}T${endOfDay ? '23:59:59' : '00:00:00'}Z`);
        if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) throw invalid(`${what} is not a day: ${value}`);
        return { seconds: ms, frac: endOfDay ? '999' : '000', endOfDay: !!endOfDay };
    }
    if (MOMENT.test(value)) {
        // A moment that names a day that does not exist (2026-02-30T10:00:00Z) or an hour of 24 parses to
        // another moment, so the parsed moment has to be the one that was written.
        if (!isMoment(value)) throw invalid(`${what} is not a moment: ${value}`);
        // The fraction of a second is kept as it was written: the millisecond a moment is rounded to is not the
        // precision the contract accepts.
        const dot = value.indexOf('.');
        // The moment is written with its own Z: the whole second is read from it without that Z, and the Z is
        // put back once. A second Z is not a moment at all, and a moment that does not parse compares with
        // nothing - a reversed window went out, and an end that was a whole second lost the tail the other
        // end was written at.
        const whole = dot === -1 ? value.slice(0, -1) : value.slice(0, dot);
        return {
            seconds: Date.parse(whole + 'Z'),
            frac: dot === -1 ? '000' : value.slice(dot + 1, -1),
            endOfDay: false,
        };
    }
    throw invalid(`${what} must be a day (YYYY-MM-DD) or a UTC moment: ${value}`);
}

/** Whether one moment is after another, compared at the precision both were written. */
function after(a, b) {
    if (a.seconds !== b.seconds) return a.seconds > b.seconds;
    // The end of a day is the end of that day's last second: a moment in that second is inside the day whatever
    // its tail is, and the next midnight (a second later) is not.
    if (a.endOfDay) return !b.endOfDay;
    if (b.endOfDay) return false;
    const width = Math.max(a.frac.length, b.frac.length);
    return a.frac.padEnd(width, '0') > b.frac.padEnd(width, '0');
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
    if (after(instant(from, 'range.from', false), instant(to, 'range.to', true))) throw invalid('range.from is after range.to');
    return { from, to, granularity };
}

/**
 * The measures of a row or of the totals: a known measure, and a count or null. A published count is a whole
 * number of five or more - the answer hides a count under five, and a zero with it - so a count that is
 * published is never a fraction and never a small number.
 */
function measures(values, what) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw badAnswer(`${what} is not an object`);
    for (const [name, value] of Object.entries(values)) {
        if (!METRICS.has(name)) throw badAnswer(`${what} names an unknown measure: ${name}`);
        if (value !== null && !(Number.isInteger(value) && value >= 5)) throw badAnswer(`${what} carries a count that is not a whole number of five or more: ${name}`);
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
        // A person's subject id is a person, not an aggregate.
        if (typeof value === 'string' && SUBJECT.test(value)) throw badAnswer(`a bucket carries a person: ${name}`);
        // Every dimension has its own shape, its own range and its own length in the contract, and a value
        // outside that rule is not a row the contract has.
        if (!DIMENSION_RULES[name](value)) throw badAnswer(`a bucket carries a dimension that is not the shape the contract names: ${name}`);
    }
    measures(bucket.values, 'a bucket carries no values');
    return bucket;
}

/**
 * The rows of an answer: a list of buckets, and a thousand of them at most - in the rows of the period and in
 * the rows of the period it is compared with. Every row is held to the contract's shape.
 */
function rowsOf(rows, what) {
    if (!Array.isArray(rows)) throw badAnswer(what + ' are not a list');
    if (rows.length > MAX_ROWS) throw badAnswer(what + ' are more than ' + MAX_ROWS);
    for (const bucket of rows) bucketOf(bucket);
    return rows;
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
                rowsOf(answer.buckets, 'the rows');
                measures(answer.totals, 'the answer carries no totals');
                // The optional fields may be left out, but they are never null: a field that is there has to
                // carry what the contract says it carries.
                if (carries(answer, 'compare')) {
                    if (!answer.compare || typeof answer.compare !== 'object' || Array.isArray(answer.compare)) throw badAnswer('the compared period is not an object');
                    for (const field of Object.keys(answer.compare)) if (!COMPARE_FIELDS.has(field)) throw badAnswer(`the compared period carries an unknown field: ${field}`);
                    if (carries(answer.compare, 'totals')) measures(answer.compare.totals, 'the compared totals');
                    if (carries(answer.compare, 'buckets')) rowsOf(answer.compare.buckets, 'the compared rows');
                }
                if (carries(answer, 'next_cursor') && (typeof answer.next_cursor !== 'string' || chars(answer.next_cursor) > MAX_CURSOR)) throw badAnswer('the next cursor is not a short string');
                if (carries(answer, 'truncated') && typeof answer.truncated !== 'boolean') throw badAnswer('truncated is not a boolean');
                if (carries(answer, 'generated_at') && !isMoment(answer.generated_at)) throw badAnswer('generated_at is not a UTC moment');
                // The period that is still running is named, never carried, and never null: a period the answer
                // does not name is over.
                if (carries(answer, 'in_progress') && !PERIODS.has(answer.in_progress)) throw badAnswer('the running period is not a period the answer carries');
                return answer;
            });
        },
    };
}

module.exports = { createAnalyticsQueryClient };
