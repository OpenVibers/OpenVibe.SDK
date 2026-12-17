/** openvibe-sdk/live: OpenVibe.Live — who is live, channels, slots, going live, sessions, WHIP and the content feeds. */
type Opts = { signal?: AbortSignal };
/** Live's JSON as documented at https://openvibe.live/documentation (shapes vary by route). */
type LiveJson = Record<string, any>;
export interface SlotRequest {
    title?: string; description?: string; category?: string; protocol?: string; is_nsfw?: boolean; slug?: string;
    streaming_method?: 'browser' | 'whip' | 'cli' | 'rtmp'; control_config_id?: number;
    [setting: string]: unknown;
}
export interface GoLiveOptions { title?: string; category?: string; tags?: string[] | string; is_nsfw?: boolean; control_config_id?: number }
export interface FeedOptions extends Opts { type?: string; sort?: 'new' | 'top'; window?: string; cursor?: string; limit?: number }
export interface WhipSession { answer: string; location: string | null }
export interface LiveTitleSuggestion { title: string; why: string; source: string }
export interface LiveAutoTitleSettings {
    enabled?: boolean;
    mode?: 'auto' | 'lock';
    seed_title?: string | null;
    keyword?: string | null;
    instructions?: string | null;
}
export interface LiveTitleHistoryEntry { title: string; source: string; at: string | null; reason: string | null }
export interface LiveAutoTitleState {
    enabled: boolean;
    mode: string | null;
    seed_title: string | null;
    keyword: string | null;
    next_check_at: string | null;
    last_signal: unknown;
    history: LiveTitleHistoryEntry[];
    instructions?: string;
}
export interface LiveClient {
    streams: {
        list(opts?: Opts): Promise<LiveJson>;
        get(streamId: number | string, opts?: Opts): Promise<LiveJson>;
        recentlyOnline(opts?: Opts): Promise<LiveJson>;
        mine(opts?: Opts): Promise<LiveJson>;
        update(streamId: number | string, patch: { title?: string; description?: string; category?: string; tags?: string[] | string }, opts?: Opts): Promise<LiveJson>;
        end(streamId: number | string, opts?: Opts): Promise<LiveJson>;
        heartbeat(streamId: number | string, opts?: Opts): Promise<LiveJson>;
        endpoint(streamId: number | string, opts?: Opts): Promise<LiveJson>;
    };
    slots: {
        list(opts?: Opts): Promise<LiveJson>;
        create(slot: SlotRequest, opts?: Opts): Promise<LiveJson>;
        update(slotId: number | string, patch: SlotRequest, opts?: Opts): Promise<LiveJson>;
        remove(slotId: number | string, opts?: Opts): Promise<LiveJson>;
        regenerateKey(slotId: number | string, opts?: Opts): Promise<LiveJson>;
        /** A slot's settings and where to publish to it (owner): stream_key, whip_url_base, rtmp_url, or OpenRestream's whip_url. */
        profile(slotId: number | string, opts?: Opts): Promise<LiveJson>;
        /** The slot's past streams, newest first. */
        history(slotId: number | string, opts?: Opts): Promise<{ sessions: LiveJson[] }>;
        /** The slot's quality: resolution, fps and bitrate (kbps), and the browser settings beside them. */
        quality(slotId: number | string, settings: { resolution?: string; fps?: string; bitrate?: number; [k: string]: unknown }, opts?: Opts): Promise<LiveJson>;
        /** Three title ideas for the next stream (the Go live card's Suggest). */
        titleIdeas(slotId: number | string, input?: { weekday?: string; hour?: number; title?: string }, opts?: Opts): Promise<{ titles: string[] }>;
        /** The owner's context-aware suggestions; limit defaults to eight. */
        titleSuggestions(slotId: number | string, opts?: Opts & { keyword?: string; limit?: number }): Promise<{ suggestions: LiveTitleSuggestion[] }>;
        /** Read the owner's state, including the next check and title history supplied by Live. */
        getAutoTitle(slotId: number | string, opts?: Opts): Promise<LiveAutoTitleState>;
        /** Update the owner's policy after a v2 compatibility check; returns the saved state. */
        setAutoTitle(slotId: number | string, settings: LiveAutoTitleSettings, opts?: Opts): Promise<LiveAutoTitleState>;
    };
    /** Go live from a slot → { stream, endpoint }. */
    goLive(slotId: number | string, opts?: GoLiveOptions, extra?: Opts): Promise<{ stream: LiveJson; endpoint: LiveJson }>;
    channels: {
        get(username: string, opts?: Opts): Promise<LiveJson>;
        mine(opts?: Opts): Promise<LiveJson>;
        update(patch: Record<string, unknown>, opts?: Opts): Promise<LiveJson>;
        toggleFollow(username: string, opts?: Opts): Promise<LiveJson>;
        url(username: string): Promise<string>;
    };
    content: {
        feed(opts?: FeedOptions): Promise<{ items: LiveJson[]; next: string | null; [k: string]: unknown }>;
        moments(opts?: FeedOptions): Promise<{ items: LiveJson[]; next: string | null; [k: string]: unknown }>;
    };
    whip: {
        /** Where a slot publishes: Live's WHIP origin with the slot's key, or OpenRestream's WHIP URL (key null). */
        forSlot(slotId: number | string, opts?: Opts): Promise<{ url: string; key: string | null; authority: string }>;
        url(keyOrSlot: string | number): Promise<string>;
        publish(url: string | Promise<string>, offer: string, opts?: Opts & { key?: string }): Promise<WhipSession>;
        end(location: string, opts?: Opts): Promise<void>;
    };
}
export function createLiveClient(client: { json(opts: Record<string, unknown>): Promise<any>; request(opts: Record<string, unknown>): Promise<any>; origin(service: string): Promise<string> }, options?: { baseUrl?: string }): LiveClient;
