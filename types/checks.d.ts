// openvibe-sdk/checks: the Loop's measuring tools (gitleaks, osv-scanner/npm audit, semgrep, headers, Lighthouse, axe-core).
export type Severity = 'critical' | 'serious' | 'moderate' | 'minor' | 'info';
export type CheckId = 'gitleaks' | 'osv' | 'semgrep' | 'headers' | 'lighthouse' | 'axe';
export type LoopId = 'accessibility' | 'security' | 'latency';
export interface Where { file?: string; line?: number; commit?: string; url?: string; width?: number; selector?: string; package?: string; version?: string; ecosystem?: string }
export interface Finding { check: CheckId; rule: string; severity: Severity; title: string; where: Where; help?: string; count?: number; fingerprint?: string }
export interface PageMetrics { url: string; width: number; form_factor: string | null; score: number | null; lcp_ms: number | null; cls: number | null; tbt_ms: number | null; fcp_ms: number | null; si_ms: number | null }
export interface CheckResult { id: CheckId; tool: string; available: boolean; findings: Finding[]; metrics?: PageMetrics[]; install?: string; error?: string; skipped?: string; note?: string; took_ms: number }
export interface Report { schema: 'openvibe.checks@1'; at: string; dir?: string; site: string | null; pages: string[]; widths: number[]; checks: CheckResult[]; summary: { total: number; by_severity: Record<Severity, number>; by_check: Partial<Record<CheckId, number>> } }
export interface Comparison { schema: 'openvibe.checks.compare@1'; checks: CheckId[]; fixed: Finding[]; added: Finding[]; kept: Finding[]; metrics: Array<{ check: CheckId; url: string; width: number; metric: string; before: number; after: number; delta: number }>; better: boolean }
export interface ExecResult { code: number; stdout: string; stderr: string }
export interface RunOptions {
    dir?: string; site?: string | null; pages?: string[] | null; widths?: number[] | string; timeoutMs?: number;
    exec?: (cmd: string, args: string[], o: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;
    fetch?: typeof fetch; browser?: unknown; axeSource?: string; log?: ((line: string) => void) | null;
}
export const SCHEMA: 'openvibe.checks@1';
export const SEVERITIES: readonly Severity[];
export const CHECKS: Readonly<Record<CheckId, { tool: string; loop: LoopId; what: string; install: string | null }>>;
export const LOOPS: Readonly<Record<LoopId, readonly CheckId[]>>;
export const LIGHTHOUSE_VERSION: string;
export const AXE_VERSION: string;
export const AXE_TAGS: readonly string[];
export function run(what: string | Array<CheckId | LoopId | 'all'>, opts?: RunOptions): Promise<Report>;
export function compare(before: Report, after: Report): Comparison;
export function markdown(doc: Report | Comparison, o?: { limit?: number }): string;
export function checkHeaders(url: string, o?: { fetch?: typeof fetch; timeoutMs?: number }): Promise<Finding[]>;
export function severityOf(v: unknown): Severity;
export function resolve(what: string | string[]): CheckId[];
export function urlsOf(site: string | null | undefined, pages?: string[] | null): string[];
export function fingerprint(findings: Finding[]): Finding[];
export const parse: {
    gitleaks(json: unknown, ctx?: { dir?: string }): Finding[];
    osv(json: unknown, ctx?: { dir?: string }): Finding[];
    npmAudit(json: unknown): Finding[];
    semgrep(json: unknown, ctx?: { dir?: string }): Finding[];
    lighthouse(lhr: unknown, ctx?: { width?: number }): { findings: Finding[]; metrics: Omit<PageMetrics, 'width'> };
    axe(results: unknown, ctx?: { url?: string; width?: number }): Finding[];
};
