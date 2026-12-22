import type { IncomingMessage, ServerResponse } from 'http';

/** A table holding a person's rows here. */
export interface AccountDataTable {
    table: string;
    /** The column naming the person. */
    subject: string;
    /** usr_… → what the subject column stores (default: the id itself); may return several forms. */
    value?: (subject: string) => string | string[];
    /** The export file (default '<table>.json'); null leaves the table out of the export. */
    file?: string | null;
    /** The exported columns (a ceiling: never widened; an empty list is refused), or 'all' for the whole row on purpose. Left out: the whole row, unless requireColumns is set. */
    columns?: string[] | 'all';
    /** The export order column (default created_at, else the first column). */
    order?: string;
    /** 'delete' (default), { anonymize: { column: value } } (subject column NULL, row kept) or { keep: why }. */
    erase?: 'delete' | { anonymize: Record<string, unknown> } | { keep: string };
    /** The name the counts use (default: the table). */
    kind?: string;
}
export interface ExportFile { name: string; content: unknown }
/** A custom reader's file; `truncated: true` when it was cut at rowLimit (it read rowLimit + 1 rows). */
export interface ExtraExportFile extends ExportFile { truncated?: boolean }
/** What extraExport returns: the files, or the files and the names of those cut at rowLimit. */
export type ExtraExportResult = ExtraExportFile[] | { files: ExtraExportFile[]; truncated?: string[] } | void;
export interface ExportPart { subject: string; files: ExportFile[]; truncated: string[]; note?: string }
export interface EraseCounts { erased: Record<string, number>; retained: Record<string, number> }
export type AccountDataOutcome = 'exported' | 'erased' | 'confirmed' | 'closed' | 'unchanged' | `ignored:${string}`;
export type NetworkSend = (path: string, body: unknown) => Promise<Response>;
export interface AccountData {
    apply(event: { event_type: string; source?: string; event_id?: string; payload?: unknown }, opts: { send: NetworkSend }): Promise<AccountDataOutcome>;
    exportPart(subject: string): Promise<ExportPart>;
    erase(subjects: string[]): Promise<EraseCounts>;
    ensureSchema(): Promise<void>;
    /** POST /internal/events handler (no body parser before it). */
    consumer(opts: { secrets: string[]; send: NetworkSend; onEvent?: (event: any) => Promise<string | void> | string | void; now?: () => number; limit?: number }): (req: IncomingMessage & Record<string, any>, res: ServerResponse) => Promise<void>;
    TOPICS: readonly string[];
    /** The map as made, frozen. columns is null when the entry did not say (the old whole-row default). */
    readonly tables: ReadonlyArray<{ readonly table: string; readonly subject: string; readonly file: string | null; readonly columns: readonly string[] | 'all' | null; readonly erase: Readonly<AccountDataTable['erase']> }>;
}
export function createAccountData(opts: {
    db: any;
    service: string;
    /** The service's tables; telemetry_samples is covered by the SDK unless it is listed here. */
    tables: AccountDataTable[];
    extraExport?: (db: any, subject: string, opts: { rowLimit: number }) => Promise<ExtraExportResult>;
    extraErase?: (tx: any, subjects: string[], counts: EraseCounts & { add(o: Record<string, number>, kind: string, n: number): void }) => Promise<void>;
    note?: string | null;
    rowLimit?: number;
    /** Refuse an exported table that neither lists its columns nor says columns: 'all', and throw (so the event is retried) when an existing table lacks its subject column (default false). */
    requireColumns?: boolean;
    log?: { log(msg: string): void; warn(msg: string): void };
}): AccountData;
export function createNetworkSender(opts: { networkInternalUrl: string; clientId: string; clientSecret: string; fetch?: typeof fetch; timeoutMs?: number }): NetworkSend;
export interface UncoveredOptions {
    /** The service's table map, as entries or bare table names. */
    tables?: (string | Pick<AccountDataTable, 'table'>)[];
    /** Tables whose person column is a task's key; their rows go with the task, not the account. */
    taskKeyed?: string[];
    /** Tables left out on purpose, each with the reason. */
    exempt?: Record<string, string>;
}
/** The tables with a person column (subject, owner, created_by, user_id, person) that nothing covers, sorted. */
export function uncovered(db: any, opts?: UncoveredOptions): Promise<string[]>;
export interface Subscriptions { topics: string[]; endpoint: string; done: Promise<boolean>; stop(): void }
/** Create any missing Events subscription for `topics` (default TOPICS) at boot; null when a setting is missing. */
export function startSubscriptions(opts: {
    eventsUrl: string; endpoint: string; secret: string; topics?: readonly string[];
    networkInternalUrl: string; clientId: string; clientSecret: string;
    fetch?: typeof fetch; log?: { log(msg: string): void; warn(msg: string): void }; delays?: number[];
}): Subscriptions | null;
export const ACCOUNT_DATA_SCHEMA: string;
export const TOPICS: readonly string[];
