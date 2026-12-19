import type { OpenVibeClient } from './core';
import type { FramesClient } from './frames';
import type { TranscriptClient } from './transcript';

export interface TimelineRange {
    from_ms: number;
    to_ms: number;
    from?: string;
    to?: string;
    sources?: unknown[];
}

export interface TimelineGap {
    from_ms: number;
    to_ms: number;
    reason: string;
}

export interface TimelineMarker {
    id: string;
    at_ms: number;
    kind: 'highlight' | 'chapter' | 'restart' | string;
    label?: string;
    title?: string;
}

export interface TimelineSnapshot {
    object_id: string;
    revision: number;
    snapshot_at: string | null;
    ranges: TimelineRange[];
    gaps: TimelineGap[];
    markers: TimelineMarker[];
    started_at?: string | null;
    live_edge_at?: string | null;
    live_edge_ms?: number | null;
    hls?: { url: string } | null;
    thumbnails?: Record<string, unknown> | null;
}

export interface TimelineClient {
    readonly objectId: string;
    get(opts?: { signal?: AbortSignal }): Promise<TimelineSnapshot>;
}

/** One canonical Media object with its timeline(), frames and transcript clients bound to it. */
export interface MediaObjectClient {
    readonly objectId: string;
    timeline(): TimelineClient;
    readonly frames: FramesClient;
    readonly transcript: TranscriptClient;
}

export function createTimelineClient(client: OpenVibeClient, objectId: string): TimelineClient;
