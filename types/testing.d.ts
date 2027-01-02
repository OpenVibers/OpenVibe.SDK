import type { FetchLike, EventEnvelope, Capability, ServiceManifest, ModuleNamespace } from './core';
import type { ToolDescriptor } from './contracts';

type Origin = 'network' | 'events' | 'media' | 'community' | 'tools';
export interface MockGrant { capability: string; audience: string; namespaces?: string[]; }
export interface MockUser { id: number | string; subject_id: string; username: string; display_name?: string; role?: string; legacy: Array<{ system: string; type?: string; id: string | number }>; }
export interface MockAppSpec {
    /** app_<ULID>; generated when omitted (addApp). */
    id?: string;
    /** prj_<ULID>; a project is created when omitted or unknown. */
    project?: string;
    name?: string;
    env?: 'sandbox' | 'production';
    environment?: 'sandbox' | 'production';
    type?: 'confidential' | 'public';
    /** Confidential apps: the client secret (generated when omitted). */
    secret?: string;
    redirectUris?: string[];
    /** Approved grants: capability ids (audience openvibe.<owner>) or { capability, audience }. */
    grants?: Array<string | { capability: string; audience?: string }>;
}
export interface MockProjectSpec {
    name?: string;
    owner?: string;
    /** subject -> role. A project with an owner or members lets only them authorize its sandbox apps. */
    members?: Record<string, 'owner' | 'admin' | 'developer' | 'viewer'>;
    /** '*' (default for projects declared here) or capability ids. */
    allowance?: '*' | string[];
    environmentPolicy?: 'sandbox' | 'sandbox+production';
}
export interface MockJobContext {
    input: Record<string, unknown>;
    files: Array<{ name: string; type: string; bytes: Uint8Array }>;
    progress(percent: number, message?: string | null): Promise<void>;
    readonly cancelled: boolean;
}
export interface MockToolContext {
    input: Record<string, unknown>;
    files: Array<{ name: string; type: string; bytes: Uint8Array }>;
    /** Who runs it: owner null for an anonymous caller; tier anonymous | user | service | app. */
    caller: { owner: string | null; tier: string };
    signal: AbortSignal;
}
/** An inline tool's handler returns { data } or { text } (a string is text); a job tool's handler is a job handler. */
export type MockToolHandler =
    | ((ctx: MockToolContext) => Promise<{ data?: Record<string, unknown>; text?: string } | string>)
    | ((ctx: MockJobContext) => Promise<{ data?: Record<string, unknown>; files?: Array<{ name?: string; mime?: string; bytes?: Uint8Array | string }> } | void>);
