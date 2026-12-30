import type { OpenVibeClient, EventEnvelope } from './core';

/** What a producer passes: event_id, timestamp, source, version, payload and trace_id are filled in. */
export type EventInput = Omit<EventEnvelope, 'event_id' | 'timestamp' | 'source' | 'version' | 'payload'> & Partial<Pick<EventEnvelope, 'event_id' | 'timestamp' | 'source' | 'version' | 'payload'>>;
/** `cursor` is the event's position; `pruned` (no cursor) answers a repeat whose stored copy retention removed. */
export interface PublishResult { event_id: string; cursor?: string; duplicate: boolean; pruned?: true; }
export interface StoredEvent { cursor: string; event: EventEnvelope; }
export interface Gap { from_seq: number; to_seq: number; reason?: string; latest_seq?: number; }
/** A position is only ever an opaque cursor: `next_cursor` to read on, `latest_cursor` for the head. */
export interface EventsPage { events: StoredEvent[]; next_cursor: string; latest_cursor: string; gap?: Gap; }
/** A stored checkpoint: `cursor` is the opaque cursor as it was stored, null when none is. */
export interface Checkpoint { consumer: string; topic: string; cursor: string | null; carrier: string | null; updated_at: string | null; }
export interface Subscription {
    id: string;
    consumer: string;
    topic_pattern: string;
    endpoint: string;
    enabled: boolean;
    retry_policy: { max_attempts?: number; backoff_ms?: number[] } | null;
    /** Only in the create response. */
    secret?: string;
    [field: string]: unknown;
}
export interface CreateSubscription { topicPattern: string; endpoint: string; secret?: string; retryPolicy?: { max_attempts?: number; backoff_ms?: number[] }; }

export interface EventsClient {
    prepare(envelope: EventInput, opts?: { traceId?: string; now?: number }): EventEnvelope;
    publish(envelope: EventInput, opts?: { traceparent?: string }): Promise<PublishResult>;
    publish(envelopes: EventInput[], opts?: { traceparent?: string }): Promise<{ results: PublishResult[] }>;
    /** Without `after`, from the oldest retained event. */
    pull(opts?: { topic?: string | string[]; after?: string; limit?: number }): Promise<EventsPage>;
    /** onPage runs after every item of that page was yielded and handled: save page.next_cursor there. */
    iterate(opts?: { topic?: string | string[]; after?: string; limit?: number; maxPages?: number; onGap?: (gap: Gap) => void | Promise<void>; onPage?: (page: EventsPage) => void | Promise<void> }): AsyncGenerator<StoredEvent, void, unknown>;
    get(eventId: string): Promise<StoredEvent | null>;
    getCheckpoint(topic: string): Promise<Checkpoint>;
    /** `cursor` is an opaque cursor string (a page's next_cursor); anything else rejects. */
    setCheckpoint(topic: string, cursor: string, opts?: { carrier?: string }): Promise<Checkpoint>;
    subscriptions: {
        create(input: CreateSubscription): Promise<Subscription>;
        list(): Promise<Subscription[]>;
        get(id: string): Promise<Subscription | null>;
        disable(id: string): Promise<Subscription>;
        enable(id: string): Promise<Subscription>;
    };
    subscribe(input: CreateSubscription): Promise<Subscription>;
    deliveries(opts?: { status?: 'pending' | 'delivered' | 'failed' | 'dead'; subscriptionId?: string; afterSeq?: number; limit?: number }): Promise<{ deliveries: Array<Record<string, unknown>>; counts: Record<string, number> }>;
    replay(opts: { subscriptionId: string; fromSeq?: number; eventIds?: string[] }): Promise<{ subscription_id: string; queued: number }>;
}
export declare function createEventsClient(client: OpenVibeClient, opts?: { source?: string; baseUrl?: string }): EventsClient;

