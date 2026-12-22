import type { OpenVibeClient } from './core';

export type TimelineMarkerKind = 'highlight' | 'chapter' | 'restart';
export type TimelineRangeSource = 'ram' | 'disk' | 'archive';

export interface TimelineRange {
    from_ms: number;
    to_ms: number;
    sources: TimelineRangeSource[];
    from?: string;
    to?: string;
}

export interface TimelineGap {
    from_ms: number;
    to_ms: number;
    reason: 'restart' | 'unavailable';
    from?: string;
    to?: string;
}

export interface TimelineMarker {
    id: string;
    at_ms: number;
    kind: TimelineMarkerKind;
    at?: string;
}

export interface TimelineChapterItem {
    id: string;
    from_ms: number;
    to_ms: number;
    title: string;
    badges: string[];
    event_ids: string[];
    playback: { from_ms: number; to_ms: number } | null;
}

export type TimelineChapters =
    | { status: 'pending' | 'unavailable' }
    | { status: 'ready'; revision: number; items: TimelineChapterItem[] };

export interface TimelineSnapshot {
    object_id: string;
    started_at: string | null;
    snapshot_at: string;
    revision: number;
    live_edge_at: string | null;
    ranges: TimelineRange[];
    gaps: TimelineGap[];
    markers: TimelineMarker[];
    hls: { url: string } | null;
    thumbnails: { vtt_url: string; interval_seconds: number } | null;
    live_edge_ms: number | null;
    frames?: Record<string, unknown>;
    chapters?: TimelineChapters;
}

export interface TimelineRangesResult {
    object_id: string;
    revision: number;
    snapshot_at: string;
    started_at: string | null;
    live_edge_at: string | null;
    live_edge_ms: number | null;
    ranges: TimelineRange[];
    gaps: TimelineGap[];
}

export interface TimelineMarkerInput {
    at_ms: number;
    kind: TimelineMarkerKind;
}

export interface TimelineMarkerSetResult {
    marker: { id: string; at_ms: number; kind: TimelineMarkerKind };
    created: boolean;
    revision: number;
}

export interface TimelineMarkerRemoveResult {
    marker_id: string;
    removed: boolean;
    revision: number;
}

export interface TimelineMarkersClient {
    set(id: string, marker: TimelineMarkerInput, opts?: { signal?: AbortSignal }): Promise<TimelineMarkerSetResult>;
    remove(id: string, opts?: { signal?: AbortSignal }): Promise<TimelineMarkerRemoveResult>;
}

export type TimelineSignalKind = 'speech' | 'sound' | 'markers';

export interface TimelineSignalBucket {
    from_ms: number;
    to_ms: number;
    value: number;
}

export interface TimelineSignalTrack {
    kind: TimelineSignalKind;
    available: boolean;
    reason?: string;
    values: TimelineSignalBucket[];
}

export interface TimelineSignalsQuery {
    kinds?: TimelineSignalKind[];
    from?: number;
    to?: number;
    bucket_ms?: number;
}

export interface TimelineSignalsResult {
    object_id: string;
    revision: number;
    from_ms: number;
    to_ms: number;
    bucket_ms: number;
    tracks: TimelineSignalTrack[];
}

export interface TimelineClient {
    readonly objectId: string;
    get(opts?: { signal?: AbortSignal }): Promise<TimelineSnapshot>;
    snapshot(opts?: { signal?: AbortSignal }): Promise<TimelineSnapshot>;
    ranges(opts?: { signal?: AbortSignal }): Promise<TimelineRangesResult>;
    hls(opts?: { signal?: AbortSignal }): Promise<string>;
    storyboard(opts?: { signal?: AbortSignal }): Promise<string>;
    markers: TimelineMarkersClient;
    /** Not served yet: held until the signals route is defined in OpenVibe.Contracts and served by Media. */
    signals(query?: TimelineSignalsQuery, opts?: { signal?: AbortSignal }): Promise<TimelineSignalsResult>;
}

export declare function createTimelineClient(client: OpenVibeClient, sourceId: string): TimelineClient;
