import type { OpenVibeClient } from './core';

export interface MomentTrack {
    available: boolean;
    reason?: string;
}

export interface MomentTracks {
    speech: MomentTrack;
    sound: MomentTrack;
    markers: MomentTrack;
}

export interface Moment {
    id: string;
    object_id: string;
    from_ms: number;
    to_ms: number;
    score: number;
    reasons: string[];
}

export interface MomentsDocument {
    object_id: string;
    revision: number;
    from_ms: number;
    to_ms: number;
    bucket_ms: number;
    window_ms: number;
    tracks: MomentTracks;
    moments: Moment[];
}

export interface MomentsQuery {
    limit?: number;
    windowMs?: number;
    minScore?: number;
    fromMs?: number;
    toMs?: number;
    signal?: AbortSignal;
}

export interface MomentsClient {
    readonly objectId: string;
    get(options?: MomentsQuery): Promise<MomentsDocument>;
}

export function createMomentsClient(client: OpenVibeClient, objectId: string): MomentsClient;
