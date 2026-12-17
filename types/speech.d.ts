import type { OpenVibeClient } from './core';

export interface SpeechSegment { start?: number; end?: number; text: string; }
export interface TranscribeOutput { text: string; language?: string; segments?: SpeechSegment[]; floor?: { rule: string | null; detail: string | null }; [field: string]: unknown; }
export interface TtsAudio { buffer: Buffer; contentType: string | null; voice: string | null; }
export interface CaptionsTrack { object_id: string; lang?: string; kind?: string; track?: string; segments?: SpeechSegment[]; [field: string]: unknown; }
export interface DescribeResult { denied?: boolean; needs_consent?: boolean; cues?: SpeechSegment[]; explicit_removed?: number; [field: string]: unknown; }
export interface TranslateResult { denied?: boolean; needs_consent?: boolean; lang: string; segments: SpeechSegment[]; cached?: boolean; [field: string]: unknown; }
export interface SpeechMcpTool { name: string; description: string; inputSchema: Record<string, unknown>; }

export interface SpeechClient {
    transcribe(audio: Buffer | Uint8Array | string, opts?: { mime?: string; language?: string; prompt?: string; temperature?: number; wait?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<TranscribeOutput>;
    tts(text: string, opts?: { voice?: string; language?: string; speed?: number; on_behalf_of?: unknown; meta?: false; signal?: AbortSignal; timeoutMs?: number }): Promise<Buffer>;
    tts(text: string, opts: { meta: true; voice?: string; language?: string; speed?: number; on_behalf_of?: unknown; signal?: AbortSignal; timeoutMs?: number }): Promise<TtsAudio>;
    captions(objectId: string, opts?: { lang?: string; kind?: 'captions' | 'descriptions' }): Promise<CaptionsTrack>;
    describe(objectId: string, segments: SpeechSegment[] | { segments?: SpeechSegment[] }, opts?: { events?: unknown[]; consent?: boolean; lang?: string }): Promise<DescribeResult>;
    translate(objectId: string, lang: string, segments: SpeechSegment[] | { segments?: SpeechSegment[] }, opts?: { consent?: boolean }): Promise<TranslateResult>;
    mcpCall(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

export declare const MCP_TOOLS: SpeechMcpTool[];
export declare const MIME_BY_EXT: Record<string, string>;
export declare function createSpeechClient(client: OpenVibeClient, defaults?: Record<string, unknown>): SpeechClient;
