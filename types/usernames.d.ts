import type { OpenVibeClient } from './core';

export interface UsernamePolicy {
    cooldown_days: number;
    recovery_days: number;
    reservation_days: number;
    min_length: number;
    max_length: number;
}
export interface UsernameSnapshot {
    subject_id: string;
    identity_version: number;
    username: string;
    /** Case-preserving spelling of username, not a second name. */
    display_name: string;
}
export interface UsernameStatus extends UsernameSnapshot {
    enabled: boolean;
    can_change: boolean;
    server_now: string;
    next_change_at: string | null;
    policy: UsernamePolicy;
    recovery: { username: string; expires_at: string } | null;
    reservations: Array<{ username: string; expires_at: string | null }>;
    replayed?: true;
}
export interface UsernameAvailability {
    kind: 'noop' | 'capitalization' | 'rename' | 'recovery';
    available: boolean;
    error?: string;
}
export interface UsernameResolution extends Omit<UsernameSnapshot, 'username'> {
    current: string;
    network_id: number;
    renamed: boolean;
}
export interface UsernameGuard {
    subject_id: string;
    identity_version: number;
    idempotency_key: string;
}
type Options = { signal?: AbortSignal };
export interface UsernameClient {
    policy(options?: Options): Promise<UsernamePolicy>;
    status(options?: Options): Promise<UsernameStatus>;
    availability(username: string, options?: Options): Promise<UsernameAvailability>;
    /** Only a case-only change or no-op may omit confirmation. */
    change(input: UsernameGuard & { username: string; confirm?: true }, options?: Options): Promise<UsernameStatus>;
    recover(input: UsernameGuard & { confirm: true }, options?: Options): Promise<UsernameStatus>;
    resolve(name: string, options?: Options): Promise<UsernameResolution | null>;
}
export declare function createUsernameClient(client: OpenVibeClient, options?: { baseUrl?: string }): UsernameClient;
export declare function normalizeUsername(name: unknown, policy?: Pick<UsernamePolicy, 'min_length' | 'max_length'>): string | null;
export declare function displayUsername(username: string, preferred?: unknown): string;
export declare function profilePath(identity: { subject_id: string; username?: string } | { username: string; subject_id?: never }): string;