export interface MockPlatformOptions {
    origins?: Partial<Record<Origin, string>>;
    issuer?: string;
    contractsVersion?: string;
    clients?: Record<string, { secret: string; grants?: Array<MockGrant | [string, string, string[]?]>; redirectUris?: string[] }>;
    /** Developer apps by id (app_<ULID>). */
    apps?: Record<string, Omit<MockAppSpec, 'id'>>;
    /** Developer projects by id (prj_<ULID>). */
    projects?: Record<string, MockProjectSpec>;
    /** Audiences a sandbox app may get tokens for (Network DEV_SANDBOX_AUDIENCES). Default: any. */
    sandboxAudiences?: string[];
    /**
     * Audiences or capability ids whose mock services accept env=sandbox tokens (or true). Default:
     * none. Media (on /api/v1/<project_id>/files) and Events (on the events.app.* routes) accept
     * sandbox app tokens regardless, as in production.
     */
    acceptSandbox?: true | string[];
    /** Allowance of projects created through /api/v1/projects. Default: the whole catalog (Network: empty). */
    defaultAllowance?: string[];
    users?: Array<Partial<MockUser>>;
    mediaApps?: Record<string, { apiKey?: string }>;
    namespaces?: ModuleNamespace[];
    capabilities?: Capability[];
    services?: ServiceManifest[];
    realtimeRetryMs?: number;
    /** Media quotas of developer-project tenants in MB (Media's defaults: production 1024, sandbox 100). */
    mediaQuotaMb?: { production?: number; sandbox?: number };
    /** Lifetime of signed sandbox file URLs, 30..3600 s (default 300, like Media). */
    mediaSignedUrlTtlS?: number;
    /** Tools satellites that also answer /api/v1/jobs. Default: DEFAULT_TOOLS_SATELLITES. */
    toolsSatellites?: string[];
    /** Serve Tools jobs at origins.tools (the gateway facade: it also sees the satellites' jobs) and the satellites (each keeps its own jobs). */
    jobs?: boolean | { stepMs?: number; handlers?: Record<string, (ctx: MockJobContext) => Promise<{ data?: Record<string, unknown>; files?: Array<{ name?: string; mime?: string; bytes?: Uint8Array | string; data?: Uint8Array | string }> } | void>> };
    /**
     * The Tools platform API on origins.tools (implies the jobs facade there): GET /api/v1/tools[/:id[/schema]]
     * and POST /api/v1/tools/:id/run. Defaults: dns, jsonminify, png, port, yt, protectpdf.
     */
    tools?: boolean | {
        stepMs?: number;
        /** Added to the defaults; the same id replaces one. */
        descriptors?: ToolDescriptor[];
        handlers?: Record<string, MockToolHandler>;
        /** What { media_id } references read. */
        mediaObjects?: Record<string, { name?: string; type?: string; data?: Uint8Array | string }>;
    };
    /** fetch used by deliverEvents() (default: the global fetch). */
    deliveryFetch?: FetchLike;
}
export interface DeliveryAttempt { subscription_id: string; event_id: string; seq: number; attempt: number; status: number | null; outcome: 'delivered' | 'retry' | 'dead'; error?: string; }
export interface MockPlatform {
    fetch: FetchLike;
    origins: Record<Origin, string>;
    /** Every origin that answers /api/v1/jobs: origins.tools (the gateway facade) and the satellites. */
    toolsOrigins: string[];
    /** Add or replace a tool (with { tools }); returns the stored descriptor. */
    addTool(descriptor: ToolDescriptor, handler?: MockToolHandler): ToolDescriptor;
    /** A Media object that { media_id } run references read -> its med_ id. */
    addMediaObject(obj?: { id?: string; name?: string; type?: string; data?: Uint8Array | string }): string;
    issuer: string;
    keys: { privateKey: object; publicKey: object; jwks: { keys: object[]; public_key: string; algorithm: 'RS256' } };
    signUserToken(user: MockUser | string, opts?: { expiresInSec?: number; audience?: string[] }): string;
    signServiceToken(clientId: string, opts: { audience: string; capabilities?: string[]; namespaces?: string[]; expiresInSec?: number }): string;
    signAppToken(appId: string, opts: { audience: string; capabilities?: string[]; projectId?: string; env?: 'sandbox' | 'production'; onBehalfOf?: string; expiresInSec?: number }): string;
    addClient(id: string, client: { secret: string; grants?: Array<MockGrant | [string, string, string[]?]>; redirectUris?: string[] }): void;
    addUser(user?: Partial<MockUser>): MockUser;
    addApp(spec?: MockAppSpec): { id: string; clientId: string; projectId: string; env: 'sandbox' | 'production'; type: 'confidential' | 'public'; secret?: string };
    /** Returns the project id. */
    addProject(spec?: MockProjectSpec & { id?: string }): string;
    /** What the Network does after the account chooser: returns an authorization code. */
    authorize(opts: { clientId: string; redirectUri: string; subjectId?: string; codeChallenge?: string; codeChallengeMethod?: 'S256'; scope?: string | string[]; audience?: string }): string;
    /** Who GET /oauth/authorize signs in as, and whether they continue ('allow', default) or decline ('deny'). */
    setAuthorization(opts: { subjectId?: string | null; decision?: 'allow' | 'deny' }): void;
    stats: { tokenRequests: number; requests: Array<{ method: string; url: string; headers: Record<string, string> }>; deliveries: DeliveryAttempt[] };
    state: {
        /** project_id/env are set for developer-app events (null/'production' for first-party ones). */
        events: Array<{ seq: number; event: EventEnvelope; publisher: string; project_id: string | null; env: 'sandbox' | 'production' }>;
        subscriptions: Map<string, any>; modules: Map<string, any>;
        /** `${tenant}|${key}`; tenant is a Media app id, prj_… or prj_…-sandbox. */
        files: Map<string, any>;
        mediaTenants: Map<string, { id: string; project_id: string; env: 'sandbox' | 'production'; quota_bytes: number }>;
        users: Map<string, MockUser>; checkpoints: Map<string, { cursor: number; updated_at: string }>; apps: Map<string, any>; projects: Map<string, any>; jobs: Map<string, any>;
        tools: Map<string, ToolDescriptor>;
    };
    /**
     * Store an event as if published. A publisher `app:<id>` of a registered app stores it as that
     * app's event (its project and env); or pass { projectId, env }.
     */
    publishEvent(envelope: Partial<EventEnvelope> & Pick<EventEnvelope, 'event_type' | 'source' | 'actor' | 'subject'>, publisher?: string, meta?: { projectId?: string; env?: 'sandbox' | 'production' }): { event_id: string; seq: number; duplicate: boolean };
    /** Retention: drop stored events with seq <= throughSeq; returns how many. */
    pruneEvents(throughSeq: number): number;
    /** Play the Events delivery worker once (signed POSTs to subscription endpoints). */
    deliverEvents(opts?: { fetch?: FetchLike; subscriptionId?: string; timeoutMs?: number }): Promise<{ delivered: number; failed: number; dead: number; attempts: DeliveryAttempt[] }>;
    startDeliveries(opts?: { intervalMs?: number; fetch?: FetchLike; subscriptionId?: string; timeoutMs?: number }): { stop(): Promise<void> };
    dropRealtime(): void;
    dropJobStreams(): void;
}
export declare function createMockPlatform(opts?: MockPlatformOptions): MockPlatform;
export declare const DEFAULT_ORIGINS: Record<Origin, string>;
/** https://img.openvibe.tools, https://audio.openvibe.tools, https://docs.openvibe.tools */
export declare const DEFAULT_TOOLS_SATELLITES: string[];
/** Capability ids a developer app can be granted in openvibe-contracts v0.28.0 (public + active). */
export declare const DEFAULT_APP_CATALOG: string[];

