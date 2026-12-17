/** The optional Media timeline API; support depends on the Media release and caller's authorization. */
import type { OpenVibeClient } from './core';

/** RFC 3339 UTC with uppercase Z and zero to three fractional digits. */
export type TimelineUtc = string;
export type TimelineSource = 'ram' | 'disk' | 'archive';
export interface TimelineWindow {
    from: TimelineUtc;
    to: TimelineUtc;
}
export interface TimelineRange extends TimelineWindow {
    sources: TimelineSource[];
}
export interface TimelineGap extends TimelineWindow {
    reason: 'restart' | 'unavailable';
}
export interface TimelineMarker {
    id: string;
    at: TimelineUtc;
    kind: 'highlight' | 'chapter' | 'restart';
}
export interface TimelineSnapshot {
    stream: number;
    started_at: TimelineUtc | null;
    snapshot_at: TimelineUtc;
    revision: number;
    live_edge_at: TimelineUtc | null;
    ranges: TimelineRange[];
    gaps: TimelineGap[];
    markers: TimelineMarker[];
    hls: { url: string } | null;
    thumbnails: { vtt_url: string; interval_seconds: 10 } | null;
}

/** Media's existing clip representation, bound to the Live tenant for UTC clips. */
export interface TimelineClip {
    id: number;
    app_id: 'live';
    title: string;
    status: 'processing' | 'ready' | 'failed';
    visibility: 'public' | 'unlisted' | 'private';
    is_public: boolean;
    playback_url: string;
    created_at: string;
    watch_id?: string;
    stream_id?: number | null;
    vod_id?: number | null;
    cut_error?: string | null;
    will_retry?: boolean;
    [key: string]: unknown;
}
export interface TimelineClipResult extends TimelineWindow {
    stream: number;
    actual: TimelineWindow | null;
    clip: TimelineClip;
}
export interface TimelineClipAcceptance {
    result: TimelineClipResult;
    /** The checked location of the clip status, not its media bytes or a promise it is ready. */
    location: string;
}
export interface TimelineReadOptions { signal?: AbortSignal }
export interface TimelineClipOptions extends TimelineReadOptions {
    /** An 8–200 character non-space printable ASCII key. Reuse it after an ambiguous failure. */
    idempotencyKey: string;
}
export interface TimelineClient {
    readonly stream: number;
    get(options?: TimelineReadOptions): Promise<TimelineSnapshot>;
    hls(options?: TimelineReadOptions): Promise<string>;
    thumbnails(options?: TimelineReadOptions): Promise<string>;
    createClip(range: TimelineWindow, options: TimelineClipOptions): Promise<TimelineClipAcceptance>;
    clipStatus(clipId: number | string, options?: TimelineReadOptions): Promise<TimelineClipResult>;
}

export declare function createTimelineClient(client: Pick<OpenVibeClient, 'request'>, stream: number | string): TimelineClient;
