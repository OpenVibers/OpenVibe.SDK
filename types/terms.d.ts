import type { OpenVibeClient } from './core';

export interface TermsOptions { signal?: AbortSignal; baseUrl?: string; }
export interface TermsDefaults { baseUrl?: string; }

export interface Term {
    id: string;
    label: string;
    aliases: string[];
    url: string;
    summary: string;
    site: string;
    kind: 'site' | 'feature' | 'page' | 'tool' | 'concept';
    sameAs?: string;
}

export interface TermsList { version: string; count: number; terms: Term[]; }
export interface TermDetail { term: Term; }
export interface OpenTermRequest { name: string; count: number; first_at?: string; last_at?: string; [field: string]: unknown; }
export interface TermRequests { requests: OpenTermRequest[]; }

export interface TermsRequestInput { name: string; contextUrl?: string; }
export interface TermsDoneInput { name: string; url: string; summary?: string; }

export interface TermsClient {
    list(o?: TermsOptions): Promise<TermsList>;
    get(id: string, o?: TermsOptions): Promise<TermDetail>;
    request(input: TermsRequestInput, o?: TermsOptions): Promise<{ ok: boolean; [field: string]: unknown }>;
    requests: {
        list(o?: TermsOptions & { limit?: number }): Promise<TermRequests>;
        done(input: TermsDoneInput, o?: TermsOptions): Promise<{ ok: boolean; [field: string]: unknown }>;
    };
}

export function createTermsClient(client: OpenVibeClient, defaults?: TermsDefaults): TermsClient;
