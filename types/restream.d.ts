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
