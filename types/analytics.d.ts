export type AnalyticsKind = 'page' | 'api' | 'asset' | 'websocket' | 'feed' | 'beacon';
export type AnalyticsClientClass = 'browser' | 'link' | 'android' | 'cli' | 'api_key' | 'agent' | 'bot' | 'unknown';
export type AnalyticsDeviceClass = 'desktop' | 'mobile' | 'tablet' | 'other' | 'unknown';
export type AnalyticsUtmKey = 'source' | 'medium' | 'campaign' | 'term' | 'content';

export interface AnalyticsEvent {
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
    referrer_host: string | null;
    utm: Partial<Record<AnalyticsUtmKey, string>>;
    country: string | null;
    visitor: string | null;
    session: string | null;
    account: string | null;
}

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

export interface AnalyticsMiddleware<Req extends AnalyticsRequest, Res extends AnalyticsResponse> {
    (req: Req, res: Res, next: () => void): void;
    recordUpgrade(req: Req, result: AnalyticsUpgradeResult): boolean;
    stats(): AnalyticsStats;
    flush(): Promise<void>;
    stop(): Promise<void>;
}

/** Server-only, best-effort analytics for Express responses. */
export function collect<Req extends AnalyticsRequest = AnalyticsRequest, Res extends AnalyticsResponse = AnalyticsResponse>(
    options?: AnalyticsOptions<Req, Res>,
): AnalyticsMiddleware<Req, Res>;