/** 'prj_01JAB…' -> 'p01jab…' (the second segment of a project's event types); null if not prj_<ULID>. */
export declare function projectKey(projectId: string): string | null;
/** 'app_01JAB…' or 'app:app_01JAB…' -> 'app-01jab…' (the app's event source); null if not an app id. */
export declare function appSource(appId: string): string | null;

/** An app event: event_type may be project-relative ('order.shipped'); actor and subject default to the app. */
export type AppEventInput = Omit<EventInput, 'actor' | 'subject'> & Partial<Pick<EventEnvelope, 'actor' | 'subject'>>;
export interface AppEventsClient {
    projectId: string;
    /** app_<ULID> */
    appId: string;
    /** p<lowercased project ULID> */
    projectKey: string;
    /** app-<lowercased app ULID> */
    source: string;
    /** app.<projectKey>. */
    prefix: string;
    /** A project-relative type or pattern -> the full one ('order.*' -> 'app.<key>.order.*'; '*' -> 'app.<key>.*'). */
    topic(name: string): string;
    prepare(envelope: AppEventInput, opts?: { traceId?: string; now?: number }): EventEnvelope;
    publish(envelope: AppEventInput, opts?: { traceparent?: string }): Promise<PublishResult>;
    publish(envelopes: AppEventInput[], opts?: { traceparent?: string }): Promise<{ results: PublishResult[] }>;
    /** topic is project-relative (default '*'); platformTopics are first-party patterns (public events only). */
    pull(opts?: { topic?: string | string[]; platformTopics?: string[]; after?: string; limit?: number }): Promise<EventsPage>;
    iterate(opts?: { topic?: string | string[]; platformTopics?: string[]; after?: string; limit?: number; maxPages?: number; onGap?: (gap: Gap) => void | Promise<void>; onPage?: (page: EventsPage) => void | Promise<void> }): AsyncGenerator<StoredEvent, void, unknown>;
    get(eventId: string): Promise<StoredEvent | null>;
    getCheckpoint(topic: string): Promise<Checkpoint>;
    /** `cursor` is an opaque cursor string (a page's next_cursor); anything else rejects. */
    setCheckpoint(topic: string, cursor: string, opts?: { carrier?: string }): Promise<Checkpoint>;
    subscriptions: {
        /** topicPattern is project-relative (default '*'); the endpoint must be public https. */
        create(input: Partial<CreateSubscription> & { endpoint: string }): Promise<Subscription>;
        list(): Promise<Subscription[]>;
        get(id: string): Promise<Subscription | null>;
        disable(id: string): Promise<Subscription>;
        enable(id: string): Promise<Subscription>;
    };
    subscribe(input: Partial<CreateSubscription> & { endpoint: string }): Promise<Subscription>;
    /** The unscoped client underneath. */
    events: EventsClient;
}
/**
 * Events for one developer app of one project (token: events.app.publish | read | subscribe).
 * onBehalfOf (usr_…, the token's on_behalf_of) makes that person the default actor.
 */
export declare function createAppEvents(client: OpenVibeClient, opts: { projectId: string; appId: string; onBehalfOf?: string; baseUrl?: string }): AppEventsClient;