import type { Db } from './db';
import type { Valkey } from './valkey';
export interface TestDb {
    db: Db;
    store: 'pglite' | 'postgresql';
    schema?: string;
    /** Another pooled handle on the same database (a second process); null on PGlite. */
    open: ((o?: object) => Db) | null;
    /** DATABASE_URL for a spawned process (the service role through PgBouncer); null on PGlite. */
    url: string | null;
    /** DATABASE_DIRECT_URL for a spawned process (the owner, direct: its boot's migrate); null on PGlite. */
    directUrl: string | null;
    /** PGlite: loaded from the migrated snapshot ('hit'), made it ('built'), or migrated without one ('off'); always 'off' on store pg. */
    snapshot: 'hit' | 'built' | 'off';
    /** How long the setup took, in ms. */
    setupMs: number;
    close(): Promise<void>;
}
/** A migrated database for one test run: PGlite, or (store 'pg') roles and a schema of its own on the containers. */
export declare function createTestDb(opts?: {
    migrations?: string;
    /** Runs once after the migrations with the schema owner's rights on both stores; on PGlite its rows are part of the snapshot. */
    seed?: (db: Db) => Promise<void> | void;
    /** Part of the snapshot key: change it when the seed changes (default: the seed function's source). */
    seedKey?: string;
    store?: 'pglite' | 'pg' | string; service?: string; max?: number; log?: object;
}): Promise<TestDb>;
export declare function createTestValkey(opts?: { prefix?: string }): Valkey | null;
export declare function pgAvailable(): boolean;
export declare function valkeyAvailable(): boolean;

