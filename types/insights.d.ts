// openvibe-sdk/insights: one way in to the network's numbers (Report, Compare's ratings, Exchange's offers). Public reads.
export interface CallOptions { signal?: AbortSignal }
export type Days = 1 | 7 | 30 | 90;
export interface InsightsClient {
    metrics: {
        query(o?: CallOptions & { metric?: 'stats' | 'traffic'; days?: Days }): Promise<Record<string, unknown>>;
    };
    ratings: {
        kinds(o?: CallOptions): Promise<{ count: number; kinds: Array<{ id: string; name?: string; [k: string]: unknown }> }>;
        get(kind: string, o?: CallOptions & { category?: string }): Promise<{ board: { schema: 'bench.ratings@1'; kind_id: string; rows: Array<Record<string, unknown>>; [k: string]: unknown } }>;
    };
    offers: {
        find(model: string, o?: CallOptions): Promise<Record<string, unknown>>;
    };
}
export function createInsightsClient(client: { json(opts: Record<string, unknown>): Promise<any> }, urls?: { reportUrl?: string; compareUrl?: string; exchangeUrl?: string }): InsightsClient;
export const DAYS: readonly Days[];
export const METRICS: Readonly<{ stats: string; traffic: string }>;
export const REPORT_URL: string;
export const COMPARE_URL: string;
export const EXCHANGE_URL: string;
