import type { OpenVibeClient } from './core';

export type ClipStatus = 'processing' | 'ready' | 'failed';

export interface ClipSummary {
    id: number;
    app_id: string;
    title: string;
    status: ClipStatus;
    visibility: string;
    is_public: boolean;
    playback_url: string;
    watch_id?: string;
    vod_id?: number;
    start_time: number;
    end_time: number;
    duration_seconds: number;
    created_at?: string;
}

export interface ClipWindowElapsed { from_ms: number; to_ms: number; }
export interface ClipWindowUtc { from: string; to: string; }
export type ClipWindow = ClipWindowElapsed | ClipWindowUtc;

export interface ClipResultElapsed {
    object_id: string;
    clip_object_id: string;
    from_ms: number;
    to_ms: number;
    actual: ClipWindowElapsed | null;
    clip: ClipSummary;
}

export interface ClipResultUtc {
    object_id: string;
    clip_object_id: string;
    from: string;
    to: string;
    actual: ClipWindowUtc | null;
    clip: ClipSummary;
}

export type ClipResult = ClipResultElapsed | ClipResultUtc;
export type ClipCreateRequest =
    | { object_id: string; from_ms: number; to_ms: number }
    | { object_id: string; from: string; to: string };

export interface ClipClient {
    create(request: ClipCreateRequest, opts?: { idempotencyKey?: string; signal?: AbortSignal }): Promise<ClipResult>;
    status(clipObjectId: string, opts?: { signal?: AbortSignal }): Promise<ClipResult>;
}

export function createClipClient(client: OpenVibeClient): ClipClient;
