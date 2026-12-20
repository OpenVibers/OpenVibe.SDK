// openvibe-sdk/analytics-query: the analytics query API (plan-analytics-1219.md, module 7).
// Aggregates only: counts and rates, never a person; a count under five is null in the answer.
export interface CallOptions { signal?: AbortSignal }
export type AnalyticsQueryMetric = 'events' | 'views' | 'visitors' | 'sessions' | 'errors' | 'bytes' | 'duration_ms';
export type AnalyticsQueryDimension = 'site' | 'route' | 'method' | 'status' | 'kind' | 'client' | 'device' | 'referrer' | 'utm' | 'country' | 'day' | 'hour';
export type AnalyticsQueryFilterOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'not_in' | 'contains' | 'starts_with';
export type AnalyticsQueryGranularity = 'hour' | 'day' | 'week' | 'month';
export type AnalyticsQueryCompare = 'none' | 'previous_period' | 'previous_year';
/** A counted measure, or null when the answer hides it (a count under five). */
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
     * A moment is a real one: an hour of 24 and a day that does not exist (2026-02-30) are refused.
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
     * UTC or an IANA zone like Europe/Berlin: a day starts where the reader's day starts. The zone has to be
     * one the platform knows - a zone nobody has is refused before the request.
     */
    timezone?: string;
    limit?: number;
    /** The page cursor of the last answer: at most 300 characters (characters, not UTF-16 code units). */
    cursor?: string;
}
export interface AnalyticsQueryBucket {
    /**
     * What the row is grouped by: a name or a number, never a person - an answer that carries a person's
     * subject id is refused, and so is a field the contract does not declare.
     */
    key: Partial<Record<AnalyticsQueryDimension, string | number>>;
    values: Partial<Record<AnalyticsQueryMetric, AnalyticsQueryCount>>;
}
export interface AnalyticsQueryTotals {
    events?: AnalyticsQueryCount; views?: AnalyticsQueryCount; visitors?: AnalyticsQueryCount; sessions?: AnalyticsQueryCount;
    errors?: AnalyticsQueryCount; bytes?: AnalyticsQueryCount; duration_ms?: AnalyticsQueryCount;
}
export interface AnalyticsQueryResult {
    buckets: AnalyticsQueryBucket[];
    totals: AnalyticsQueryTotals;
    compare?: { totals?: AnalyticsQueryTotals; buckets?: AnalyticsQueryBucket[] };
    next_cursor?: string;
    truncated?: boolean;
    generated_at?: string;
}
export function createAnalyticsQueryClient(
    client: { json(opts: Record<string, unknown>): Promise<any> },
    options?: { baseUrl?: string },
): { query(options: AnalyticsQueryOptions): Promise<AnalyticsQueryResult> };
