/** openvibe-sdk/broadcast: OpenVibe.Media's canonical-broadcast owner reads (media.broadcast@1 and friends). */
type Opts = { signal?: AbortSignal };
/** An opaque verified-events cursor, as returned in next_cursor; pass it back unchanged. */
export type BroadcastCursor = string;
export type BroadcastGapReason = 'restart' | 'network' | 'away' | 'unknown';
export type BroadcastLifecycle =
    | { state: 'live' }
    | { state: 'interrupted'; interrupted_at: string; rejoin_until_at: string; reason: BroadcastGapReason }
    | { state: 'ended'; ended_at: string; reason: 'creator_end' | 'grace_expired' | 'split' };
type PartUtcBounds = { from_at: string; to_at: string } | { from_at?: never; to_at?: never };
export type BroadcastPart = {
    part_id: string;
    from_ms: number;
    to_ms: number;
    playback: { from_ms: number; to_ms: number } | null;
} & PartUtcBounds;
export interface BroadcastGap {
    from_ms: number;
    to_ms: number;
    reason: BroadcastGapReason;
}
/** media.broadcast@1: one canonical broadcast's lifecycle and sealed parts. */
export interface Broadcast {
    object_id: string;
    revision: number;
    lifecycle: BroadcastLifecycle;
    parts: BroadcastPart[];
    gaps: BroadcastGap[];
    lineage: { previous_object_id: string | null; next_object_id: string | null };
    started_at: string | null;
    snapshot_at: string;
}
/** One row of GET /v1/broadcasts (also mounted at /api/v1/broadcasts). */
export interface BroadcastListItem {
    object_id: string;
    revision: number;
    state: 'live' | 'interrupted' | 'ended';
    /** Same shape as get(); older Media servers may only return state. */
    lifecycle?: BroadcastLifecycle;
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
type BroadcastEventBase = {
    event_id: string;
    object_id: string;
    part_id: string;
    revision: number;
    source: { kind: string; event_id: string };
    at_ms: number;
    provenance: 'confirmed';
};
/** A timeline event's playback position (media.timeline-event@1): only a playable event has a compressed playback at_ms; gap and unavailable carry none. */
export type BroadcastPlayback = { state: 'playable'; at_ms: number } | { state: 'gap' | 'unavailable' };
/** media.timeline-event@1 as the broadcast reader emits it: a part boundary's playback may be unavailable (Media's reader emits { state: 'unavailable' } today), so check state before reading playback.at_ms; a gap event's playback is always { state: 'gap' } and carries its required to_ms + reason payload. */
export type BroadcastTimelineEvent =
    | (BroadcastEventBase & {
        at?: string;
        playback: BroadcastPlayback;
        kind: 'part_boundary';
        payload: Record<string, never>;
    })
    | (BroadcastEventBase & {
        at?: string;
        playback: { state: 'gap' };
        kind: 'gap';
        payload: { to_ms: number; reason: BroadcastGapReason };
    });
export interface BroadcastEventPage {
    object_id: string;
    head_revision: number;
    events: BroadcastTimelineEvent[];
    next_cursor: BroadcastCursor | null;
}
export interface BroadcastClient {
    list(opts?: Opts & { limit?: number; before?: string }): Promise<{ broadcasts: BroadcastListItem[]; next_before: string | null }>;
    get(objectId: string, opts?: Opts): Promise<Broadcast>;
    parts(objectId: string, opts?: Opts): Promise<{ object_id: string; revision: number; parts: BroadcastPart[]; gaps: BroadcastGap[] }>;
    health(objectId: string, opts?: Opts): Promise<BroadcastHealth>;
    events(objectId: string, opts?: Opts & { limit?: number; cursor?: BroadcastCursor }): Promise<BroadcastEventPage>;
}
export function createBroadcastClient(client: { json(opts: Record<string, unknown>): Promise<any> }, options?: { baseUrl?: string }): BroadcastClient;
