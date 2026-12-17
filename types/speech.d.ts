import type { OpenVibeClient } from './core';

export interface SpeechSegment { start?: number; end?: number; text: string; }
export interface TranscribeOutput { text: string; language?: string; segments?: SpeechSegment[]; floor?: { rule: string | null; detail: string | null }; [field: string]: unknown; }
export interface TtsAudio { buffer: Buffer; contentType: string | null; voice: string; runId: string | null; }
export interface CaptionsTrack { object_id: string; lang: string; kind: string; found: boolean; segments?: TranslateSegment[]; cues?: DescribeResult['cues']; source_lang?: string; scene?: string; updated_at?: string; [field: string]: unknown; }
export interface DescribeInput { events?: Array<{ start_sec: number; end_sec?: number; label: string; confidence?: number }>; scene_notes?: Array<{ start?: number; end?: number; text: string }>; speech_spans?: Array<{ start: number; end: number }>; duration?: number; consent?: boolean; lang?: string; }
export interface DescribeResult { object_id: string; lang: string; cues: Array<{ start: number; end: number; kind: 'sound' | 'scene'; sound?: string; text?: string }>; scene: 'none' | 'notes' | 'model'; [field: string]: unknown; }
export interface TranslateSegment extends SpeechSegment { from?: number; to?: number; speaker?: string; translation?: string; }
export interface TranslateResult { object_id: string; lang: string; source_lang: string; segments: TranslateSegment[]; runs: string[]; [field: string]: unknown; }
export interface SpeechMcpTool { name: string; description: string; inputSchema: Record<string, unknown>; }

export interface SpeechClient {
    transcribe(audio: Buffer | Uint8Array | string, opts?: { mime?: string; language?: string; prompt?: string; temperature?: number; wait?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<TranscribeOutput>;
    tts(text: string, opts: { voice: string; model?: string; format?: string; speed?: number; on_behalf_of?: unknown; meta?: false; signal?: AbortSignal; timeoutMs?: number }): Promise<Buffer>;
    tts(text: string, opts: { meta: true; voice: string; model?: string; format?: string; speed?: number; on_behalf_of?: unknown; signal?: AbortSignal; timeoutMs?: number }): Promise<TtsAudio>;
    captions(objectId: string, opts?: { lang?: string; kind?: 'captions' | 'descriptions' }): Promise<CaptionsTrack>;
    describe(objectId: string, input?: DescribeInput, opts?: { consent?: boolean; lang?: string }): Promise<DescribeResult>;
    translate(objectId: string, lang: string, segments: SpeechSegment[] | { segments?: SpeechSegment[] }, opts?: { consent?: boolean; source_lang?: string }): Promise<TranslateResult>;
    mcpCall(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

export declare const MCP_TOOLS: SpeechMcpTool[];
export declare const MIME_BY_EXT: Record<string, string>;
export declare function createSpeechClient(client: OpenVibeClient, defaults?: Record<string, unknown>): SpeechClient;
