/** openvibe-sdk/broadcast: OpenVibe.Media's canonical-broadcast owner reads. */
type Opts = { signal?: AbortSignal };
export interface BroadcastListItem {
    object_id: string;
    revision: number;
    [key: string]: unknown;
}
export interface BroadcastPart {
    [key: string]: unknown;
}
export interface BroadcastGap {
    [key: string]: unknown;
}
export interface BroadcastHealth {
    object_id: string;
    [key: string]: unknown;
}
export interface BroadcastEventPage {
    [key: string]: unknown;
}
export interface BroadcastClient {
    list(opts?: Opts & { limit?: number; before?: string }): Promise<{ broadcasts: BroadcastListItem[]; next_before: string | null }>;
    get(objectId: string, opts?: Opts): Promise<BroadcastListItem>;
    parts(objectId: string, opts?: Opts): Promise<{ object_id: string; revision: number; parts: BroadcastPart[]; gaps: BroadcastGap[] }>;
    health(objectId: string, opts?: Opts): Promise<BroadcastHealth>;
    events(objectId: string, opts?: Opts & { limit?: number; cursor?: string }): Promise<BroadcastEventPage>;
}
export function createBroadcastClient(client: { json(opts: Record<string, unknown>): Promise<any> }, options?: { baseUrl?: string }): BroadcastClient;
