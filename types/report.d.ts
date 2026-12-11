import type { OpenVibeClient } from './core';

export interface ReportStatsWindow { days?: 7 | 30 | 90; signal?: AbortSignal; }
export interface ReportPublished {
    sites: boolean;
    activity: boolean;
    made: boolean;
    ai: boolean;
    money: boolean;
}
export interface ReportPerson {
    username: string;
    display_name: string;
    avatar_url?: string;
}
export interface ReportMeStats {
    generated_at: string;
    person: ReportPerson;
    window: { days: 7 | 30 | 90; from: string; to: string };
    published: ReportPublished;
    sections: {
        sites?: Record<string, unknown>;
        activity?: Record<string, unknown>;
        made?: Record<string, unknown>;
        ai?: Record<string, unknown>;
        money?: Record<string, unknown>;
    };
    note?: string;
}

export interface ReportAI {
    leaderboard(opts?: { kind?: string; maker?: string; weights?: 'open' | 'closed'; price?: string; status?: 'current' | 'all'; uncensored?: boolean; community?: boolean; sort?: string; limit?: number; cursor?: string }, options?: { signal?: AbortSignal }): Promise<unknown>;
    model(id: string, options?: { signal?: AbortSignal }): Promise<unknown>;
    providers(options?: { signal?: AbortSignal }): Promise<unknown>;
    compare(ids: string | string[], options?: { signal?: AbortSignal }): Promise<unknown>;
    picks(options?: { signal?: AbortSignal }): Promise<unknown>;
}
/** A share of people's page views: what people open the pages with (0.203.0). */
export interface ReportClientShare { label: string; requests: number; share: number | null; }
export interface ReportClients {
    total: number;
    browsers: Array<ReportClientShare & { browser: string; versions: Array<{ version: string; requests: number }> }>;
    systems: Array<ReportClientShare & { os: string }>;
    devices: Array<ReportClientShare & { device: string }>;
    apps: Array<ReportClientShare & { app: string }>;
}
export interface ReportTraffic {
    days: number;
    totals?: { total: number; people: number; bots: number; ai?: number; bot_share?: number | null; by_who: Record<string, number> };
    sources?: Array<{ source: string; requests: number }>;
    countries?: Array<{ country: string; people: number; bots: number }>;
    clients?: ReportClients;
    [part: string]: unknown;
}
export interface ReportTrafficApi {
    /** Every site together. days: 1, 7, 30 or 90. */
    network(options?: { days?: 1 | 7 | 30 | 90; signal?: AbortSignal }): Promise<ReportTraffic>;
    /** One site, by host (openvibe.live). */
    site(host: string, options?: { days?: 1 | 7 | 30 | 90; signal?: AbortSignal }): Promise<ReportTraffic>;
    /** One bot, by name (GPTBot, Googlebot …). */
    bot(agent: string, options?: { days?: 1 | 7 | 30 | 90; signal?: AbortSignal }): Promise<ReportTraffic>;
    /** The last ten minutes of bots. */
    now(options?: { signal?: AbortSignal }): Promise<unknown>;
}
export interface ReportClient {
    /** The signed-in person's own numbers (report.me-stats@1). Needs their session token on the client. */
    me(options?: ReportStatsWindow): Promise<ReportMeStats>;
    /** One person's published numbers, by username; 404 when they published nothing. */
    person(username: string, options?: { signal?: AbortSignal }): Promise<ReportMeStats>;
    /** Set all five per-section switches and answer the recomputed document. */
    publish(published: ReportPublished, options?: ReportStatsWindow): Promise<ReportMeStats>;
    ai: ReportAI;
    /** Every OpenVibe site's traffic: people and bots apart, sources, countries, browsers, systems, devices (0.203.0). */
    traffic: ReportTrafficApi;
}
export declare function createReportClient(client: Pick<OpenVibeClient, 'json'>, options?: { baseUrl?: string }): ReportClient;
export declare const REPORT_URL: string;
export declare const DAYS: readonly number[];
export declare const SECTIONS: readonly string[];
export declare const TRAFFIC_DAYS: readonly number[];
