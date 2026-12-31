/** openvibe-sdk/find: OpenVibe Find's answer (OpenVibe.AI POST /v1/find), read the same way on every site, and a fake for tests. */

export type FindProfile = 'any' | 'shoe_release' | 'product' | 'deal' | 'ai_model' | 'software_release' | 'event' | 'media_release';
export type FindFieldType = 'text' | 'code' | 'number' | 'money' | 'date' | 'url';
export type FindStatus = 'confirmed' | 'reported' | 'disputed';
/** A price is { amount, currency }; a number is a number; everything else is text. */
export type FindValue = string | number | { amount: number; currency: string | null };

/**
 * A field of a profile, or one of your own (OpenVibe.AI server/search/find-profiles.js fieldOf: only these settings, each mark
 * true or false). many: it has several at once (shops), each value a fact of its own, never a disagreement. owner: its value
 * names a maker or a shop (brand, publisher, store), whose own site settles a fact. earlier: its value is one from before (a
 * deal's was): "was $59" speaks for it, never for the price now.
 */
export interface FindField { name: string; type?: FindFieldType; about?: string; many?: boolean; owner?: boolean; earlier?: boolean }

/** One value of a caller's own schema: a string (format date, date-time, uri, url, money or code gives it that type), a number, an integer or a boolean. */
export interface FindSchemaValue { type: 'string' | 'number' | 'integer' | 'boolean'; format?: string; [k: string]: unknown }
/** One property of a caller's own schema: a value, or an array of one (many). x-owner: its value names a maker or a shop, whose own site settles a fact; x-earlier: its value is one from before (a deal's was). */
export type FindSchemaProperty = (FindSchemaValue | { type: 'array'; items: FindSchemaValue; [k: string]: unknown }) & { description?: string; 'x-owner'?: boolean; 'x-earlier'?: boolean };
/** A JSON schema of type object with 1–24 properties (OpenVibe.AI server/search/find-profiles.js schemaFields): its properties are the fields. */
export interface FindSchema { type?: 'object'; properties: Record<string, FindSchemaProperty>; [k: string]: unknown }

export interface FindRequest {
    /** A page to start from: a shop, an article, a post. A post behind a sign-in is not read; gaps says so. */
    url?: string;
    /** A photo, read once and never kept, and nobody in it is named. */
    image?: { url: string } | { data_url: string };
    /** Words, or a hint beside a link or a photo (up to 500 characters). */
    q?: string;
    /** Which facts are worth knowing (default any). */
    profile?: FindProfile | (string & {});
    /** The profile's fields by name, your own as objects, or both (up to 24). */
    fields?: Array<string | FindField>;
    /** Instead of fields (never both: checkFindInput refuses that, as the server does), your own JSON schema: only its properties are read. */
    schema?: FindSchema;
    /** How many separate sites make a fact confirmed (1–5, default 2). The maker's own site is enough. */
    agree?: number;
    official_domains?: string[];
    /** Pages to read beside the link (0–10, default 6); 0 reads only what was given. */
    sources?: number;
    max_things?: number;
    depth?: 'fast' | 'standard' | 'deep';
    from?: string;
    freshness?: 'day' | 'month' | 'year';
    include_domains?: string[];
    exclude_domains?: string[];
    free_only?: boolean;
    language?: string;
    /** Where the asker is, like JP. */
    region?: string;
    /** The most this call may spend (at least 0.02). */
    max_cost_usd?: number;
    purpose?: string;
    private?: boolean;
}

export interface FindFact {
    field: string;
    value: FindValue;
    status: FindStatus;
    /** Numbers into FindAnswer.sources. */
    sources: number[];
    official?: boolean;
    /** Every other value the pages give, with its pages: show them, never pick one. */
    others?: Array<{ value: FindValue; status: FindStatus; sources: number[] }>;
}

export interface FindThing {
    name: string;
    kind?: string;
    maker?: string | null;
    confidence?: 'high' | 'medium' | 'low';
    facts: FindFact[];
    /** The same thing on OpenVibe's own sites. */
    matches?: Array<{ site: string; title: string; url: string }>;
}

/** What OpenVibe.AI's look at the photo says: name, kind, maker and why are null when the photo does not show them. */
export interface FindSeen {
    recognised: boolean;
    name?: string | null;
    kind?: string | null;
    maker?: string | null;
    /** Marks, labels and printed words read in the photo, exactly. */
    words?: string[];
    confidence?: 'high' | 'medium' | 'low';
    /** Why nothing could be named, or null. */
    why?: string | null;
    [k: string]: unknown;
}

export interface FindAnswer {
    /** Empty when nothing was recognised; gaps then says why. */
    things: FindThing[];
    /** What the photo shows (only when one was given). A field the photo does not support is null, never a guess. */
    seen?: FindSeen;
    sources: Array<{ n: number; url: string; title?: string; published?: string | null; given?: boolean }>;
    gaps: string[];
    receipt: FindReceipt;
}

/** What the find did and cost. A count that is missing is 0: the server leaves it out then (an answer from before it counted has none either). */
export interface FindReceipt {
    engine: 'find';
    profile: string;
    cost_usd: number;
    fake?: boolean;
    /** Things the model named that were left out: no page read is about them, or a link that was read names none of them. */
    things_dropped?: number;
    /** Facts left out: a value no cited page carries, or a value that is none (an object, two currencies, 24:00). */
    facts_dropped?: number;
    [k: string]: unknown;
}

export interface FindProfiles { data: Array<{ id: string; about?: string; fields?: FindField[] }>; types: FindFieldType[] }

export declare const FIND_PROFILES: readonly FindProfile[];
export declare const FIND_STATUSES: readonly FindStatus[];
export declare const FIND_FIXTURES: { readonly sonicTimberland: Omit<FindAnswer, 'receipt'> };

/**
 * Checks a request before it is sent → the plain copy that is sent (each field read once, getters and inherited fields
 * included); throws a TypeError. The copy is a plain FindRequest, never the object passed in: a class's methods are not on it.
 */
export function checkFindInput(input: FindRequest): FindRequest;
/** Whether every part a page reads is there (names, facts, pages, gaps, a receipt with engine 'find', its profile and its cost, and things_dropped and facts_dropped, when given, as counts). */
export function isFindAnswer(answer: unknown): answer is FindAnswer;
/** True when the answer names at least one thing. */
export function recognised(answer: FindAnswer | null | undefined): boolean;
export function factOf(thing: FindThing | null | undefined, field: string): FindFact | null;
/** A field's value only when it is confirmed, else null. */
export function confirmedValue(thing: FindThing | null | undefined, field: string): FindValue | null;
/** The facts the pages differ on, each with every other value. */
export function disagreements(thing: FindThing | null | undefined): Array<{ field: string; value: FindValue; status: FindStatus; others: NonNullable<FindFact['others']> }>;
/** A value as short text: "JPY 39,600", "USD 0.125". Every decimal the value has is kept: an amount is never rounded. */
export function factText(value: FindValue | null | undefined, locale?: string): string;

export interface FindFake {
    /** What each call asked; a photo is recorded as { given: true }, never its bytes. */
    calls: Array<Omit<FindRequest, 'image'> & { image?: { given: true } }>;
    find(input: FindRequest): Promise<FindAnswer>;
    profiles(): Promise<FindProfiles>;
}
/** A fake exchange.find: the first word of `answers` found in q or url answers; anything else names nothing. */
export function createFindFake(options?: { answers?: Record<string, Omit<FindAnswer, 'receipt'>> }): FindFake;
