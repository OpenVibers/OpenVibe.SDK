import type { OpenVibeClient } from './core';

/** network.notification-push-request@1 fields, minus the recipient (push() resolves it). */
export interface NotificationFields {
    type?: string;
    title?: string;
    message?: string | null;
    url?: string;
    category?: 'service' | 'social' | 'system' | string;
    priority?: 'low' | 'normal' | 'high' | 'critical' | string;
    icon?: string;
    rich_content?: Record<string, unknown>;
    service?: string;
    [field: string]: unknown;
}
export type PushInput = ({ subjectId: string; userId?: undefined } | { userId: number | string; subjectId?: undefined }) & NotificationFields;
export type PushResult = { sent: true; skipped: boolean } | { sent: false; reason: 'unknown_subject' };

/** Keyed fields on top of the push fields (network.notification-upsert-request@1). */
export interface KeyedFields extends NotificationFields {
    /** Per-recipient upsert key, e.g. 'stream-no-sound:alice'. Same key + recipient = same row. */
    key: string;
    /** active (default) or resolved; an active upsert reactivates a resolved row. */
    state?: 'active' | 'resolved';
    /** Styling severity, distinct from delivery priority. */
    severity?: 'info' | 'warning' | 'error' | null;
    /** Buttons on the notice, e.g. [{ label: 'Fix it', url }]: at most 4. */
    actions?: Array<Record<string, unknown>> | null;
    expires_at?: string | null;
}
export type UpsertInput = ({ subjectId: string; userId?: undefined } | { userId: number | string; subjectId?: undefined }) & KeyedFields;
export type UpsertResult =
    | { sent: true; created: boolean; notification: Record<string, unknown> }
    | { sent: false; reason: 'muted'; key: string }
    | { sent: false; reason: 'unavailable' | 'unknown_subject' };
export type ResolveInput = ({ subjectId: string; userId?: undefined } | { userId: number | string; subjectId?: undefined }) & { key: string; expiresAt?: string };
export type ResolveResult =
    | { resolved: true; notification: Record<string, unknown> }
    | { resolved: false; reason: 'not_found' | 'unknown_subject' };
/** Mute one key or type for the token's person (call on a client carrying their access token). */
export interface MuteInput { key?: string; type?: string }

/** An MCP tool descriptor (openvibe-sdk/mcp list results carry these). */
export interface McpTool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
}
export declare const MCP_TOOLS: McpTool[];

export interface NotificationsClient {
    push(input: PushInput): Promise<PushResult>;
    upsert(input: UpsertInput): Promise<UpsertResult>;
    resolve(input: ResolveInput): Promise<ResolveResult>;
    /** The person's own "Don't remind me" (their access token's client); resolves still land. */
    mute(input: MuteInput): Promise<Record<string, unknown>>;
    unmute(input: MuteInput): Promise<Record<string, unknown>>;
    mcpTools: McpTool[];
}
export declare function createNotificationsClient(client: OpenVibeClient, opts?: { baseUrl?: string }): NotificationsClient;
