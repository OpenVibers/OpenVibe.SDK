/** openvibe-sdk/streaming: one registry of a streaming server's ingest and egress adapters (plan-streaming-core-1218). */
type Lazy<T> = T | (() => T);
export type LatencyClass = 'realtime' | 'low' | 'standard';
export type Audience = 'public' | 'unlisted' | 'private';
export type Authorization = 'anonymous' | 'exact_link' | 'session' | 'service_grant';

/** A way in: what the server accepts (WebRTC, WHIP, RTMP, JSMPEG, SRT…). */
export interface IngestAdapter {
    /** Lower-case name, 2 to 24 characters (`rtmp`, `whip`, `srt`). */
    kind: string;
    codecs?: Lazy<string[]>;
    /** Listed only when https, wss, rtmp(s), srt or rtsp(s). */
    url?: Lazy<string | undefined>;
    enabled?: Lazy<boolean>;
}

/** What an egress adapter returns for a stream it can serve. */
export interface OfferInput {
    /** https or wss, no query, fragment or user info; anything else drops the offer. */
    url: string;
    /** Explicit work the path actually requires; unknown or unspecified work is not advertised. */
    path: 'passthrough' | 'remux' | 'transcode';
    latency_class?: LatencyClass;
    container?: string;
    mime?: string;
    codecs?: string[];
    /** DVR is unavailable until this registry supports a verified common timeline. */
    dvr?: false;
}

/** A way out: how a stream can be played (webrtc, mse, jsmpeg, hls…). */
export interface EgressAdapter<S = any, C = OffersContext> {
    tech: string;
    latencyClass: LatencyClass;
    codecs?: Lazy<string[]>;
    enabled?: Lazy<boolean>;
    /** One offer for this stream, or null when this tech does not serve it. */
    offer(stream: S, ctx: C): OfferInput | null | undefined;
}

/** The server supplies current authorized context. Labels are not credentials or access proof. */
export type OffersContext = ({ audience: 'public'; authorization?: 'anonymous' }
    | { audience: 'unlisted'; authorization: 'exact_link' | 'session' | 'service_grant' }
    | { audience: 'private'; authorization: 'session' | 'service_grant' })
    & { live?: boolean; [key: string]: unknown };

export interface StreamingCapabilities {
    service: string;
    ingest: { kind: string; codecs: string[]; url?: string; enabled: boolean }[];
    egress: { tech: string; codecs: string[]; latency_class: LatencyClass; enabled: boolean }[];
    transcode: { allowed: boolean; targets: string[] };
}

export interface StreamingOffer {
    tech: string; url: string; latency_class: LatencyClass; path: 'passthrough' | 'remux' | 'transcode';
    container?: string; mime?: string; codecs?: string[]; dvr?: boolean; seek_ranges?: { from_ms: number; to_ms: number }[];
    audience: Audience; authorization: Authorization; delivery: 'direct';
}

export interface StreamingOffers { stream_id: string; live: boolean; audience: Audience; offers: StreamingOffer[] }

/** Server-owned policy. Transcoding is advertised or offered only when explicitly allowed. */
export interface TranscodePolicy {
    allowed: boolean;
    /** Codecs the service advertises as transcode targets. */
    targets?: string[];
}

export interface StreamingRegistry {
    ingest(adapter: IngestAdapter): StreamingRegistry;
    egress<S = any>(adapter: EgressAdapter<S>): StreamingRegistry;
    /** streaming.capabilities@1 */
    capabilities(): StreamingCapabilities;
    /** streaming.offer@1 */
    offers<S extends { id: string | number }>(stream: S, ctx: OffersContext): StreamingOffers;
    kinds(): string[];
    techs(): string[];
}

export function createStreamingRegistry(opts: { service: string; transcode?: TranscodePolicy }): StreamingRegistry;

/** The normalized document `validateCapabilities` returns (absent optionals omitted). */
export interface DiscoveredCapabilities {
    service: string;
    ingest: { kind: string; codecs?: string[]; url?: string; enabled?: boolean }[];
    egress: { tech: string; codecs?: string[]; latency_class?: LatencyClass; enabled?: boolean }[];
    transcode?: { allowed?: boolean; targets?: string[] };
}

export declare const CAPABILITIES_PATH: string;
/** Strictly validate a streaming.capabilities@1 document; throws TypeError on any contract violation. */
export declare function validateCapabilities(doc: unknown): DiscoveredCapabilities;
/** Fetch and strictly validate one server's public discovery document (no credential sent, redirects not followed). */
export declare function capabilities(origin: string, opts?: { fetchImpl?: typeof fetch; timeoutMs?: number }): Promise<DiscoveredCapabilities>;