/** What happened in one route x method x identity cell. */
export type CrawlOutcome = 'answered' | 'refused' | 'timed_out' | 'unreadable' | 'missed';
export interface CrawlIdentity {
    /** Sent as Authorization: Bearer <token> unless headers already carry an Authorization header. */
    token?: string;
    /** Sent as the Cookie header unless headers already carry Cookie. */
    cookie?: string;
    /** Extra request headers; arrays are sent as repeated headers. */
    headers?: Record<string, string | string[]>;
}
export interface CrawlRoute {
    /** Uppercase HTTP method; router.all expands to GET, HEAD, POST, PUT, PATCH, DELETE and OPTIONS. */
    method: string;
    /** Full path template (mount prefix + route path), or the synthesized concrete path for a RegExp route. */
    path: string;
    /** Concrete paths generated from fixtures (empty when a required fixture is missing). */
    paths: string[];
    /** The original route path string, array element or RegExp source. */
    source?: string;
}
export type CrawlFixtureValue = string | number | ReadonlyArray<string | number>;
export interface CrawlFixtures {
    /** Path parameter values (or arrays to try variants); a function answers per parameter name. */
    params?: Record<string, CrawlFixtureValue> | ((name: string, route: CrawlRoute) => CrawlFixtureValue | undefined);
    /** Query string or query parameters appended to every concrete path. */
    query?: string | Record<string, string | number | boolean>;
    /** Common headers for every request (identity headers win; write headers are applied too). */
    headers?: Record<string, string>;
    /** JSON body (or raw string) for writes; defaults to {}. */
    body?: unknown | ((route: CrawlRoute, identity: string) => unknown);
    /** Paths for RegExp routes and mounts and a content type per route; a function answers per route (method null for a mount). */
    routes?: ReadonlyArray<CrawlRouteFixture> | ((route: { method: string | null; path: string; source: string | RegExp }) => Omit<CrawlRouteFixture, 'route' | 'method'> | undefined);
}
export interface CrawlRouteFixture {
    /** The route's RegExp (same source and flags), its String(), or a string route's full template as in report.routes. */
    route: RegExp | string;
    /** Only for these methods (routes only; a mount ignores it). */
    method?: string | ReadonlyArray<string>;
    /** A path the RegExp matches, relative to the route's router (the walker adds mount prefixes); RegExp routes and mounts only. */
    path?: string;
    /** Several such paths; each is asked. */
    paths?: ReadonlyArray<string>;
    /** Content-Type of this route's writes (wins over headers); an object body is sent as name=value pairs for application/x-www-form-urlencoded, JSON otherwise. */
    contentType?: string;
}
export interface CrawlUnfixtured {
    kind: 'route' | 'mount';
    /** The route's method, or '*' for a mount. */
    method: string;
    /** String(RegExp). */
    source: string;
    /** The made-up path that was asked, or null when none could be made (that route is also missed). */
    path: string | null;
}
export type CrawlSecrets = Record<string, string> | Record<string, Record<string, string>> | ((identity: string) => Record<string, string>);
export interface CrawlWritesOptions {
    /** Origin header on writes; defaults to the temporary server's own origin. */
    origin?: string;
    /** Extra headers on write requests. */
    headers?: Record<string, string>;
    /** Write body instead of fixtures.body; a function receives the route and identity name. */
    body?: unknown | ((route: CrawlRoute, identity: string) => unknown);
}
export interface CrawlRoutesOptions {
    /** Identity name -> bearer token string, { token, cookie, headers } or null/{} for anonymous. */
    identities?: Record<string, string | CrawlIdentity | null>;
    fixtures?: CrawlFixtures | Record<string, CrawlFixtureValue> | ((name: string, route: CrawlRoute) => CrawlFixtureValue | undefined);
    /** Secret name -> value (global), identity -> secret names/values, or a per-identity function. Never returned by value. */
    secrets?: CrawlSecrets;
    /** true/undefined crawls writes with the site's Origin; false omits write methods; object configures them. */
    writes?: boolean | CrawlWritesOptions;
    /** Whole-request deadline in ms (default 2000). */
    timeoutMs?: number;
    /** SSE body byte limit before the stream is closed (default 65536). */
    streamLimitBytes?: number;
    /** SSE read time limit in ms before the stream is closed (default 250). */
    streamLimitMs?: number;
}
export interface CrawlLeakDetail {
    /** Secret name only; values never appear in the report. */
    name: string;
    where: 'body' | 'headers';
}
export interface CrawlRedirect {
    /** Location header, redacted if it contained a secret value; null when missing. */
    location: string | null;
    /** Whether Location resolves to the app's own origin. */
    sameOrigin: boolean;
    /** Missing or unparseable Location (cell outcome unreadable). */
    malformed: boolean;
}
export interface CrawlStream {
    /** True when walking stopped at a byte/time limit rather than the server ending. */
    bounded: boolean;
    truncated: boolean;
    bytes: number;
}
export interface CrawlCell {
    identity: string;
    method: string;
    /** Route path template. */
    route: string;
    /** Concrete path requested, or null when the cell was not really asked. */
    path: string | null;
    outcome: CrawlOutcome;
    status: number | null;
    asked: boolean;
    /** Leaked secret names only. */
    leaks: string[];
    leakDetails: CrawlLeakDetail[];
    redirect: CrawlRedirect | null;
    stream: CrawlStream | null;
    error: string | null;
}
export interface CrawlRoutesReport {
    /** True only when every cell was really asked (no missed cells); leaks/statuses are findings, not ok. */
    ok: boolean;
    routes: CrawlRoute[];
    identities: string[];
    /** RegExp routes and mounts without a fixture in fixtures.routes, each named with the path the walker made up. */
    unfixtured: CrawlUnfixtured[];
    cells: CrawlCell[];
    /** Unique leaked secret names across all cells. */
    leaked: string[];
    /** Cells that were not really asked (outcome missed), also fails ok. */
    missed: CrawlCell[];
    failures: string[];
    /** Throws the failures when !ok; returns the report when ok. */
    assert(): CrawlRoutesReport;
}
/** Walk every mounted route x method of an Express 4 app as every identity, checking secrets and coverage. */
export declare function crawlRoutes(app: unknown, options?: CrawlRoutesOptions): Promise<CrawlRoutesReport>;
