// openvibe-sdk/agents/local: run an agent blueprint (ov-agent.json) on your own computer with the engine OpenVibe uses.
export interface LocalAsk { tool: string; hand: string; input: unknown; writes: boolean }
export interface LocalRunResult {
    stop: 'done' | 'terminated' | 'budget' | 'turns' | 'aborted' | 'error';
    error: string | null; text: string; turns: number; usage: { tokens: number }; cost: { usd: number }; model: string;
    blueprint: string; tools: string[]; skipped: Array<{ tool: string; why: string }>;
}
export interface LocalRunOptions {
    doc: unknown; once?: boolean; inputs?: Record<string, unknown>; text?: string; model?: string | null;
    exchange?: { chat(body: unknown, o?: { signal?: AbortSignal }): Promise<any> }; developerKey?: string | null;
    root?: string; ask?: ((a: LocalAsk) => Promise<boolean> | boolean) | null; log?: ((line: string) => void) | null;
    onEvent?: (e: any) => void | Promise<void>; budget?: { usd?: number; tokens?: number; turns?: number; steps?: number };
    toolsUrl?: string; toolsToken?: string | null; fetchImpl?: typeof fetch; signal?: AbortSignal;
}
export function runLocal(o: LocalRunOptions): Promise<LocalRunResult>;
export function fetchPinned(address: string, o?: { fetchImpl?: typeof fetch; actorUrl?: string; signal?: AbortSignal }): Promise<{ doc: any; asks: any[] }>;
export function exchangeModel(exchange: { chat(body: unknown, o?: { signal?: AbortSignal }): Promise<any> }, model: string): { complete(o: any): Promise<any> };
export function createMcpClient(url: string, o?: { fetchImpl?: typeof fetch; token?: string | null }): { list(): Promise<any[]>; call(name: string, args?: unknown): Promise<any> };
export function handsFor(hands: Array<{ name: string; mode: 'allow' | 'ask' }>, o: { root: string; fetchImpl?: typeof fetch; toolsUrl: string; token?: string | null; log?: ((line: string) => void) | null }): Promise<{ tools: any[]; skipped: Array<{ tool: string; why: string }> }>;
export function mcpText(result: unknown): { result: string; is_error: boolean };
export function inside(root: string, p: string): string | null;
export const TOOLS_MCP_URL: string;
export const ACTOR_URL: string;
export const DEFAULT_BUDGET: { usd: number; turns: number };
