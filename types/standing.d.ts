export type StandingLevel = 0 | 1 | 2 | 3 | 4;
export interface StandingInfo { level: StandingLevel; name: 'Limited' | 'New' | 'Member' | 'Regular' | 'Trusted'; factor: number }
export const LEVELS: readonly StandingInfo[];
/** The person's level from `stn` on req.user / req.auth / req.tokenClaims / claims; null for nobody signed in, a service or an app. */
export function levelOf(reqOrClaims: Record<string, any> | null | undefined): StandingLevel | null;
/** 0.5, 1, 2, 4 or 8 (1 for no level). */
export function factorOf(level: number | null | undefined): number;
/** base × factor, rounded down, at least min (1) and at most max. */
export function scale(base: number, level: number | null | undefined, opts?: { min?: number; max?: number }): number;
export function describe(level: number | null | undefined): StandingInfo | null;
