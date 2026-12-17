/** The optional Media timeline API; support depends on the Media release and caller's authorization. */
import type { OpenVibeClient } from './core';

/** RFC 3339 UTC with uppercase Z and zero to three fractional digits. */
export type TimelineUtc = string;
export type TimelineSource = 'ram' | 'disk' | 'archive';
export interface TimelineUtcWindow {
    from: TimelineUtc;
    to: TimelineUtc;
}
export interface TimelineElapsedWindow {
    from_ms: number;
    to_ms: number;
}
/** A clip uses exactly one coordinate axis. Snapshots can carry both when UTC is verified. */
export type TimelineWindow =
    | (TimelineUtcWindow & { from_ms?: never; to_ms?: never })
    | (TimelineElapsedWindow & { from?: never; to?: never });
export type TimelineSpan = TimelineElapsedWindow & (TimelineUtcWindow | { from?: never; to?: never });
export type TimelineRange = TimelineSpan & { sources: TimelineSource[] };
export type TimelineGap = TimelineSpan & { reason: 'restart' | 'unavailable' };
export interface TimelineMarker {
    id: string;
    at_ms: number;
    at?: TimelineUtc;
    kind: 'highlight' | 'chapter' | 'restart';
}
export interface TimelineSnapshot {
    object_id: string;
    started_at: TimelineUtc | null;
    snapshot_at: TimelineUtc;
    revision: number;
    live_edge_at: TimelineUtc | null;
    live_edge_ms: number | null;
    ranges: TimelineRange[];
    gaps: TimelineGap[];
    markers: TimelineMarker[];
    hls: { url: string } | null;
    thumbnails: { vtt_url: string; interval_seconds: number } | null;
}

/** Media's existing clip representation. The status route does not use this legacy numeric id. */
export interface TimelineClip {
    id: number;
    app_id: string;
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
export type TimelineClipResult = TimelineWindow & {
    object_id: string;
    clip_object_id: string;
    actual: TimelineWindow | null;
    clip: TimelineClip;
};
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
export type TimelineThumbnails = { state: 'ready'; text: string } | { state: 'pending'; retryAfter: string };
export interface TimelineClient {
    readonly objectId: string;
    get(options?: TimelineReadOptions): Promise<TimelineSnapshot>;
    hls(options?: TimelineReadOptions): Promise<string>;
    thumbnails(options?: TimelineReadOptions): Promise<TimelineThumbnails>;
    createClip(range: TimelineWindow, options: TimelineClipOptions): Promise<TimelineClipAcceptance>;
    clipStatus(clipObjectId: string, options?: TimelineReadOptions): Promise<TimelineClipResult>;
}

export declare function createTimelineClient(client: Pick<OpenVibeClient, 'request'>, objectId: string): TimelineClient;
