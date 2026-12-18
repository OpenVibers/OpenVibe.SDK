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
/** Mute one key (within its service — a keyed mute REQUIRES the service) or a whole type, for
 * the person. `userToken` is that person's own access token (required when the client carries a
 * service token; a principal-shaped token is refused client-side). */
export type MuteInput =
    | { key: string; service: string; type?: string; userToken?: string }
    | { type: string; key?: undefined; service?: string; userToken?: string };

/** Arguments of mcpCall('notifications_mute', args): typed dispatch. A keyed mute requires its
 * service. The person's identity is NEVER an argument: it arrives as McpContext.userToken. */
export type MuteToolArgs =
    | { operation: 'mute' | 'unmute'; key: string; service: string; type?: string }
    | { operation: 'mute' | 'unmute'; type: string; key?: undefined; service?: string };

/** The authenticated request context around an MCP call: identity lives here, outside the
 * tool arguments (a bearer is never a tool argument). */
export interface McpContext { userToken: string }

/** Who a keyed call is for: exactly one recipient selector (02:28 -- a call with
 * neither is a compile error, matching the runtime's TypeError). */
export type RecipientArgs = { subject_id: string; user_id?: undefined } | { user_id: number | string; subject_id?: undefined };

/** Arguments of mcpCall('notifications_upsert', args) in the tools' snake_case wire shape. */
export type UpsertToolArgs = {
    key: string;
    type?: string; title?: string; message?: string | null; url?: string;
    category?: string; priority?: string; icon?: string; service?: string;
    state?: 'active' | 'resolved'; severity?: 'info' | 'warning' | 'error' | null;
    actions?: Array<Record<string, unknown>> | null; expires_at?: string | null;
} & RecipientArgs;
/** Arguments of mcpCall('notifications_resolve', args). */
export type ResolveToolArgs = { key: string; expires_at?: string } & RecipientArgs;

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
    /** Callable MCP dispatch, typed per tool (no untyped fallback: a mistyped call is a
     * compile error, not a silent pass-through). The mute tool's identity arrives as the
     * REQUIRED McpContext -- never in the arguments. */
    mcpCall(name: 'notifications_mute', args: MuteToolArgs, ctx: McpContext): Promise<Record<string, unknown>>;
    mcpCall(name: 'notifications_upsert', args: UpsertToolArgs): Promise<UpsertResult>;
    mcpCall(name: 'notifications_resolve', args: ResolveToolArgs): Promise<ResolveResult>;
}
export declare function createNotificationsClient(client: OpenVibeClient, opts?: { baseUrl?: string }): NotificationsClient;
