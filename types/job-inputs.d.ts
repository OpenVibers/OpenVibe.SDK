/** openvibe-sdk/job-inputs — a job's big inputs outside the job row: short-lived, hash-checked, scoped to the caller. */
import type { Valkey } from './valkey';

/** What a job carries instead of the bytes. */
export interface JobInput {
    ref: string;
    sha256: string;
    bytes: number;
    type?: string;
    expires_at?: string;
}

/** A store of bytes per scope id; the built-in ones are this process and Valkey. */
export interface JobInputStore {
    put(scopeId: string, ref: string, bytes: Buffer, expiresMs: number, scopeBytes: number, nowMs: number): Promise<boolean>;
    get(scopeId: string, ref: string, nowMs: number): Promise<Buffer | null>;
    del(scopeId: string, ref: string): Promise<boolean>;
}

export interface JobInputs {
    /** Keep bytes for a job; throws job_input.too_large, job_input.limit (retryable) or job_input.invalid. */
    put(bytes: Uint8Array, opts: { scope: string; type?: string; ttlSec?: number }): Promise<Required<JobInput>>;
    /** The bytes, for their own scope only; throws job_input.gone (expired, removed or another caller's) or job_input.mismatch. */
    open(input: JobInput, opts: { scope: string }): Promise<Buffer>;
    /** Drop the bytes now; whether they were there. */
    remove(input: JobInput, opts: { scope: string }): Promise<boolean>;
}

export function createJobInputs(opts?: { valkey?: Valkey | null; store?: JobInputStore | null; ttlSec?: number; maxBytes?: number; scopeBytes?: number; now?: () => number }): JobInputs;
/** What two requests' args are compared on: long texts and inputs by their hash, never an input's ref. */
export function identity(args: unknown, ended?: Record<string, { sha256: string; bytes: number | string }> | null): unknown;
export function isInput(value: unknown): value is JobInput;
export const LONG_BYTES: number;
export const TTL_SEC: number;
