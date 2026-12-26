/** openvibe-sdk/agent: a site's agent surfaces — discovery, Markdown twins, well-known search
 * (plan-agent-web item 17, design §8). Browser-safe core; failures are OpenVibeError (err.code/err.status). */

export interface AgentManifest {
    id?: string;
    name?: string;
    purpose?: string;
    home?: string;
    site?: string;
    api?: string;
    openapi?: string;
    docs?: string;
    mcp?: { url?: string; [key: string]: unknown };
    llms?: string;
    [key: string]: unknown;
}

export interface AgentDiscovery {
    /** The host origin that was probed, e.g. https://openvibe.network. */
    host: string;
    /** /.well-known/agent.json, or null when the host does not serve it. */
    manifest: AgentManifest | null;
    /** /.well-known/api-catalog (RFC 9727 linkset), or null when absent. */
    catalog: unknown | null;
    /** /.well-known/mcp.json (server card), or null when the host has no MCP server. */
    mcp: { serverInfo?: { name?: string; version?: string; [key: string]: unknown }; [key: string]: unknown } | null;
    /** The search endpoint the host advertises (manifest `search` or catalog `search` relation), or null when it advertises none — never invented. */
    searchEndpoint: string | null;
}

export interface TwinFetch {
    url: string;
    notModified: boolean;
    markdown: string | null;
    title: string | null;
    canonical: string | null;
    updated: string | null;
    /** Content-Signal (header, else frontmatter), e.g. "search=yes, ai-input=yes, ai-train=yes". */
    signal: string | null;
    /** Token estimate (X-Markdown-Tokens header, else frontmatter); header and frontmatter agree. */
    tokens: number | null;
    etag: string | null;
    contentType: string | null;
}

export interface SiteSearchResult {
    path: string;
    url: string;
    score: number | null;
    passage: string;
}

export interface SiteSearchOutcome {
    host: string;
    query: string;
    /** False when the host answers 503 (not indexed yet); results is then empty. */
    indexed: boolean;
    results: SiteSearchResult[];
    retryAfter: number | null;
}

export interface AgentCallOptions {
    /** Fetch implementation (defaults to globalThis.fetch). */
    fetch?: typeof fetch;
    headers?: Record<string, string>;
    signal?: AbortSignal;
}

export declare function discover(host: string, options?: AgentCallOptions): Promise<AgentDiscovery>;
export declare function fetchTwin(url: string, options?: AgentCallOptions & { etag?: string }): Promise<TwinFetch>;
export declare function searchSite(host: string, q: string, options?: AgentCallOptions & { limit?: number }): Promise<SiteSearchOutcome>;
