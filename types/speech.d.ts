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

export interface TranscribeWord { start: number; end: number; text: string; }
export interface TranscribeObjectSegment { start?: number; end?: number; text: string; words?: TranscribeWord[]; [field: string]: unknown; }
export interface TranscribeObjectResult {
    object_id: string;
    lang: string;
    language: string;
    text: string;
    segments: TranscribeObjectSegment[];
    floor?: { rule: string | null; detail: string | null };
    run_id: string | null;
    [field: string]: unknown;
}
export interface TranscribeObjectOpts { lang?: string; language?: string; words?: boolean; start_sec?: number; seconds?: number; low_power?: boolean; signal?: AbortSignal; timeoutMs?: number; deadlineMs?: number; }

export interface TranscribeRunEnvelope { run: { id?: string; status?: string; output?: TranscribeOutput; [field: string]: unknown }; [field: string]: unknown; }

export interface SpeechClient {
    transcribe(audio: Buffer | Uint8Array | string, opts: { wait: false; mime?: string; language?: string; prompt?: string; temperature?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<TranscribeRunEnvelope>;
    transcribe(audio: Buffer | Uint8Array | string, opts?: { mime?: string; language?: string; prompt?: string; temperature?: number; wait?: boolean | number; timeoutMs?: number; signal?: AbortSignal }): Promise<TranscribeOutput | TranscribeRunEnvelope>;
    transcribeObject(objectId: string, opts?: TranscribeObjectOpts): Promise<TranscribeObjectResult>;
    tts(text: string, opts: { voice: string; model?: string; format?: string; speed?: number; on_behalf_of?: unknown; meta?: false; signal?: AbortSignal; timeoutMs?: number }): Promise<Buffer>;
    tts(text: string, opts: { meta: true; voice: string; model?: string; format?: string; speed?: number; on_behalf_of?: unknown; signal?: AbortSignal; timeoutMs?: number }): Promise<TtsAudio>;
    captions(objectId: string, opts?: { lang?: string; kind?: 'captions' | 'descriptions' }): Promise<CaptionsTrack>;
    describe(objectId: string, input?: DescribeInput, opts?: { consent?: boolean; lang?: string }): Promise<DescribeResult>;
    translate(objectId: string, lang: string, segments: SpeechSegment[] | { segments?: SpeechSegment[] }, opts?: { consent?: boolean; source_lang?: string }): Promise<TranslateResult>;
    mcpCall(name: string, args?: Record<string, unknown>): Promise<unknown>;
    /** Open the live-caption stream (/v1/audio/stream): segments in, timed cues out. */
    stream(opts: SpeechStreamOpts): SpeechStreamHandle;
}

/** One caption cue from the live stream. */
export interface SpeechStreamCue { type: 'cue'; fromMs: number; toMs: number; text: string; final: boolean; engine: string; language: string | null }
export interface SpeechStreamReady { type: 'ready'; engine: string; language: string | null; segmentMs: number; format: string }
export interface SpeechStreamOpts {
    /** Token with ai.run.create (sent as access_token; WebSocket cannot set an Authorization header in browsers). */
    token: string;
    /** Full ws(s) URL of /v1/audio/stream; default: the client's baseUrl with a ws scheme. */
    url?: string;
    language?: string;
    engine?: 'auto' | 'whisper' | 'deepgram';
    format?: 'pcm16' | 'wav';
    sampleRate?: number;
    segmentMs?: number;
    onCue?: (cue: SpeechStreamCue) => void;
    onReady?: (frame: SpeechStreamReady) => void;
    onError?: (frame: { type: 'error'; code: string; message: string } | Error) => void;
    webSocketImpl?: typeof WebSocket;
}
export interface SpeechStreamHandle {
    ready: Promise<SpeechStreamReady>;
    cues: SpeechStreamCue[];
    errors: Error[];
    socket: WebSocket;
    sendPcm(buf: Buffer | Uint8Array): void;
    sendWav(buf: Buffer | Uint8Array): void;
    flush(): Promise<unknown>;
    close(): Promise<void>;
}

export declare const MCP_TOOLS: SpeechMcpTool[];
export declare const MIME_BY_EXT: Record<string, string>;
export declare function createSpeechClient(client: OpenVibeClient, defaults?: Record<string, unknown>): SpeechClient;
