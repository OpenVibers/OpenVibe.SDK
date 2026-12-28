import type { OpenVibeClient } from './core';

export interface ViewRef {
    service: string;
    kind: string;
    id: string;
    /** The site the view happened on, when it differs from the owning service (the Feed counts a clip on network). */
    site?: string;
    /** The creator's canonical subject or channel username, for Report's per-creator numbers. */
    creator?: string;
}

export type ViewHow = 'impression' | 'preview' | 'open' | 'watch' | 'live' | 'chat' | 'bot';

export interface ViewEvent {
    ref: ViewRef;
    how: ViewHow;
    /** Cumulative seconds for the session and item; a retry sends the same number. */
    seconds: number;
    /** A real start or replay (play, live, watch). */
    start?: boolean;
    /** The item's length when known: engaged comes at min(30, of_seconds / 3) for a watch. */
    of_seconds?: number;
    /** The anonymous session id a signed-out viewer keeps (8–128 characters); a signed-in viewer sends a token instead. */
    session?: string;
    /** A crawler's name for how: 'bot' (a first-party service only). */
    agent?: string;
    /** The acting person's canonical Network subject (usr_…); Media honors it only from a service holding media.views.record for the ref's namespace. */
    subject?: string;
}

export interface ViewResult {
    accepted: boolean;
    counted: boolean;
    engaged: boolean;
    public?: boolean;
    reason?: string;
}

export interface ViewRealCounts {
    impressions: number;
    previews: number;
    opens: number;
    plays: number;
    bot_views: number;
    watched: number;
    people: number;
    engaged: number;
    completed: number;
    watch_seconds: number;
    chats?: number;
    avg_watch_seconds: number | null;
    click_through: number | null;
    real_share: number | null;
    bot_share: number | null;
    completion: number | null;
    by_site?: Array<{ site: string; views: number; watched?: number }>;
}

export interface ViewCounts {
    views: number;
    peak_concurrent: number | null;
    real?: ViewRealCounts;
}

export interface ViewAggregateTotals {
    views: number;
    peak_concurrent: number | null;
    impressions?: number;
    previews?: number;
    opens?: number;
    plays?: number;
    bot_views?: number;
    watched?: number;
    people?: number;
    engaged?: number;
    completed?: number;
    watch_seconds?: number;
    avg_watch_seconds?: number | null;
    click_through?: number | null;
    real_share?: number | null;
    bot_share?: number | null;
    completion?: number | null;
}

export interface ViewAggregateRow extends ViewAggregateTotals {
    id: string;
    service?: string;
    kind?: string;
    item_id?: string;
    site?: string | null;
    creator?: string | null;
}

export interface ViewAggregateDay extends ViewAggregateTotals {
    day: string;
}

export interface ViewAggregateHour {
    hour: string;
    views: number;
    engaged: number;
}

export interface ViewAggregateKind extends ViewAggregateTotals {
    service: string;
    kind: string;
}

export interface ViewAggregatePeople {
    total: number;
    new?: number;
    returning?: number;
    hidden?: boolean;
}

export interface ViewAggregate {
    scope: 'item' | 'creator' | 'site';
    id: string | null;
    days: number;
    from: string;
    to: string;
    real: boolean;
    rows: ViewAggregateRow[];
    totals: ViewAggregateTotals;
    daily?: ViewAggregateDay[];
    /** With `by_agent`: crawlers by name, most first (at most 20); real answers only. */
    bots?: { agent: string; views: number }[];
    /** With `by_hour`: the last 48 UTC hours, oldest first, zero hours included; real answers only. */
    hours?: ViewAggregateHour[];
    /** With `by_kind`: views grouped by service and kind; real fields on real answers only. */
    by_kind?: ViewAggregateKind[];
    /** With `people`: new vs returning people for the window, or hidden below 5 people; real answers only. */
    people?: ViewAggregatePeople;
}

export interface ViewReportMe {
    subject: string;
    days: number;
    from: string;
    to: string;
    totals: ViewAggregateTotals;
    previous: { from: string; to: string; totals: ViewAggregateTotals };
    change_pct: Record<string, number | null>;
    funnel: Array<{
        stage: 'impressions' | 'views' | 'watched' | 'engaged' | 'completed';
        value: number | null;
        rate_pct?: number | null;
        previous?: number | null;
        change_pct?: number | null;
    }>;
    by_site: Array<ViewAggregateRow & { share_pct: number | null }>;
    by_day: ViewAggregateDay[];
    top_items: ViewAggregateRow[];
}

