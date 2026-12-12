import type { OpenVibeClient } from './core';

/** One confirmed kind on the person's account. */
export interface Confirmation {
    confirmed_at: string;
    version: number;
}

export interface ConfirmationsClient {
    /** Every kind the person confirmed ('adult' is the account's 18+ flag). */
    list(): Promise<Record<string, Confirmation>>;
    /** Whether the person confirmed this kind (at least this version of the question). */
    has(kind: string, opts?: { version?: number }): Promise<boolean>;
    /** Record a confirmation; site is where it was asked, version the question's version. */
    confirm(kind: string, opts?: { site?: string; version?: number }): Promise<{ kind: string; confirmed: true; confirmed_at: string }>;
    /** Withdraw it. */
    withdraw(kind: string): Promise<{ kind: string; confirmed: false }>;
}
export declare const KIND_RE: RegExp;
export declare function createConfirmationsClient(client: OpenVibeClient, opts?: { baseUrl?: string }): ConfirmationsClient;
