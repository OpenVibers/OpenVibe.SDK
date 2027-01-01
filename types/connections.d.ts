/** openvibe-sdk/connections: a person's linked outside accounts on OpenVibe.Network (plan-restream-accounts-1220 B1) —
 *  the places whose `link` is on in openvibe-sdk/platforms and custom ingest endpoints behind one list, with per-site grants. The
 *  credential is write-only: views answer has_secret, never the secret. */
import type { OpenVibeClient } from './core';

type Opts = { signal?: AbortSignal };
export type ConnectionState = 'linked' | 'needs_sign_in' | 'error' | 'disabled';
export type ConnectionStatus = 'authorized' | 'needs_sign_in' | 'error' | 'disabled' | 'unconfigured' | 'unknown';
export type ConnectionNextStep = 'none' | 'sign_in_again' | 'turn_on' | 'wait_for_operator';
export const STATUSES: readonly ConnectionStatus[];
export const NEXT_STEPS: Readonly<Record<ConnectionStatus, ConnectionNextStep>>;
export interface Connection {
    id: number; platform: string; account_id: string; label: string | null; avatar: string | null;
    scopes: string[]; state: ConnectionState; has_secret: boolean;
    /** What the connection can do right now, and the one plain step to offer next. */
    status: ConnectionStatus; next_step: ConnectionNextStep;
    /** Older Network servers can omit the credential state fields. */
    secret_state?: 'present' | 'cleared' | 'unreadable';
    secret_unreadable?: boolean;
    created_at: string; updated_at: string; used_at: string | null;
}
export interface ConnectionGrant {
    site: string; platform: string; capability: string; created_at: string; revoked_at: string | null;
}
export interface ConnectionCreate {
    platform: string; account_id: string | number; /** write-only: sent once at create, never read back */
    secret: string; label?: string; avatar?: string; scopes?: string[]; state?: ConnectionState | null;
}
export interface ConnectionPatch {
    label?: string | null; avatar?: string | null; scopes?: string[]; state?: ConnectionState | null;
    /** Replace the credential in place (null/'' clears it server-side too). */
    secret?: string | null;
    /** Drop the stored credential. */
    clear_secret?: boolean;
}
export interface ConnectionsClient {
    list(opts?: Opts & { platform?: string }): Promise<{ connections: Connection[] }>;
    create(fields: ConnectionCreate, opts?: Opts): Promise<{ connection: Connection }>;
    update(id: number, patch: ConnectionPatch, opts?: Opts): Promise<{ connection: Connection }>;
    /** A missing link returns Network’s 404. An unconfirmed write throws connections.outcome_unknown. */
    remove(id: number, opts?: Opts): Promise<{ deleted: true; id: number }>;
    grants: {
        list(opts?: Opts): Promise<{ grants: ConnectionGrant[] }>;
        create(req: { site: string; platform: string }, opts?: Opts): Promise<{ grant: ConnectionGrant }>;
        /** A missing grant returns Network’s 404. An unconfirmed write throws connections.outcome_unknown. */
        revoke(site: string, platform: string, opts?: Opts): Promise<{ revoked: true; site: string; platform: string; capability: string }>;
    };
    /** The same client acting for one person (sends X-OV-Subject): for a site holding that person's grant. */
    forPerson(subject: string): DelegatedConnectionsClient;
}
export type DelegatedConnectionsClient = Omit<ConnectionsClient, 'grants'>;
export function createConnectionsClient(
    client: OpenVibeClient,
    options: { baseUrl?: string; subject: string },
): DelegatedConnectionsClient;
export function createConnectionsClient(
    client: { json(opts: Record<string, unknown>): Promise<any> },
    options?: { baseUrl?: string; subject?: undefined },
): ConnectionsClient;