type RawBody = string | Uint8Array | ArrayBufferView;
/** @deprecated v1 (no time in it: replayable); leaves in 1.0. Use signDeliveryHeaders / signDeliveryV2. */
export declare function signDelivery(rawBody: RawBody, secret: string): string;
/** @deprecated v1 (no time in it: replayable); leaves in 1.0. Use verifyDeliveryV2 / parseDelivery. */
export declare function verifyDelivery(rawBody: RawBody, signatureHeader: string | undefined | null, secret: string): boolean;
/** `t=<ts>,v2=<hex HMAC-SHA256 of "<ts>.<raw body>">`, the value of X-OpenVibe-Signature-V2 (timestamp in unix seconds, default now). */
export declare function signDeliveryV2(rawBody: RawBody, secret: string, timestamp?: number): string;
/** X-OpenVibe-Timestamp and X-OpenVibe-Signature-V2 for a delivery body, as Events sends them (now in ms). */
export declare function signDeliveryHeaders(rawBody: RawBody, secret: string, opts?: { now?: number }): {
    'X-OpenVibe-Timestamp': string;
    'X-OpenVibe-Signature-V2': string;
};
export interface DeliveryV2Options {
    /** Seconds the timestamp may be away from `now`, either way. Default 300. */
    toleranceSec?: number;
    /** The current time in ms. Default Date.now(). */
    now?: number;
}
/** Constant-time check of X-OpenVibe-Signature-V2 over the raw body, and of its timestamp (±toleranceSec). */
export declare function verifyDeliveryV2(rawBody: RawBody, headers: Record<string, any> | Headers, secret: string, opts?: DeliveryV2Options): boolean;
export interface ParseDeliveryOptions extends DeliveryV2Options {
    /** Refuse deliveries without X-OpenVibe-Signature-V2 (v1-only, replayable). Default true since 0.64.0; false accepts v1 (deprecated). A present v2 header must always verify. */
    requireV2?: boolean;
}
export declare function parseDelivery(rawBody: RawBody, headers: Record<string, any> | Headers, secret: string, opts?: ParseDeliveryOptions): { event: EventEnvelope; subscriptionId: string | null; attempt: number } | null;

export interface FlushStats { sent: number; failed: number; rejected: number; }

/** The PostgreSQL outbox (ADR-035) on an openvibe-sdk/db handle; several relays may share one table. */
export interface PgOutbox {
    schema(): string;
    ensureSchema(): Promise<unknown>;
    /** Pass the transaction handle db.tx gives you: the event exists if and only if the change commits. */
    enqueue(t: import('./db').Tx, envelope: EventInput, opts?: { traceparent?: string }): Promise<EventEnvelope>;
    flush(): Promise<FlushStats>;
    start(): void;
    stop(): Promise<unknown>;
    kick(): void;
    /** A row this process committed past enqueue: look now if the outbox rests (after empty looks), else keep the pace. */
    wake(): void;
    pending(): Promise<number | null>;
    rejected(): Promise<number | null>;
    prune(olderThanMs?: number): Promise<number>;
}
export declare function createPgOutbox(db: import('./db').Db, opts: {
    events: Pick<EventsClient, 'publish' | 'prepare'>;
    table?: string; batchSize?: number; intervalMs?: number; leaseMs?: number; backoffMs?: number[];
    now?: () => number; onError?: (err: unknown, row?: unknown) => void;
    /** Longest wait between empty looks (default 5000 ms; 0 is off: every look intervalMs after the last). Each empty look doubles the wait up to this; a find, kick(), a commit through enqueue or a retry coming due resets it. A row another process writes is seen within it. */
    idleMaxMs?: number;
}): PgOutbox;
export interface PgInbox {
    schema(): string;
    ensureSchema(): Promise<unknown>;
    once<T>(consumer: string, eventId: string, fn: (t: import('./db').Tx) => Promise<T>): Promise<{ duplicate: true } | { duplicate: false; result: T }>;
    seen(consumer: string, eventId: string): Promise<boolean>;
}
export declare function createPgInbox(db: import('./db').Db, opts?: { table?: string; now?: () => number }): PgInbox;
/** DDL for a service migration. */
export declare function outboxSchema(table?: string): string;
export interface ServiceOutboxOptions {
    db: import('./db').Db;
    /** The service id and event source, e.g. 'trade'. */
    source: string;
    /** The relay runs only with eventsUrl and clientSecret; otherwise rows wait and status().enabled is false. */
    eventsUrl?: string | null;
    networkInternalUrl?: string;
    clientId?: string | null;
    clientSecret?: string | null;
    table?: string;
    intervalMs?: number;
    /** Longest wait between empty looks (default 5000 ms; 0 is off); see createPgOutbox. */
    idleMaxMs?: number;
    now?: () => number;
    fetch?: import('./core').FetchLike;
    log?: Pick<Console, 'warn' | 'log'>;
    /** emit refuses a type not in this list. */
    eventTypes?: string[] | null;
    /** emit refuses an envelope this rejects (e.g. openvibe-contracts validate). */
    validate?: ((envelope: EventEnvelope) => { valid: boolean; errors?: Array<{ path?: string; message?: string }> }) | null;
    autoDiscover?: boolean;
    /** false: <source>.moderation.action withholds target.owner_subject. */
    moderationOwnerSubject?: boolean;
    /** Sent rows older than this are pruned every 6 hours while the relay runs (default 7 days); false keeps them. */
    pruneAfterMs?: number | false;
    /** Handled event receipts: minimum/default 400 days; use a longer time or false for extended Events replay. */
    receiptPruneAfterMs?: number | false;
}
export interface ServiceOutbox {
    /** Inside the change's ambient openvibe-sdk/db transaction. */
    emit(envelope: EventInput, opts?: { traceparent?: string }): Promise<EventEnvelope>;
    emitIn(t: import('./db').Tx, envelope: EventInput, opts?: { traceparent?: string }): Promise<EventEnvelope>;
    /** <source>.moderation.action. */
    moderationAction(input: { action: string; target: { type: string; id: string | number; owner_subject?: string | null; [k: string]: unknown }; actorSubject?: string | null; reason?: string | null; details?: Record<string, unknown> }, opts?: { traceparent?: string }): Promise<EventEnvelope>;
    outbox: PgOutbox;
    events: EventsClient;
    enabled: boolean;
    /** Prunes sent rows older than pruneAfterMs now; resolves with the count (0 when off or on failure). */
    prune(): Promise<number>;
    /** Prune old inbox receipts in bounded batches; zero when disabled. */
    pruneReceipts(): Promise<number>;
    start(): void;
    stop(): Promise<unknown>;
    kick(): Promise<void>;
    status(): Promise<{ enabled: boolean; pending: number | null; rejected: number | null; last_error: string | null }>;
}
export declare function createServiceOutbox(opts: ServiceOutboxOptions): ServiceOutbox;
export declare function inboxSchema(table?: string): string;

