import type { OpenVibeClient } from './core';

export type BroadcastGapReason = 'restart' | 'network' | 'away' | 'unknown';
export type BroadcastEndReason = 'creator_end' | 'grace_expired' | 'split';
export type BroadcastState = 'live' | 'interrupted' | 'ended';

export type BroadcastLifecycle =
    | { state: 'live' }
    | { state: 'interrupted'; interrupted_at: string; rejoin_until_at: string; reason: BroadcastGapReason }
    | { state: 'ended'; ended_at: string; reason: BroadcastEndReason };

export interface BroadcastPart {
    part_id: string;
    from_ms: number;
    to_ms: number;
    playback: { from_ms: number; to_ms: number } | null;
    from_at?: string;
    to_at?: string;
}

export interface BroadcastGap {
    from_ms: number;
    to_ms: number;
    reason: BroadcastGapReason;
}

export interface BroadcastMetrics {
    as_of: string;
    revision: number;
    current_viewers: number | null;
    peak_viewers: number | null;
    chat_messages: number | null;
    unique_chatters: number | null;
    reactions: number | null;
    openrestream_destinations: { enabled: number; live: number; failed: number } | null;
}

export interface BroadcastSnapshot {
    object_id: string;
    revision: number;
    lifecycle: BroadcastLifecycle;
    parts: BroadcastPart[];
    gaps: BroadcastGap[];
    lineage: { previous_object_id: string | null; next_object_id: string | null };
    started_at: string | null;
    snapshot_at: string;
    metrics?: BroadcastMetrics;
}

export interface BroadcastParts {
    object_id: string;
    revision: number;
    parts: BroadcastPart[];
    gaps: BroadcastGap[];
}

export interface BroadcastHealth {
    object_id: string;
    revision: number;
    snapshot_at: string;
    lifecycle: BroadcastLifecycle;
    interruptions: {
        count: number;
        total_ms: number;
        longest_ms: number;
        causes: Partial<Record<BroadcastGapReason, { count: number; total_ms: number }>>;
    };
}

export interface BroadcastSummary {
    object_id: string;
    revision: number;
    state: BroadcastState;
    lifecycle?: BroadcastLifecycle;
}

export interface BroadcastList {
    broadcasts: BroadcastSummary[];
    next_before: string | null;
}

export interface BroadcastsClient {
    list(opts?: { limit?: number; before?: string; signal?: AbortSignal }): Promise<BroadcastList>;
    get(objectId: string, opts?: { signal?: AbortSignal }): Promise<BroadcastSnapshot>;
    parts(objectId: string, opts?: { signal?: AbortSignal }): Promise<BroadcastParts>;
    health(objectId: string, opts?: { signal?: AbortSignal }): Promise<BroadcastHealth>;
}

export declare function createBroadcastsClient(client: OpenVibeClient): BroadcastsClient;
