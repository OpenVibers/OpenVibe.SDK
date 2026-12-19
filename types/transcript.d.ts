import type { OpenVibeClient } from './core';

export type CaptionFormat = 'vtt' | 'srt';

export interface TranscriptSegment {
    start_ms: number;
    end_ms: number;
    text: string;
    speaker: string | null;
}

export interface SoundEvent {
    start_ms: number;
    end_ms: number;
    label: string;
    confidence?: number;
    text?: string;
}

export interface TranscriptDocument {
    object_id: string;
    app_id: string;
    kind: string;
    duration_ms: number;
    language: string | null;
    segments: TranscriptSegment[];
    text: string;
    sound_events: SoundEvent[];
}

export interface TranslatedSegment extends TranscriptSegment {
    source_text?: string;
}

export interface TranslatedTranscript {
    object_id: string;
    app_id: string;
    kind: string;
    duration_ms: number;
    language: string;
    source_language: string | null;
    segments: TranslatedSegment[];
    text: string;
}

export interface AudioEventsDocument {
    object_id: string;
    app_id: string;
    kind: string;
    duration_ms: number;
    language: string | null;
    sound_events: SoundEvent[];
}

export interface TranscriptClient {
    readonly objectId: string;
    get(opts?: { signal?: AbortSignal }): Promise<TranscriptDocument>;
    captions(format?: CaptionFormat, opts?: { signal?: AbortSignal }): Promise<string>;
    translation(lang: string, opts?: { signal?: AbortSignal }): Promise<TranslatedTranscript>;
    translatedCaptions(lang: string, format?: CaptionFormat, opts?: { signal?: AbortSignal }): Promise<string>;
    audioEvents(opts?: { signal?: AbortSignal }): Promise<AudioEventsDocument>;
}

export declare function createTranscriptClient(client: OpenVibeClient, sourceId: string): TranscriptClient;