/** What an HTTP condition wait needs: these statuses and, when named, these JSON values in the answer. */
export interface HttpWaitExpect {
    status: number[];
    json: Record<string, string | number | boolean | Array<string | number | boolean>>;
}
/** One read-only check of an HTTP condition: the status it answered, never its body. */
export interface HttpWaitCheck {
    at: string;
    status: number | null;
    held: boolean;
    error?: 'timeout' | 'unreachable' | 'too_large' | 'not_json' | 'not_approved';
}
/** A durable wait (createPgWaits): a parked record that wakes once on a verified event, a time, an HTTP condition, or the person. */
export interface EventWait {
    id: string;
    owner: string;
    ref: string | null;
    kind: 'event' | 'time' | 'http';
    until: { topic: string; from: string | null } | { at: string } | { url: string; every_ms: number; expect: HttpWaitExpect };
    filter: Record<string, string | number | boolean | Array<string | number | boolean>>;
    /** The one deadline: at or after it only the deadline ends the wait (an event wait times out, a time wait wakes). */
    deadline_at: string;
    /** What a timed-out event wait asks for next; null for a time wait, which its deadline wakes. */
    on_timeout: 'ask' | 'retry' | 'fail' | null;
    line: string;
    status: 'waiting' | 'woken' | 'timed_out' | 'cancelled';
    woken_by: { by: 'event'; event_id: string; event_type: string; at: string } | { by: 'http'; status: number; at: string }
        | { by: 'person' | 'time'; at: string } | null;
    created_at: string;
    updated_at: string;
    finished_at: string | null;
    /** How many times the ended wait was handed on (1, more after a redelivery); 0 while waiting. */
    deliveries: number;
    /** When handing on the ended wait was acknowledged (ack, or onEnd's own transaction); null until then. */
    acked_at: string | null;
    /** An HTTP wait's checks so far and the last one's outcome. */
    checks?: number;
    last_check?: HttpWaitCheck | null;
}
/** RFC 3339 with its offset, e.g. 2026-12-22T10:00:00Z; a time without an offset is refused. */
export type WaitDateTime = string;
interface WaitInputBase {
    owner: string;
    ref?: string | null;
    line: string;
}
/** An event wait: a topic, and a whole number of milliseconds within minMs..maxMs (no stretching, no cutting). */
export interface EventWaitInput extends WaitInputBase {
    until: { topic: string; from?: WaitDateTime | null; at?: never };
    filter?: EventWait['filter'] | null;
    timeoutMs?: number;
    onTimeout?: 'ask' | 'retry' | 'fail';
}
/** A time wait: until.at is its deadline; it takes no timeout, timeout choice or filter. */
export interface TimeWaitInput extends WaitInputBase {
    until: { at: WaitDateTime; topic?: never; from?: never };
    filter?: never;
    timeoutMs?: never;
    onTimeout?: never;
}
/** An HTTP condition wait: a GET of a URL on an approved origin every everyMs until expect holds (default status 200). */
export interface HttpWaitInput extends WaitInputBase {
    until: { url: string; everyMs?: number; expect?: { status?: number | number[]; json?: HttpWaitExpect['json'] }; topic?: never; at?: never };
    filter?: never;
    timeoutMs?: number;
    onTimeout?: 'ask' | 'retry' | 'fail';
}
export interface PgWaits {
    create(input: EventWaitInput | TimeWaitInput | HttpWaitInput): Promise<EventWait>;
    /** Offer one event whose delivery was verified; resolves to the waits it woke, each once. */
    offer(envelope: { event_id: string; event_type: string; timestamp: WaitDateTime; [k: string]: unknown }): Promise<EventWait[]>;
    /** Deadlines due, each ended once. limit is a whole number 1..1000. */
    expire(opts?: { limit?: number }): Promise<EventWait[]>;
    /** Ended waits never acknowledged whose lease lapsed, each to one process. limit is a whole number 1..1000. */
    redeliver(opts?: { limit?: number }): Promise<EventWait[]>;
    /** HTTP condition waits due a check, each checked by one process; resolves to the waits it woke. limit is 1..200. */
    check(opts?: { limit?: number }): Promise<EventWait[]>;
    /** Handing on the ended wait is done: true the first time, false after. */
    ack(id: string): Promise<boolean>;
    /** Wake now; past the deadline, the wait ends as the deadline says and that is returned. */
    wake(owner: string, id: string): Promise<EventWait | null>;
    /** Stop waiting; past the deadline, the wait ends as the deadline says and that is returned. */
    cancel(owner: string, id: string): Promise<EventWait | null>;
    get(owner: string, id: string): Promise<EventWait | null>;
    list(owner: string, opts?: { open?: boolean; limit?: number }): Promise<EventWait[]>;
    topics(): Promise<string[]>;
    schema(): string;
    ensureSchema(): Promise<unknown>;
}
export interface PgWaitsOptions {
    table?: string;
    /** Whole epoch milliseconds. */
    now?: () => number;
    minMs?: number;
    maxMs?: number;
    perOwner?: number;
    /** How long the process that ended a wait holds it before redeliver may hand it on (default 5 minutes). */
    leaseMs?: number;
    /** The continuation, run in the transition's own transaction; the wait is acknowledged with it. */
    onEnd?: ((wait: EventWait, t: import('./db').Tx) => Promise<unknown> | unknown) | null;
    /** The https origins an HTTP wait may check (default none: HTTP waits are refused). */
    httpOrigins?: string[];
    /** The shortest interval between two checks of one HTTP wait (default 1 minute). */
    httpMinEveryMs?: number;
    /** How long one check may take (default 10 seconds, at most 60). */
    httpTimeoutMs?: number;
    fetch?: typeof globalThis.fetch;
}
export declare function createPgWaits(db: import('./db').Db, opts?: PgWaitsOptions): PgWaits;
export declare function waitsSchema(table?: string): string;
