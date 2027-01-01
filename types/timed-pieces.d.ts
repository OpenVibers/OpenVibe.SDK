/** openvibe-sdk/timed-pieces — sound cut on silence, timed words joined once over each overlap, results cached by hash. */
import type { Valkey } from './valkey';
import type { Cache } from './cache';

/** A word on the source clock, in ms; p is the model's confidence 0..1. */
export interface TimedWord { t0: number; t1: number; text: string; p?: number }
export interface Piece {
    t0: number; t1: number; silent: boolean;
    /** Supplied when segment() is used: frame duration and piece-relative source/wall clock mapping in ms. */
    durationMs?: number; wallT0?: number | null; wallT1?: number | null;
    at?(ms: number): number; wallAt?(ms: number): number | null;
    atPause?: boolean; overlapMs?: number;
}

export function levels(pcm16: Buffer, opts?: { sampleRate?: number; frameMs?: number }): number[];
export interface Cutter {
    /** Declare a segment before its frames; returns the earlier open piece if a gap closes it. pendingMs is the previous sub-frame tail carried by the caller. */
    segment(segment: { index?: number | null; t0: number; wallT0?: number | null; pendingMs?: number }): Piece | null;
    /** One frame's level; a piece when one closes. */
    push(level: number): Piece | null;
    /** The open piece, if any (it may be shorter than minMs). */
    flush(pendingMs?: number): Piece | null;
}
export function createCutter(opts?: { t0?: number; frameMs?: number; minMs?: number; maxMs?: number; overlapMs?: number; pauseMs?: number; quiet?: number }): Cutter;
export function joinWords(pieces: Array<{ t0: number; t1: number; words?: TimedWord[] }>, opts?: { toleranceMs?: number }): TimedWord[];

export interface PieceWordsOptions { model: string; language?: string; options?: Record<string, unknown> }
export interface PieceWords {
    /** Timed words on the source clock; [] for a silent piece with no run. */
    of(piece: { t0: number; t1?: number; silent?: boolean; bytes?: Uint8Array; sha256?: string }, opts: PieceWordsOptions): Promise<TimedWord[]>;
    stats(): { pieces: number; ran: number; cached: number; silent: number; failed: number };
}
export function createPieceWords(opts: {
    /** Words relative to the piece's start, in ms. */
    run: (piece: { t0: number; bytes?: Uint8Array }, opts: Required<PieceWordsOptions> & { signal?: AbortSignal }) => Promise<TimedWord[]>;
    valkey?: Valkey | null; cache?: Cache | null; ttlSec?: number; lockMs?: number; waitMs?: number;
    /** 10 min, with this module's cache or a given one: past it the run's signal is aborted, of() throws timed_words.timeout and a waiting worker takes over. */
    runMs?: number; log?: { warn(msg: string): void };
}): PieceWords;
