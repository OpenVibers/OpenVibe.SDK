/** openvibe-sdk/ai-training: may this person's public posts be used for AI training? Server-side; it sends a service token. */

/** The network.ai_training.changed@1 payload, or its envelope; either is accepted by onEvent. */
export interface AiTrainingChangedPayload {
    subject_id: string;
    revision: number;
    use_for_training: boolean;
}
export interface AiTrainingChangedEvent {
    event_type?: 'network.ai_training.changed';
    version?: 1;
    source?: 'network';
    subject?: { type: 'user'; id: string; revision?: number };
    payload: AiTrainingChangedPayload;
    [k: string]: unknown;
}

export interface AiTrainingOptions {
    networkUrl: string;
    /** A service token holding network.ai_training.read. */
    token: () => string | Promise<string>;
    fetch?: typeof fetch;
    log?: { warn(...a: unknown[]): void } | null;
    /** One check's deadline, the token included (default 2 s). */
    timeoutMs?: number;
    /** A person whose last Network answer is older than this is asked again (default 5 min); events do not put it off. */
    recheckMs?: number;
    /** After a failed read, Network is not called for this long, except on refresh (default 10 s). */
    quietMs?: number;
    /** At most this many answers are kept, plus the people being read at that moment; the oldest go first (default 50 000). */
    maxPeople?: number;
    now?: () => number;
}

export interface AiTrainingReadOptions {
    /** Ask Network even when the answer is known (right before a dataset or feed hands anything out). */
    refresh?: boolean;
}

export interface AiTrainingReader {
    /** Keep the event when its revision is newer than what is known. Pass only an event Events verified. */
    onEvent(event: AiTrainingChangedEvent | AiTrainingChangedPayload | unknown): 'applied' | 'stale' | 'invalid';
    /** True only when the newest answer known for the person is on and rests on a Network answer (an event-only "on" is asked first); off for a person it knows nothing about and cannot read. */
    allowed(subject: string, opts?: AiTrainingReadOptions): Promise<boolean>;
    /** The people whose newest answer is on, in input order, without duplicates; asked in batches of 500. */
    filter(subjects: string[], opts?: AiTrainingReadOptions): Promise<string[]>;
    /** What is known now, without asking. Not the decision: it may hold an event's "on" that allowed() still checks with Network. */
    known(subject: string): { useForTraining: boolean; revision: number } | null;
    /** Forget one person; the next read asks again. */
    forget(subject: string): boolean;
    /** Forget everybody. */
    clear(): void;
}

export function createAiTraining(opts: AiTrainingOptions): AiTrainingReader;
export const MAX_SUBJECTS: number;
export const DEFAULT_TIMEOUT_MS: number;
export const DEFAULT_RECHECK_MS: number;
export const DEFAULT_QUIET_MS: number;
export const DEFAULT_MAX_PEOPLE: number;
