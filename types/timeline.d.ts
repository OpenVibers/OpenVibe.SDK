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

export interface TimelineAtRange {
    from_ms: number;
    to_ms: number;
    from: string;
    to: string;
}

export interface TimelineAtResult {
    object_id: string;
    at: string;
    elapsed_ms: number | null;
    in_gap: boolean;
    range: TimelineAtRange | null;
    revision: number | null;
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

export type TimelineEventKind = 'part_boundary' | 'gap' | 'frame_scene' | 'app' | 'rundown_topic' | 'speaker' | 'raid' | 'brb' | 'health';

export interface TimelineEvent {
    event_id: string;
    object_id: string;
    revision: number;
    source: { kind: 'ingest' | 'vision' | 'rundown' | 'chat' | 'creator' | 'media'; event_id: string };
    part_id?: string;
    at_ms: number;
    at?: string;
    playback: { state: 'playable'; at_ms: number } | { state: 'gap' | 'unavailable' };
    provenance: 'declared' | 'detected' | 'confirmed';
    kind: TimelineEventKind;
    payload: Record<string, unknown>;
}

export interface TimelineEventPage {
    object_id: string;
    head_revision: number;
    events: TimelineEvent[];
    next_cursor: string | null;
}

export interface TimelineMarkersClient {
    set(id: string, marker: TimelineMarkerInput, opts?: { signal?: AbortSignal }): Promise<TimelineMarkerSetResult>;
    remove(id: string, opts?: { signal?: AbortSignal }): Promise<TimelineMarkerRemoveResult>;
}

export type TimelineSearchKind = 'transcript' | 'sound' | 'markers';

export interface TimelineSearchTrack {
    available: boolean;
    reason?: string;
}

export interface TimelineSearchMatchTranscript {
    kind: 'transcript';
    at_ms: number;
    end_ms: number;
    text: string;
}

export interface TimelineSearchMatchSound {
    kind: 'sound';
    at_ms: number;
    end_ms: number;
    label: string;
}

export interface TimelineSearchMatchMarker {
    kind: 'marker';
    at_ms: number;
    marker_kind: string | null;
    label?: string;
    title?: string;
}

export type TimelineSearchMatch = TimelineSearchMatchTranscript | TimelineSearchMatchSound | TimelineSearchMatchMarker;

export interface TimelineSearchResult {
    object_id: string;
    revision: number;
    query: string;
    from_ms: number;
    to_ms: number;
    tracks: {
        transcript: TimelineSearchTrack;
        sound: TimelineSearchTrack;
        markers: TimelineSearchTrack;
    };
    matches: TimelineSearchMatch[];
    truncated: boolean;
}

export type TimelineSignalKind = 'speech' | 'sound' | 'markers';

/** One bucket of the half-open window [from_ms, to_ms): speech is the covered fraction (0..1), sound and markers count. */
export interface TimelineSignalBucket {
    from_ms: number;
    to_ms: number;
    value: number;
}

export type TimelineSignalTrack =
    | { kind: 'speech'; available: true; values: TimelineSignalBucket[] }
    | { kind: 'sound' | 'markers'; available: true; values: TimelineSignalBucket[] }
    | { kind: 'speech' | 'sound'; available: false; reason: 'transcript_disabled' | 'transcript_missing' | 'transcript_unavailable'; values: [] };

/** media.timeline-signals-query@1: the abort signal goes in the second argument. */
export interface TimelineSignalsQuery {
    kinds?: TimelineSignalKind[];
    from_ms?: number;
    to_ms?: number;
    bucket_ms?: number;
}

/** media.timeline-signals@1 */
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
    events(opts?: { limit?: number; cursor?: string; signal?: AbortSignal }): Promise<TimelineEventPage>;
    at(time: number | string | Date, opts?: { signal?: AbortSignal }): Promise<TimelineAtResult>;
    markers: TimelineMarkersClient;
    search(opts: { q: string; kinds?: TimelineSearchKind[]; from?: number; to?: number; limit?: number }, callOpts?: { signal?: AbortSignal }): Promise<TimelineSearchResult>;
    signals(query?: TimelineSignalsQuery, callOpts?: { signal?: AbortSignal }): Promise<TimelineSignalsResult>;
}

export declare function createTimelineClient(client: OpenVibeClient, sourceId: string): TimelineClient;
