import type { OpenVibeClient } from './core';

export type ClipStatus = 'ready' | 'failed' | 'processing';

// One window axis per request (review SDK#390 FIX): the other axis's fields are `never`, so a
// request carrying BOTH complete windows is a type error exactly as the runtime rejects it pre-I/O.
export interface ClipCreateUtcRequest {
    object_id: string;
    from: string;
    to: string;
    from_ms?: never;
    to_ms?: never;
}

export interface ClipCreateElapsedRequest {
    object_id: string;
    from_ms: number;
    to_ms: number;
    from?: never;
    to?: never;
}

export type ClipCreateRequest = ClipCreateUtcRequest | ClipCreateElapsedRequest;

export interface ClipView {
    id: number;
    app_id: string;
    title: string;
    status: ClipStatus;
    visibility: 'private';
    is_public: false;
    playback_url: string;
    start_time: number;
    end_time: number;
    duration_seconds: number;
    created_at: string | number;
    watch_id?: string | number;
    vod_id?: number;
}

export interface ClipResultUtc {
    object_id: string;
    from: string;
    to: string;
    clip_object_id: string;
    actual: { from: string; to: string } | null;
    clip: ClipView;
}

export interface ClipResultElapsed {
    object_id: string;
    from_ms: number;
    to_ms: number;
    clip_object_id: string;
    actual: { from_ms: number; to_ms: number } | null;
    clip: ClipView;
}

export type ClipResult = ClipResultUtc | ClipResultElapsed;

export interface ClipsClient {
    create(request: ClipCreateRequest, opts: { idempotencyKey: string; signal?: AbortSignal }): Promise<ClipResult>;
    get(clipObjectId: string, opts?: { signal?: AbortSignal }): Promise<ClipResult>;
}

export declare function createClipsClient(client: OpenVibeClient): ClipsClient;
