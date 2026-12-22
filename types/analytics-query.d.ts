// openvibe-sdk/analytics-query: the analytics query API (plan-analytics-1219.md, module 7).
// Aggregates only: counts and rates, never a person; a count under five is null in the answer.
export interface CallOptions { signal?: AbortSignal }
export type AnalyticsQueryMetric = 'events' | 'views' | 'visitors' | 'sessions' | 'errors' | 'bytes' | 'duration_ms';
export type AnalyticsQueryDimension = 'site' | 'route' | 'method' | 'status' | 'kind' | 'client' | 'device' | 'referrer' | 'utm' | 'country' | 'day' | 'hour';
export type AnalyticsQueryFilterOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'not_in' | 'contains' | 'starts_with';
/** The size of one bucket: an hour or a day. The week and the month are not buckets the answer carries yet. */
export type AnalyticsQueryGranularity = 'hour' | 'day';
export type AnalyticsQueryCompare = 'none' | 'previous_period' | 'previous_year';
/**
 * A counted measure, or null when the answer hides it (a count under five, and a zero with it). A published
 * count is a whole number of five or more.
 */
export type AnalyticsQueryCount = number | null;
export interface AnalyticsQueryFilter {
    field: AnalyticsQueryDimension;
    op: AnalyticsQueryFilterOp;
    /**
     * in and not_in take a list of 1-50 values; the other operators take one value. A value is at most
     * 300 characters - characters, not UTF-16 code units, so a name of emoji is as long as it looks.
     */
    value: string | string[];
}
export interface AnalyticsQueryRange {
    /**
     * A day (YYYY-MM-DD) or a UTC moment; from is not after to, and a day as the end covers that whole day.
     * A moment is a real one: an hour of 24 and a day that does not exist (2026-02-30) are refused. The two
     * ends are compared at the full precision the contract accepts, so a range that is reversed only in the
     * fraction of a second is still reversed.
     */
    from: string;
    to: string;
    granularity: AnalyticsQueryGranularity;
}
export interface AnalyticsQueryOptions extends CallOptions {
    metrics: AnalyticsQueryMetric[];
    dimensions?: AnalyticsQueryDimension[];
    filters?: AnalyticsQueryFilter[];
    range: AnalyticsQueryRange;
    compare?: AnalyticsQueryCompare;
    /**
     * UTC or an IANA zone like Europe/Berlin: a day starts where the reader's day starts. The spelling is the
     * contract's - a zone with a place in it (Europe/Berlin), a place with more than one part
     * (America/Indiana/Indianapolis), a dash in the name (America/Port-au-Prince) and the one-name zones the
     * platform still knows (Japan, EST). The zone has to be one the platform knows - a zone nobody has is
     * refused before the request.
     */
    timezone?: string;
    limit?: number;
    /** The page cursor of the last answer: at most 300 characters (characters, not UTF-16 code units). */
    cursor?: string;
}
export type AnalyticsQueryKind = 'page' | 'api' | 'asset' | 'websocket' | 'feed' | 'beacon';
export type AnalyticsQueryClient = 'browser' | 'link' | 'android' | 'cli' | 'api_key' | 'agent' | 'bot' | 'unknown';
export type AnalyticsQueryDevice = 'desktop' | 'mobile' | 'tablet' | 'other' | 'unknown';
/**
 * What a row is grouped by. Every dimension has the shape, the range and the length the contract gives it,
 * and never a person: an answer that carries a person's subject id is refused, and so is a value outside
 * its own rule.
 */
export interface AnalyticsQueryBucketKey {
    /** The day the row covers (YYYY-MM-DD): a real day. */
    day?: string;
    /** The hour the row covers (YYYY-MM-DDTHH:MM:SSZ): a real day, and an hour, minute and second that exist. */
    hour?: string;
    /** The site the counts are from, by its own id (live, chat, media-hub): lower-case words and dashes. */
    site?: string;
    /** The route template, as the store keeps it: a path, and nothing when the request had no template. */
    route?: string | null;
    /** The HTTP method, as the store keeps it: the name of a method, in capitals. */
    method?: string;
    /** The status code: an integer from 100 to 599. */
    status?: number;
    /** What the request was. */
    kind?: AnalyticsQueryKind;
    /** The class of the caller. */
    client?: AnalyticsQueryClient;
    /** The class of the device. */
    device?: AnalyticsQueryDevice;
    /** The host the visit came from, and nothing when the visit came from nowhere. */
    referrer?: string | null;
    /** The campaign the visit came with, and nothing when the visit came with none. */
    utm?: string | null;
    /** The country the edge saw, and nothing when the edge did not say. */
    country?: string | null;
}
export interface AnalyticsQueryBucket {
    key: AnalyticsQueryBucketKey;
    values: Partial<Record<AnalyticsQueryMetric, AnalyticsQueryCount>>;
}
export interface AnalyticsQueryTotals {
    events?: AnalyticsQueryCount; views?: AnalyticsQueryCount; visitors?: AnalyticsQueryCount; sessions?: AnalyticsQueryCount;
    errors?: AnalyticsQueryCount; bytes?: AnalyticsQueryCount; duration_ms?: AnalyticsQueryCount;
}
export interface AnalyticsQueryResult {
    buckets: AnalyticsQueryBucket[];
    totals: AnalyticsQueryTotals;
    /** The compared period. Its fields may be left out, but they are never null. */
    compare?: { totals?: AnalyticsQueryTotals; buckets?: AnalyticsQueryBucket[] };
    /** The next page's cursor: at most 300 characters. It may be left out, but it is never null. */
    next_cursor?: string;
    /** Whether the answer carries the first rows only. It may be left out, but it is never null. */
    truncated?: boolean;
    /** When the answer was drawn: a UTC moment. It may be left out, but it is never null. */
    generated_at?: string;
    /**
     * The period of the answer that is still running: an hour or a day. The answer carries the periods that
     * are over, so the running one is named here and never carried. It may be left out, but it is never null.
     */
    in_progress?: 'day' | 'hour';
}
export function createAnalyticsQueryClient(
    client: { json(opts: Record<string, unknown>): Promise<any> },
    options?: { baseUrl?: string },
): { query(options: AnalyticsQueryOptions): Promise<AnalyticsQueryResult> };