export type ViewToken = string | (() => string | Promise<string>);

export interface ViewRequestOptions {
    token?: ViewToken;
    fetchImpl?: typeof fetch;
    baseUrl?: string;
    signal?: AbortSignal;
}

export interface TrackOptions extends ViewRequestOptions {
    /** The default session for events that carry none (a signed-out viewer's random page id). */
    session?: string;
    /** Fills in ref.service when a ref leaves it out (a server or community app's own service id). */
    service?: string;
}

export interface CountsOptions extends ViewRequestOptions {
    /** Ask for the real numbers too (the creator's, an admin's or a service token is needed). */
    real?: boolean;
}

export interface AggregateOptions extends ViewRequestOptions {
    scope: 'item' | 'creator' | 'site';
    id?: string;
    days?: number;
    real?: boolean;
    creator?: string;
    service?: string;
    kind?: string;
    item_id?: string;
    limit?: number;
    offset_days?: number;
    by_day?: boolean;
    /** Which crawlers looked: adds `bots` to a real answer for one item or one creator. */
    by_agent?: boolean;
    /** Views by hour: adds `hours` (last 48 UTC hours) to a real answer for one item or one creator. */
    by_hour?: boolean;
    /** Views by kind: adds `by_kind` grouped by service and kind; real fields on real answers only. */
    by_kind?: boolean;
    /** New vs returning people: adds `people` to a real answer for one item or one creator. */
    people?: boolean;
}

export interface ViewRetention {
    /** 20 mutually exclusive 5 % buckets: each bucket is the people whose furthest point fell in that span (not cumulative). */
    buckets: number[];
}

export interface ReportMeOptions extends ViewRequestOptions {
    days?: 7 | 30 | 90;
}

/** Record view events at POST /api/v1/views; more than 20 are split into calls of 20. */
export function track(events: ViewEvent | ViewEvent[], options?: TrackOptions): Promise<{ results: ViewResult[] }>;
/** Read Media's counts for one ref or a list; more than 50 are split into calls of 50. */
export function counts(refs: ViewRef | ViewRef[], options?: CountsOptions): Promise<{ counts: Record<string, ViewCounts> }>;
/** Read Media's aggregate: per item, creator or site over days. */
export function aggregate(options: AggregateOptions): Promise<ViewAggregate>;
/** One item's watch-through curve (20 buckets); needs the creator's, an admin's or a service token. */
export function retention(ref: ViewRef, options?: ViewRequestOptions): Promise<ViewRetention>;
export const report: {
    /** The signed-in creator's own numbers from OpenVibe.Report (GET /api/v1/views/me). */
    me(options?: ReportMeOptions): Promise<ViewReportMe>;
};

export interface ViewsClient {
    /** Record one event or up to 20 at once (a signed-in viewer's token, or an anonymous session id). */
    record(events: ViewEvent | ViewEvent[], options?: { signal?: AbortSignal }): Promise<{ results: ViewResult[] }>;
    /** One item's numbers; `real: true` asks for `counts.real` (given to the creator, an admin or a service). */
    counts(ref: ViewRef, options?: { real?: boolean; signal?: AbortSignal }): Promise<{ ref: ViewRef; counts: ViewCounts }>;
    /** The same aggregate read as the standalone `aggregate()`, over this client's transport. */
    aggregate(options?: Omit<AggregateOptions, 'token' | 'fetchImpl' | 'baseUrl'> & { timeoutMs?: number; deadlineMs?: number }): Promise<ViewAggregate>;
    /** One item's watch-through curve (20 buckets), over this client's transport. */
    retention(ref: ViewRef, options?: { signal?: AbortSignal }): Promise<ViewRetention>;
}

/** With no `baseUrl` the calls go to the client's Media origin (`baseUrls.media`, else discovery); `createClient().views` is this. */
export function createViewsClient(client: OpenVibeClient, options?: { baseUrl?: string }): ViewsClient;
export const MEDIA_URL: string;
export const REPORT_URL: string;
export const MAX_BATCH: number;
export const COUNTS_BATCH: number;
export const DAYS: number[];
export const HOWS: ViewHow[];

/** Validate and normalize one ref (throws a TypeError on a bad service, kind or id). */
export function refOf(ref: ViewRef): ViewRef;
/** Validate and normalize one event (throws a TypeError on a bad how, seconds, agent or session). */
export function eventOf(event: ViewEvent): ViewEvent;
