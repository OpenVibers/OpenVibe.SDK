export type DataUse = 'store' | 'show' | 'pass_on' | 'sell';
export interface DataCredit { text: string; href: string }
export interface DataSource {
    name: string;
    /** The hosts its data comes from. */
    hosts: readonly string[];
    /** The page with the terms, and the day somebody read it (YYYY-MM-DD). */
    terms: string;
    checked: string;
    /** true, false, or 'ask' (the terms want a word with the data's owner first; counts as no). */
    uses: Readonly<Record<DataUse, boolean | 'ask'>>;
    /** The sentence that decides it, in the source's own words. */
    says: string;
    credit?: DataCredit;
    /** How long a stored copy may be kept; absent: no limit in the terms. */
    keep_hours?: number;
    note?: string;
}
export const SOURCES: Readonly<Record<string, DataSource>>;
export const USES: readonly DataUse[];
export const REVIEW_DAYS: number;
/** The entry of a source id; `coingecko:pax-gold` is CoinGecko. */
export function sourceOf(id: unknown): DataSource | null;
/** Only a plain yes is a yes: unknown sources and 'ask' answer false. Throws for a use that does not exist. */
export function may(id: unknown, use: DataUse): boolean;
/** Why not, in one line; '' when it is allowed. */
export function why(id: unknown, use: DataUse): string;
/** The rows whose source may be used this way (default: row.source). */
export function only<T>(rows: readonly T[] | null | undefined, use: DataUse, idOf?: (row: T) => unknown): T[];
/** The source ids a query may read for a use. */
export function allowed(use: DataUse): string[];
/** The credit the source asks for beside its data. */
export function credit(id: unknown): DataCredit | null;
/** How long a stored copy may be kept, in milliseconds: 0 when it may not be stored, Infinity without a limit. */
export function keepMs(id: unknown): number;
/** Entries whose terms were read more than `days` (180) ago. */
export function due(options?: { now?: number; days?: number }): { id: string; name: string; terms: string; checked: string }[];
/** Outside hosts named in a service's data code without an entry, for its own test. */
export function scan(options: { root: string; dirs: readonly string[]; ignore?: readonly (RegExp | string)[] }): { host: string; file: string; line: number }[];
/** The smallest group of people a public number may describe; callers may raise it, never lower it. */
export const MIN_PUBLIC_PEOPLE: number;
export interface PublicAggregateRow { group: string | number | boolean; people: number; events: number }
/** A stable person ID: a nonblank string without surrounding whitespace (an account, `usr_…`). A daily-rotating
 *  visitor hash is not one: it makes one person a new person every day and never matches an opt-out. */
export type PersonId = string;
/** Public numbers from raw event rows: aggregates only, small counts hidden, opted-out people excluded.
 *  A bucket is a string, a finite number (hourly summaries) or a boolean (bot/human); anything else throws.
 *  A subject is a PersonId, or null/undefined for an anonymous row; a blank or non-string subject throws. */
export function publicAggregate<T>(rows: readonly T[] | null | undefined, options: {
    groupOf: (row: T) => string | number | boolean | null | undefined;
    subjectOf: (row: T) => PersonId | null | undefined;
    optedOut?: ReadonlySet<PersonId> | readonly PersonId[] | ((who: PersonId) => boolean) | null;
    minPeople?: number;
}): PublicAggregateRow[];
/** The same floor for numbers already aggregated: drop the groups under it. A count that does not read as a
 *  finite number (missing, NaN, Infinity) throws. */
export function hideSmallCounts<T>(groups: readonly T[] | null | undefined, options?: {
    minPeople?: number;
    peopleOf?: (group: T) => number | bigint | string;
}): T[];
