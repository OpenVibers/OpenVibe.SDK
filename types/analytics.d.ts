export type AnalyticsKind = 'page' | 'api' | 'asset' | 'websocket' | 'feed' | 'beacon';
export type AnalyticsClientClass = 'browser' | 'link' | 'android' | 'cli' | 'api_key' | 'agent' | 'bot' | 'unknown';
export type AnalyticsDeviceClass = 'desktop' | 'mobile' | 'tablet' | 'other' | 'unknown';
export type AnalyticsUtmKey = 'source' | 'medium' | 'campaign' | 'term' | 'content';

interface AnalyticsEventBase {
    id: string;
    time: string;
    site: string;
    route: string | null;
    method: string;
    status: number;
    duration_ms: number;
    bytes: number | null;
    kind: AnalyticsKind;
    client_class: AnalyticsClientClass;
    device_class: AnalyticsDeviceClass;
    country: string | null;
}

/** DNT/GPC events retain only coarse request metadata, never visit or attribution data. */
export type AnalyticsEvent = AnalyticsEventBase & (
    | { anonymous: true; referrer_host: null; utm: Partial<Record<AnalyticsUtmKey, never>>;
        visitor: null; session: null; account: null }
    | { anonymous: false; referrer_host: string | null; utm: Partial<Record<AnalyticsUtmKey, string>>;
        visitor: string | null; session: string | null; account: string | null }
);

export interface AnalyticsRequest {
    method?: string;
    url?: string;
    originalUrl?: string;
    route?: { path?: unknown };
    headers?: Record<string, string | string[] | undefined>;
    socket?: { remoteAddress?: string };
}

export interface AnalyticsResponse {
    statusCode: number;
    getHeader(name: string): string | number | string[] | undefined;
}

export interface AnalyticsRequestDescription {
    /** A fixed, application-owned route template, never a raw URL. */
    route?: string | null;
    kind?: AnalyticsKind;
}

export interface AnalyticsIdentity {
    account?: string | null;
    clientClass?: AnalyticsClientClass;
}

export interface AnalyticsStats {
    captured: number;
    delivered: number;
    dropped: number;
    failedBatches: number;
    buffered: number;
}

export interface AnalyticsOptions<Req extends AnalyticsRequest, Res extends AnalyticsResponse> {
    ingestUrl?: string;
    site?: string;
    visitorKey?: string | Uint8Array;
    getServiceToken?: () => string | Promise<string>;
    describeRequest?: (req: Req, res: Res | null) => AnalyticsRequestDescription | null | undefined;
    identify?: (req: Req, res: Res | null) => AnalyticsIdentity | null | undefined;
    clientIp?: (req: Req) => string | null | undefined;
    countryHeader?: string;
    isTrustedEdge?: (req: Req) => boolean;
    utmAllowlist?: Partial<Record<AnalyticsUtmKey, readonly string[]>>;
    batchSize?: number;
    maxBuffered?: number;
    flushIntervalMs?: number;
    timeoutMs?: number;
    maxSessions?: number;
    fetch?: typeof fetch;
    now?: () => number;
}

export interface AnalyticsUpgradeResult {
    route?: string | null;
    status: number;
    durationMs: number;
    bytes?: number;
}

export type AnalyticsTrackProps = Record<string, string | number | boolean | null>;

export interface AnalyticsTrackOptions {
    route?: string | null;
    clientClass?: AnalyticsClientClass;
    deviceClass?: AnalyticsDeviceClass;
    account?: string | null;
    visitor?: string | null;
    session?: string | null;
    anonymous?: boolean;
}

/** A product event on the same pipeline: no HTTP fields, flat scalar props, kind 'beacon'. */
export type AnalyticsTrackedEvent = Omit<AnalyticsEventBase, 'method' | 'status' | 'duration_ms' | 'bytes'> & {
    method: null;
    status: null;
    duration_ms: null;
    bytes: null;
    event: string;
    props: AnalyticsTrackProps;
    client_class: AnalyticsClientClass;
    device_class: AnalyticsDeviceClass;
    country: null;
    anonymous: boolean;
    referrer_host: null;
    utm: Partial<Record<AnalyticsUtmKey, never>>;
    visitor: string | null;
    session: string | null;
    account: string | null;
};

export interface AnalyticsMiddleware<Req extends AnalyticsRequest, Res extends AnalyticsResponse> {
    (req: Req, res: Res, next: () => void): void;
    /** Queue a product event; false when the collector is disabled, stopped or full. Throws on an invalid event name. */
    track(name: string, props?: AnalyticsTrackProps, opts?: AnalyticsTrackOptions): boolean;
    recordUpgrade(req: Req, result: AnalyticsUpgradeResult): boolean;
    stats(): AnalyticsStats;
    flush(): Promise<void>;
    stop(): Promise<void>;
}

/** Server-only, best-effort analytics for Express responses. */
export function collect<Req extends AnalyticsRequest = AnalyticsRequest, Res extends AnalyticsResponse = AnalyticsResponse>(
    options?: AnalyticsOptions<Req, Res>,
): AnalyticsMiddleware<Req, Res>;
