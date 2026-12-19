import type { OpenVibeClient } from './core';

export type FrameMime = 'image/webp' | 'image/avif' | 'image/jpeg';
export type FrameImageFormat = 'webp' | 'jpeg' | 'jpg' | 'avif';
export type FrameImageResultFormat = 'webp' | 'jpeg' | 'avif';
export type FrameReason =
    | 'base' | 'scene' | 'chat_activity' | 'audio_activity' | 'viewer_activity'
    | 'static' | 'marker' | 'clip' | 'thumbnail' | 'retention' | 'rebuilt';

export interface MediaFrame {
    id: string;
    at_ms: number;
    at?: string;
    width: number;
    height: number;
    mime: FrameMime;
    url: string;
    score: number | null;
    reasons: FrameReason[];
    source: 'sampled' | 'vod_rebuilt';
}

export interface FramesAtResult {
    object_id: string;
    at_ms: number;
    frame: MediaFrame;
}

export interface FramesPreview {
    status: 'ready' | 'pending' | 'unavailable';
    max_distance_ms?: number;
    sheets?: Array<Record<string, unknown>>;
    recent?: Array<Record<string, unknown>>;
    frame_url_template?: string;
    [key: string]: unknown;
}

export interface FramesStripResult {
    object_id: string;
    from_ms: number;
    to_ms: number;
    frames: FramesPreview;
}

export interface FrameStripRange {
    from_ms: number;
    to_ms: number;
    limit?: number;
}

export interface FrameSearchRequest {
    query: string;
    from_ms: number;
    to_ms: number;
    limit?: number;
    cursor?: string;
}

export interface FrameSearchMatch {
    frame: MediaFrame;
    similarity: number;
}

export interface FrameSearchResult {
    object_id: string;
    from_ms: number;
    to_ms: number;
    index_model: string;
    index_revision: string;
    coverage: 'complete' | 'partial' | 'none';
    matches: FrameSearchMatch[];
    next_cursor: string | null;
}

export interface FrameImage {
    bytes: ArrayBuffer;
    mime: FrameMime;
    format: FrameImageResultFormat;
}

export interface FramesClient {
    readonly objectId: string;
    at(atMs: number, opts?: { signal?: AbortSignal }): Promise<FramesAtResult>;
    /** Server clients for now: Media's image route does not yet answer the browser CORS preflight. */
    image(atMs: number, opts?: { format?: FrameImageFormat; signal?: AbortSignal }): Promise<FrameImage>;
    strip(range: FrameStripRange, opts?: { signal?: AbortSignal }): Promise<FramesStripResult>;
    search(request: FrameSearchRequest, opts?: { signal?: AbortSignal }): Promise<FrameSearchResult>;
}

export declare function createFramesClient(client: OpenVibeClient, sourceId: string): FramesClient;
