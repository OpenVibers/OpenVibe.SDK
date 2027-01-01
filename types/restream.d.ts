import type { OpenVibeClient, OpenVibeError } from './core';
import type { OpenReStream, OpenReSession, OpenReDestination, Acting } from './openre';

/** One entry of OpenRestream's catalogue (GET /api/v1/platforms). */
export interface RestreamPlatform {
    id: string; name: string; usual_server: string | null;
    channel_format: { label: string; pattern: string; normalize?: string } | null;
    transports: string[]; controls: string[];
}
export interface RestreamPlace extends OpenReDestination {
    platform: string; name?: string | null; server_url?: string; enabled: boolean; has_stream_key: boolean;
    hold_reason?: string | null; cooldown_ms?: number; last_error?: string | null;
}
export interface RestreamOutput {
    id: string; session_id: string; destination_id: string; desired: 'run' | 'stop';
    state: 'pending' | 'starting' | 'live' | 'error' | 'stopped' | 'failed' | string;
    restart_attempts?: number; max_restart_attempts?: number; last_error?: string | null; uptime_ms?: number;
    [field: string]: unknown;
}
export type RestreamPlaceState = 'off' | 'held' | 'no_key' | 'waiting' | 'not_sending' | 'cooling' | 'starting' | 'live' | 'retrying' | 'stopped' | 'failed';
export interface RestreamPlaceHealth {
    destination_id: string; platform: string; name: string | null;
    state: RestreamPlaceState; words: string; output: RestreamOutput | null;
}
export interface RestreamHealth { stream_id: string; live: boolean; session: OpenReSession | null; places: RestreamPlaceHealth[] }
export interface RestreamStartResult {
    started: Array<{ destination: RestreamPlace; output: RestreamOutput | null }>;
    failed: Array<{ destination: RestreamPlace; error: OpenVibeError }>;
}
export interface NewRestreamPlace {
    platform: 'twitch' | 'youtube' | 'kick' | 'custom' | string; server_url: string;
    stream_key?: string; name?: string; channel_ref?: string; enabled?: boolean; [field: string]: unknown;
}

export interface RestreamClient {
    platforms(): Promise<RestreamPlatform[]>;
    streams: {
        list(opts?: Acting & { limit?: number; cursor?: string }): Promise<OpenReStream[]>;
        get(id: string, opts?: Acting): Promise<OpenReStream | null>;
    };
    destinations: {
        list(streamId: string, opts?: Acting): Promise<RestreamPlace[]>;
        add(streamId: string, place: NewRestreamPlace, opts?: Acting): Promise<RestreamPlace>;
        change(id: string, patch: Partial<NewRestreamPlace>, opts?: Acting): Promise<RestreamPlace>;
        on(id: string, opts?: Acting): Promise<RestreamPlace>;
        off(id: string, opts?: Acting): Promise<RestreamPlace>;
        remove(id: string, opts?: Acting): Promise<true>;
        test(id: string, opts?: Acting): Promise<{ ok: boolean; checks: Array<{ check: string; ok: boolean; detail: string }> }>;
    };
    sessions: {
        list(streamId: string, opts?: Acting & { state?: 'open' | 'live' | 'ended' | 'failed'; limit?: number }): Promise<OpenReSession[]>;
        get(id: string, opts?: Acting): Promise<OpenReSession | null>;
        live(streamId: string, opts?: Acting): Promise<OpenReSession | null>;
        outputs(sessionId: string, opts?: Acting): Promise<RestreamOutput[]>;
    };
    health(streamId: string, opts?: Acting): Promise<RestreamHealth>;
    /** Destination ids, destination objects or platform ids; left out = every place that is on. */
    startTo(streamId: string, places?: Array<string | { id: string }> | null, opts?: Acting): Promise<RestreamStartResult>;
    manageUrl(streamId: string): string;
}

export declare function createRestreamClient(client: OpenVibeClient, options?: { baseUrl?: string; publicUrl?: string }): RestreamClient;
/** The same OpenVibeError, with its message in plain words (code, status and detail kept). */
export declare function plainError<E>(err: E): E;

/** One chat line a bot sees: born on one platform, answered there by reply(). */
export interface ChatBotMessage {
    id: string; platform: 'twitch' | 'kick' | 'youtube' | 'openvibe' | string; room: string; text: string;
    writer: { id?: string | null; login?: string | null; name: string; owner?: boolean; badges?: Array<{ id: string; version?: string | null }>; mod: boolean; [field: string]: unknown };
    reply(text: string): void;
}
export interface ChatBotCommand { name: string; args: string[]; rest: string }
export interface ChatBotLine { platform: string; text: string; reply_to: string | null }
/** Where a bot reads and writes: the fake today, OpenRestream's chat once it serves one. */
export interface ChatBotTransport {
    places(): string[];
    listen(on: { line(line: Record<string, unknown>): unknown; live(on: boolean): void }): { stop?(): unknown } | Promise<{ stop?(): unknown }>;
    write(line: ChatBotLine): Promise<{ id?: string } | unknown>;
}
export interface ChatBotStore { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
export interface ChatBotPollResult { question: string; options: Array<{ text: string; votes: number }>; winner: string | null; total: number }
export interface ChatBot {
    readonly name: string;
    readonly live: boolean;
    state: {
        get<T = unknown>(key: string, fallback?: T): Promise<T>;
        set(key: string, value: unknown): Promise<void>;
        update<T = unknown>(key: string, fn: (old: T) => T | Promise<T>, fallback?: T): Promise<T>;
    };
    on(type: 'message' | 'join', fn: (msg: ChatBotMessage) => unknown): ChatBot;
    on(type: 'command', fn: (cmd: ChatBotCommand, msg: ChatBotMessage) => unknown): ChatBot;
    on(type: 'command', name: string, fn: (cmd: ChatBotCommand, msg: ChatBotMessage) => unknown): ChatBot;
    on(type: 'live', fn: (live: boolean) => unknown): ChatBot;
    on(type: 'error', fn: (err: Error) => unknown): ChatBot;
    use(bot: (bot: ChatBot) => unknown): ChatBot;
    say(text: string): void;
    reply(msg: { platform: string; id?: string }, text: string): void;
    timer(ms: number, fn: () => unknown): () => void;
    poll(question: string, options: string[], opts?: { seconds?: number }): Promise<ChatBotPollResult>;
    start(): Promise<ChatBot>;
    stop(): Promise<void>;
    dropped(): Record<string, number>;
}
export interface FakeChat extends ChatBotTransport {
    said: ChatBotLine[];
    goLive(): void;
    end(): void;
    type(platform: string, who: string | { id?: string; name: string; owner?: boolean; badges?: Array<{ id: string }>; bot?: boolean }, text: string): Promise<void>;
}
export declare function createChatBot(options: {
    chat: ChatBotTransport; store?: ChatBotStore; name?: string;
    timers?: { now(): number; after(ms: number, fn: () => void): () => void; every(ms: number, fn: () => void): () => void };
    log?: { warn(...args: unknown[]): void };
}): ChatBot;
export declare function createFakeChat(options?: { places?: string[] }): FakeChat;
export declare function createMemoryStore(): ChatBotStore;
