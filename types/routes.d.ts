/** openvibe-sdk/routes: open a connection on a route from the best healthy location (Node only). A refusal (401, 403,
 *  429, a ban) pauses the whole route and no other location is tried; signed-in traffic uses official locations only. */
import type { Agent } from 'node:http';
import type { Socket } from 'node:net';
import type { EventEmitter } from 'node:events';

export type RouteStrategy = 'failover' | 'rolling' | 'nearest' | 'sticky' | 'spread';
export type RouteLocation = { id: string; kind?: 'node' | 'hosted' | 'direct'; label?: 'official' | 'community' | 'yours'; region?: string;
    weight?: number; drain?: boolean; state?: 'ok' | 'slow' | 'down' | 'refused'; breaker_until?: string | null; connect_ms?: number | null };
export type Route = { name: string; title?: string; kind?: 'tunnel' | 'connector'; strategy?: RouteStrategy; when_none?: 'direct' | 'wait';
    allow: { host: string; ports?: number[] }[]; locations: RouteLocation[]; enabled?: boolean; roll_minutes?: number;
    /** Every connection on the route goes out through official locations and direct only. */
    official_only?: boolean; revision?: number;
    paused?: { code: string; reason: string; at: string; status?: number | null; location?: string } | boolean | null };
/** What a caller sees of a location: never its address or the person behind it. */
export type ShownLocation = { id: string; label: 'official' | 'community' | 'yours' | null; region: string | null };
export type RouteDial = (o: { route: string; location: ShownLocation; host: string; port: number; credential: string | null;
    relay_url?: string | null; session_id?: string | null; expires_at?: string | null; signal: AbortSignal }) => Promise<Socket>;
export type RouteHealth = { location: string; state: 'ok' | 'slow' | 'down' | 'refused'; connect_ms: number | null; failures: number;
    open_until: number | null; last_good: number | null };
export type RouteEvent = { event_type?: string; source?: string; subject?: { type?: string; id?: string };
    payload?: { name?: string; route?: string; reason?: string; code?: string; change?: string; revision?: number };
    type?: string; data?: { name?: string; reason?: string } };
export type OpenOptions = { host: string; port: number; signedIn?: boolean; key?: string | null; exclude?: string[] };

export interface RoutedWebSocket extends EventEmitter {
    location?: ShownLocation;
    /** Open the next location, then close the old one after the overlap; true when it moved. */
    roll(): Promise<boolean>;
    send(data: unknown): void;
    /** The other side said stop: pause the route and close. */
    refused(reason: string): void;
    close(): void;
}

export interface Routes {
    open(name: string, opts: OpenOptions): Promise<{ socket: Socket; location: ShownLocation }>;
    fetch(name: string, input: string | URL, init?: RequestInit & { signedIn?: boolean; key?: string }): Promise<Response>;
    agent(name: string, opts?: { secure?: boolean; signedIn?: boolean; key?: string | null; exclude?: string[];
        onLocation?: (l: ShownLocation) => void }): Agent & { location?: ShownLocation };
    webSocket(name: string, url: string, opts: { WebSocket: new (url: string, o: Record<string, unknown>) => unknown;
        key?: (data: any) => string | number | null | undefined; headers?: Record<string, string>; signedIn?: boolean;
        stickyKey?: string | null; rollMs?: number | null; remember?: number; options?: Record<string, unknown> }): RoutedWebSocket;
    /** network.route.changed reads the route again; its change `paused` pauses the route here and only its change `resumed`
     *  (or the short form) lifts the local pause, in revision order. network.route.refused pauses it. An Events envelope counts only when its source is network.
     *  True when the event was used. */
    handleEvent(event: RouteEvent | { event: RouteEvent }): boolean;
    resume(name: string): void;
    health(name: string): RouteHealth[];
    paused(name: string): { reason: string; at: number } | null;
}

export declare function createRoutes(opts: {
    client: { json(o: Record<string, unknown>): Promise<any> };
    dial?: RouteDial | null; direct?: ((o: { host: string; port: number }) => Promise<Socket>) | null;
    lookup?: (host: string, o: { all: true }) => Promise<{ address: string; family?: number }[]>;
    defaults?: Record<string, Omit<Route, 'name'>>; cacheMs?: number; connectTimeoutMs?: number; slowMs?: number; overlapMs?: number;
    now?: () => number; random?: () => number;
}): Routes;
