/** A text with its secrets hidden, and how many were hidden. A hidden value shows only its length. */
export interface MaskResult { text: string; count: number; }
export function mask(text: unknown, opts?: { raw?: boolean }): MaskResult;
export function maskDeep<T>(value: T, opts?: { raw?: boolean }): T;

export type DialogKind = 'alert' | 'confirm' | 'prompt';
export function dialogAnswer(d: { kind: DialogKind; text?: string; forced?: 'yes' | 'no' }): { answer: 'ok' | 'cancel'; why: string };
export const DESTRUCTIVE: RegExp;

/** The one-time code in a mail or a text, or null. */
export function pickCode(text: unknown): string | null;

export interface Receipt {
    action?: string;
    state_changing?: boolean;
    target?: { disabled?: boolean; waits?: string; covered?: boolean; by?: string };
    page?: { url_changed?: string; dialog_opened?: string; toast?: string; text_added?: string[]; text_removed?: string[]; error_like?: boolean };
    popup?: { kind: DialogKind; text?: string; answer?: string } | null;
    verified?: { field_matches?: boolean };
}
export function verdict(receipt: Receipt): { rc: 0 | 1; why: string };
export const ERROR_LIKE: RegExp;
export function waitResult(w: { found: boolean; waitedMs?: number; title?: string; alerts?: string[]; what?: string }):
    { rc: 0 | 1; found: boolean; ms: number; why?: string; title?: string; alerts?: string[] };

export interface Message { id: string; from?: string; subject?: string; date: number; text?: string; links?: { text?: string; href: string }[]; }
export interface LinkBroker {
    pick(messages: Message[], opts?: { since?: number; sender?: string; subject?: string; words?: string[] | string; kind?: 'link' | 'code' }):
        { message: string; link?: string; text?: string; code?: string } | null;
    consume(value: string): void;
    consumed(value: string): boolean;
}
export function createLinkBroker(opts?: { now?: () => number; windowMs?: number }): LinkBroker;
export function unwrap(href: string): string;

export type ActionClass = 'read' | 'write' | 'fan-out' | 'irreversible' | 'consent' | 'owner-only';
export function policy(action: { verb?: 'read' | 'write' | 'click' | 'agree'; site?: string; text?: string; fields?: string[]; count?: number; authorised?: string[] }):
    { cls: ActionClass; allowed: boolean; owner: boolean; why: string };
