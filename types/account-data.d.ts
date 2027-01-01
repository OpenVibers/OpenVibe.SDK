import type { IncomingMessage, ServerResponse } from 'http';

/** A table holding a person's rows here. */
export interface AccountDataTable {
    table: string;
    /** The column naming the person. */
    subject: string;
    /** usr_… → what the subject column stores (default: the id itself); may return several forms. */
    value?: (subject: string) => string | string[];
    /** The export file (default '<table>.json', or '<table>.<subject>.json' for each entry taking the default when two or
     * more of a table's entries do, one entry per person role; an entry with its own file or null does not count); null
     * leaves the entry out of the export. */
    file?: string | null;
    /** The exported columns, or 'all' for the whole row on purpose. Left out: the whole row, unless requireColumns is set. A list is a hard ceiling: never empty or null, and never widened when none exists in the schema (the file is 'incompatible'). */
    columns?: string[] | 'all';
    /** The export order column (default created_at, else the primary key, else the first exported column ORDER BY accepts, never an unlisted one); when the schema lacks it or cannot sort it (json, xml, an array), the default order. The key breaks ties; a table with nothing sortable is 'incompatible'. */
    order?: string;
    /** 'delete' (default), { anonymize: { column: value } } (subject column NULL, row kept) or { keep: why }. */
    erase?: 'delete' | { anonymize: Record<string, unknown> } | { keep: string };
    /** The name the counts use (default: the table). */
    kind?: string;
}
export interface ExportFile { name: string; content: unknown }
/** A custom reader's file; `truncated: true` when it was cut at rowLimit (it read rowLimit + 1 rows). */
export interface ExtraExportFile extends ExportFile { truncated?: boolean }
/** What extraExport returns: the files, or the files and the names of the datasets that are incomplete (cut at rowLimit, or left out with no file). */
export type ExtraExportResult = ExtraExportFile[] | { files: ExtraExportFile[]; truncated?: string[] } | void;
export interface ExportPart { subject: string; files: ExportFile[]; truncated: string[]; note?: string }
export type ExportFileStatus = 'exported' | 'empty' | 'absent' | 'incompatible';
export interface EraseCounts { erased: Record<string, number>; retained: Record<string, number> }
export type AccountDataOutcome = 'exported' | 'erased' | 'confirmed' | 'closed' | 'unchanged' | `ignored:${string}`;
export type NetworkSend = (path: string, body: unknown) => Promise<Response>;
export interface AccountData {
    apply(event: { event_type: string; source?: string; event_id?: string; payload?: unknown }, opts: { send: NetworkSend }): Promise<AccountDataOutcome>;
    exportPart(subject: string): Promise<ExportPart>;
    /** The part and a status per export file; 'incompatible' files (no subject column, no listed column, nothing sortable) are left out, never widened, and named in part.truncated when they hold the person's rows. */
    exportReport(subject: string): Promise<{ part: ExportPart; tables: Record<string, ExportFileStatus> }>;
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
    /** Files a table map cannot say; a name may not reuse a table map file (telemetry.json included) or repeat, or the export throws before sending. */
    extraExport?: (db: any, subject: string, opts: { rowLimit: number }) => Promise<ExtraExportResult>;
    extraErase?: (tx: any, subjects: string[], counts: EraseCounts & { add(o: Record<string, number>, kind: string, n: number): void }) => Promise<void>;
    note?: string | null;
    rowLimit?: number;
    /** Refuse an exported table that neither lists its columns nor says columns: 'all', and throw (so the event is retried) when an existing table lacks its subject column (default false). */
    requireColumns?: boolean;
    log?: { log(msg: string): void; warn(msg: string): void };
}): AccountData;
export function createNetworkSender(opts: { networkInternalUrl: string; clientId: string; clientSecret: string; fetch?: typeof fetch; timeoutMs?: number }): NetworkSend;
/** A task child: its rows go with a task, and `key` holds the task's key. It counts only when the schema has a foreign
 * key from table(key) to `parent` declared ON DELETE CASCADE and `parent` is owned (a table map entry, a handled table
 * with every column it names, or a task child that holds) and no table map entry of `parent` anonymizes or keeps it. */
export interface TaskKeyedTable { table: string; key: string; parent: string }
export interface UncoveredOptions {
    /**
     * The service's table map entries ({ table, subject }: that column only) and the tables its own code handles, each
     * with the owner columns it handles ({ table, handles }: those columns only, and only while the table has every one).
     * A bare name throws. An entry's erase (default 'delete') decides whether a task child of its table holds: a parent
     * row that is anonymized or kept never cascades.
     */
    tables?: (Pick<AccountDataTable, 'table' | 'subject' | 'erase'> | { table: string; handles: string[] })[];
    /** Task children with the link that proves who owns them; a bare name is refused. */
    taskKeyed?: TaskKeyedTable[];
    /** 'table' or 'table.column' → why it is left out; every exemption needs a reason. */
    exempt?: Record<string, string>;
}
/** The tables with a person column (subject, subject_id, owner, owner_id, created_by, updated_by, user_id, person,
 * person_id, author, author_id, account_id) not covered by how the table is owned, or with an ownership declaration
 * the schema does not prove; sorted. */
export function uncovered(db: any, opts?: UncoveredOptions): Promise<string[]>;
export interface Subscriptions { topics: string[]; endpoint: string; done: Promise<boolean>; stop(): void }
/** Make sure each of `topics` (default TOPICS) has an enabled Events subscription at `endpoint`: counted only on Events' receipt of an enabled row there; a missing one is created, this service's own disabled one stays paused (reported, `done` false), a create accepted without a receipt is never sent again (only looked for on a retry), each topic is worked on its own, and only after a topic is confirmed are its own rows at a public /internal/ address disabled. Endpoints are logged as their origin only; a failure as its step, HTTP status and a known Events problem code only. Null when a setting is missing or the endpoint can never be delivered to. */
export function startSubscriptions(opts: {
    eventsUrl: string; endpoint: string; secret: string; topics?: readonly string[];
    networkInternalUrl: string; clientId: string; clientSecret: string;
    fetch?: typeof fetch; log?: { log(msg: string): void; warn(msg: string): void }; delays?: number[];
}): Subscriptions | null;
export const ACCOUNT_DATA_SCHEMA: string;
export const TOPICS: readonly string[];
