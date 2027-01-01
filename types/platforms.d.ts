/** openvibe-sdk/platforms: the one list of outside platforms (OpenRestream's catalogue, GET /api/v1/platforms), with
 *  what OpenVibe may do on each place. Answers at once from the copy in the package; refresh() takes the newer list. */
import type { OpenVibeClient } from './core';

/** What OpenVibe may do with a place: send video, read / write / keep its chat, drive robots, connect an account. */
export type PlatformAbility = 'video' | 'chat_read' | 'chat_write' | 'log' | 'controls' | 'link';

export interface PlatformChannel {
    /** What a channel is called there ('channel name', 'robot id'). */
    label: string;
    /** A regular expression a channel name must match. */
    pattern: string;
    normalize?: 'lowercase';
    /** The channel's address, with {channel} in it. */
    url: string;
}

export interface Platform {
    id: string;
    name: string;
    /** Other spellings ('YT', 'YouTube Live'). */
    aka: readonly string[];
    kind: 'connect' | 'key' | 'own' | string | null;
    group: string | null;
    /** The brand colour as #RRGGBB, or null where none is known. */
    colour: string | null;
    can: Readonly<Record<PlatformAbility, boolean>> & Readonly<Record<string, boolean>>;
    channel: PlatformChannel | null;
}

export interface PlatformChannelMatch { id: string; platform: Platform; channel: string; url: string }

export interface PlatformsState {
    /** Where the list in use came from. */
    source: 'copy' | 'openre';
    count: number;
    /** When refresh() last asked OpenRestream, or null. */
    checked_at: string | null;
    /** The code of the last failed refresh, or null. */
    error: string | null;
}

export interface Platforms {
    readonly abilities: readonly string[];
    all(): readonly Platform[];
    /** An id or any spelling ('yt', 'Robot Streamer'); null when the list does not know it. */
    get(idOrSpelling: string): Platform | null;
    /** Throws TypeError for an ability that does not exist; false for an unknown place. */
    can(idOrSpelling: string, ability: PlatformAbility): boolean;
    /** 'Twitch, YouTube and Kick'; with limit: 'Twitch, YouTube, Facebook and 104 more'. */
    names(abilityOrIds?: PlatformAbility | readonly string[] | null, opts?: { limit?: number }): string;
    channelUrl(idOrSpelling: string, name: string): string | null;
    fromUrl(url: string): PlatformChannelMatch | null;
    /** At most once a day (force: now); keeps the list it has when OpenRestream fails. Never rejects for that. */
    refresh(client: OpenVibeClient, opts?: { baseUrl?: string; force?: boolean; signal?: AbortSignal }): Promise<PlatformsState>;
    state(): PlatformsState;
}

export declare const ABILITIES: readonly string[];
export declare const all: Platforms['all'];
export declare const get: Platforms['get'];
export declare const can: Platforms['can'];
export declare const names: Platforms['names'];
export declare const channelUrl: Platforms['channelUrl'];
export declare const fromUrl: Platforms['fromUrl'];
export declare const refresh: Platforms['refresh'];
export declare const state: Platforms['state'];
/** A list with its own state (tests, or a copy of your own). */
export declare function createPlatforms(opts?: { copy?: { abilities?: string[]; platforms: unknown[] }; now?: () => number }): Platforms;
/** OpenRestream's answer as the list the SDK uses, or null when it is not one. */
export declare function readDocument(doc: unknown): { abilities: readonly string[]; platforms: readonly Platform[] } | null;
/** Lowercase, without accents, marks or spaces. */
export declare function fold(s: unknown): string;
