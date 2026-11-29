'use strict';
/**
 * openvibe-sdk/checks: the Loop's measuring tools (plan §AD.37, OpenVibe Loop; the owner, 2026-11-21: "checks for
 * security and accessibility … more modular shared universal … interconnected with codes actor"). A loop measures with
 * real tools, fixes the findings that matter most and proves each fix by measuring again; these are the measuring half,
 * one shape for every tool so a run can be compared with the next and written into a pull request.
 *
 *   CHECKS                         { id: { tool, what, loop, install } } for gitleaks, osv, semgrep, headers, lighthouse, axe
 *   LOOPS                          { accessibility: ['axe'], security: [...], latency: ['lighthouse'] }
 *   run(what, opts)                → report (schema openvibe.checks@1): every check's findings, metrics, and a summary.
 *                                    `what` is check ids or loop names. opts: { dir, site, pages, widths, exec, fetch,
 *                                    browser, axeSource, timeoutMs, log }. A tool that is not installed is reported
 *                                    { available: false, install }, never thrown.
 *   compare(before, after)         → { fixed, added, kept, metrics, better }: the proof of a fix, by fingerprint
 *   markdown(reportOrComparison)   → a section for a pull request
 *   parse.{gitleaks, osv, npmAudit, semgrep, lighthouse, axe}(output, ctx) → findings (and metrics) from a tool's JSON
 *   checkHeaders(url, { fetch })   → findings about a page's security headers and cookies
 *
 * A finding is { check, rule, severity, title, where: { file?, line?, commit?, url?, width?, selector?, package?,
 * version? }, help?, count?, fingerprint }. Severity is one of critical, serious, moderate, minor, info. A fingerprint
 * leaves line numbers out, so a finding that only moved is the same finding.
 *
 * Nothing secret leaves a tool's output: gitleaks runs with --redact and only its rule, file, line and commit are
 * kept (never the match, the secret, or the commit's author and email); cookies are named, never shown.
 */
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCHEMA = 'openvibe.checks@1';
const SEVERITIES = Object.freeze(['critical', 'serious', 'moderate', 'minor', 'info']);
const RANK = Object.freeze(Object.fromEntries(SEVERITIES.map((s, i) => [s, i])));
const LIGHTHOUSE_VERSION = '12.8.2';
const AXE_VERSION = '4.13.0';
const AXE_TAGS = Object.freeze(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']);

const CHECKS = Object.freeze({
    gitleaks: Object.freeze({ tool: 'gitleaks', loop: 'security', what: 'secrets in the code', install: 'https://github.com/gitleaks/gitleaks#installing (brew install gitleaks, or the release binary)' }),
    osv: Object.freeze({ tool: 'osv-scanner', loop: 'security', what: 'dependencies with known vulnerabilities (npm audit when osv-scanner is missing)', install: 'https://google.github.io/osv-scanner/installation/ (go install github.com/google/osv-scanner/v2/cmd/osv-scanner@latest)' }),
    semgrep: Object.freeze({ tool: 'semgrep', loop: 'security', what: 'risky code patterns (injection, open redirects, missing checks)', install: 'pipx install semgrep (or brew install semgrep)' }),
    headers: Object.freeze({ tool: 'fetch', loop: 'security', what: 'a live page\'s security headers and cookies', install: null }),
    lighthouse: Object.freeze({ tool: 'lighthouse', loop: 'latency', what: 'load speed at phone size: LCP, CLS, TBT and the biggest savings', install: `npx runs lighthouse@${LIGHTHOUSE_VERSION}; it needs Chrome (CHROME_PATH)` }),
    axe: Object.freeze({ tool: 'axe-core', loop: 'accessibility', what: 'WCAG 2.2 AA problems on each page at each width', install: 'npm i -D playwright && npx playwright install chromium (axe-core comes from node_modules or the CDN)' }),
});
const LOOPS = Object.freeze({
    accessibility: Object.freeze(['axe']),
    security: Object.freeze(['gitleaks', 'osv', 'semgrep', 'headers']),
    latency: Object.freeze(['lighthouse']),
});

// ── one shape ───────────────────────────────────────────────

/** A tool's own severity word or score, as one of SEVERITIES. */
function severityOf(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v >= 9 ? 'critical' : v >= 7 ? 'serious' : v >= 4 ? 'moderate' : v > 0 ? 'minor' : 'info';
    const s = String(v || '').trim().toLowerCase();
    if (/^\d+(\.\d+)?$/.test(s)) return severityOf(Number(s));
    if (s === 'critical') return 'critical';
    if (['high', 'error', 'serious'].includes(s)) return 'serious';
    if (['medium', 'moderate', 'warning'].includes(s)) return 'moderate';
    if (['low', 'minor'].includes(s)) return 'minor';
    return 'info';
}

const text = (v, n = 300) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const WHERE_KEYS = ['file', 'line', 'commit', 'url', 'width', 'selector', 'package', 'version', 'ecosystem'];

function finding({ check, rule, severity, title, where = {}, help = null, count = null }) {
    const w = {};
    for (const k of WHERE_KEYS) {
        const v = where[k];
        if (v == null || v === '') continue;
        w[k] = k === 'line' || k === 'width' ? Number(v) : text(v, 500);
    }
    const out = { check, rule: text(rule, 200) || 'unknown', severity: SEVERITIES.includes(severity) ? severity : severityOf(severity), title: text(title) || text(rule, 200), where: w };
    if (help) out.help = text(help, 500);
    if (count != null && Number.isFinite(Number(count))) out.count = Number(count);
    return out;
}

/** Stable ids: check, rule and place without line numbers; repeats in one place are numbered in line order. */
function fingerprint(findings) {
    const seen = new Map();
    const sorted = findings.map((f, i) => ({ f, i })).sort((a, b) => (a.f.where.line || 0) - (b.f.where.line || 0) || a.i - b.i);
    for (const { f } of sorted) {
        const w = f.where;
        const key = [f.check, f.rule, w.file || '', w.url || '', w.width || '', w.package || '', w.version || '', w.selector && !w.url ? w.selector : ''].join('|');
        const n = (seen.get(key) || 0) + 1;
        seen.set(key, n);
        f.fingerprint = crypto.createHash('sha256').update(`${key}#${n}`).digest('hex').slice(0, 16);
    }
    return findings;
}

// A path in a report reads the same on every computer: relative to the project, with forward slashes. The path's own
// style picks the rules (a tool's /posix path checked on Windows, a C:\ path anywhere).
const rel = (dir, file) => {
    const f = String(file || '');
    const p = /^[A-Za-z]:[\\/]|\\/.test(`${dir || ''}${f}`) ? path.win32 : path.posix;
    if (!dir || !p.isAbsolute(f)) return f;
    const r = p.relative(dir, f);
    return (r.startsWith('..') ? f : r).split('\\').join('/');
};

// ── parsers: a tool's JSON → findings ───────────────────────

const parse = {
    /** gitleaks --report-format json (with --redact): rule, file, line, commit; nothing else. */
    gitleaks(json, { dir = null } = {}) {
        const rows = Array.isArray(json) ? json : [];
        return rows.map((r) => finding({
            check: 'gitleaks', rule: r.RuleID, severity: 'critical',
            title: `A secret (${text(r.RuleID, 80)}) in ${rel(dir, r.File)}`,
            where: { file: rel(dir, r.File), line: r.StartLine, commit: r.Commit ? String(r.Commit).slice(0, 12) : null },
            help: 'Remove it from the code (and the history, if it was committed) and rotate it: assume it is known.',
        }));
    },

    /** osv-scanner --format json: one finding per vulnerability group per package. */
    osv(json, { dir = null } = {}) {
        const out = [];
        for (const result of (json && Array.isArray(json.results) ? json.results : [])) {
            const file = rel(dir, result.source && result.source.path);
            for (const p of (Array.isArray(result.packages) ? result.packages : [])) {
                const pkg = p.package || {};
                const vulns = new Map((Array.isArray(p.vulnerabilities) ? p.vulnerabilities : []).map((v) => [v.id, v]));
                const groups = Array.isArray(p.groups) && p.groups.length ? p.groups : [...vulns.keys()].map((id) => ({ ids: [id] }));
                for (const g of groups) {
                    const ids = Array.isArray(g.ids) ? g.ids : [];
                    const v = ids.map((id) => vulns.get(id)).find(Boolean) || {};
                    const fixed = new Set();
                    for (const a of (Array.isArray(v.affected) ? v.affected : [])) {
                        for (const r of (Array.isArray(a.ranges) ? a.ranges : [])) for (const e of (r.events || [])) if (e.fixed) fixed.add(e.fixed);
                    }
                    const sev = g.max_severity != null && g.max_severity !== '' ? severityOf(Number(g.max_severity))
                        : severityOf(v.database_specific && v.database_specific.severity);
                    const rule = ids.find((id) => /^GHSA-/.test(id)) || ids[0] || v.id;
                    out.push(finding({
                        check: 'osv', rule, severity: sev,
                        title: `${pkg.name}@${pkg.version}: ${text(v.summary || v.details || rule, 200)}`,
                        where: { package: pkg.name, version: pkg.version, ecosystem: pkg.ecosystem, file },
                        help: fixed.size ? `Fixed in ${[...fixed].slice(0, 3).join(', ')}` : 'No fixed version yet: consider a replacement or a mitigation.',
                    }));
                }
            }
        }
        return out;
    },

    /** npm audit --json (lockfile v2+): advisories only, not the packages that merely depend on one. */
    npmAudit(json) {
        const out = [];
        const vulns = json && json.vulnerabilities && typeof json.vulnerabilities === 'object' ? json.vulnerabilities : {};
        for (const [name, v] of Object.entries(vulns)) {
            for (const via of (Array.isArray(v.via) ? v.via : [])) {
                if (!via || typeof via !== 'object') continue;
                const rule = (String(via.url || '').match(/GHSA-[\w-]+/) || [])[0] || String(via.source || via.title || name);
                const fix = v.fixAvailable;
                out.push(finding({
                    check: 'osv', rule, severity: severityOf(via.severity || v.severity),
                    title: `${name} ${text(via.range || v.range, 60)}: ${text(via.title, 200)}`,
                    where: { package: name, ecosystem: 'npm', file: 'package-lock.json' },
                    help: fix === true ? 'npm audit fix' : fix && typeof fix === 'object' ? `Update ${fix.name} to ${fix.version}${fix.isSemVerMajor ? ' (a major version)' : ''}` : 'No fix available yet.',
                }));
            }
        }
        return out;
    },

    /** semgrep --json. */
    semgrep(json, { dir = null } = {}) {
        return (json && Array.isArray(json.results) ? json.results : []).map((r) => {
            const meta = (r.extra && r.extra.metadata) || {};
            const refs = Array.isArray(meta.references) ? meta.references : [];
            return finding({
                check: 'semgrep', rule: r.check_id,
                severity: severityOf(meta.impact && /high/i.test(meta.impact) && /ERROR/i.test(r.extra && r.extra.severity) ? 'serious' : r.extra && r.extra.severity === 'INFO' ? 'minor' : r.extra && r.extra.severity),
                title: text(r.extra && r.extra.message, 300) || r.check_id,
                where: { file: rel(dir, r.path), line: r.start && r.start.line },
                help: refs[0] || meta.source || null,
            });
        });
    },

    /** A Lighthouse result (lhr): metrics, and the audits that cost the most time as findings. */
    lighthouse(lhr, { width = null } = {}) {
        const audits = (lhr && lhr.audits) || {};
        const url = lhr && (lhr.finalDisplayedUrl || lhr.finalUrl || lhr.requestedUrl);
        const num = (id) => (audits[id] && typeof audits[id].numericValue === 'number' ? audits[id].numericValue : null);
        const perf = lhr && lhr.categories && lhr.categories.performance;
        const metrics = {
            score: perf && typeof perf.score === 'number' ? Math.round(perf.score * 100) : null,
            lcp_ms: num('largest-contentful-paint'), cls: num('cumulative-layout-shift'), tbt_ms: num('total-blocking-time'),
            fcp_ms: num('first-contentful-paint'), si_ms: num('speed-index'),
        };
        for (const k of Object.keys(metrics)) if (metrics[k] != null && k !== 'cls') metrics[k] = Math.round(metrics[k]);
        if (metrics.cls != null) metrics.cls = Math.round(metrics.cls * 1000) / 1000;
        const formFactor = lhr && lhr.configSettings && lhr.configSettings.formFactor;
        const findings = [];
        for (const [id, a] of Object.entries(audits)) {
            if (!a || typeof a.score !== 'number' || a.score >= 0.9) continue;
            const ms = Math.max(
                a.details && typeof a.details.overallSavingsMs === 'number' ? a.details.overallSavingsMs : 0,
                a.metricSavings && typeof a.metricSavings === 'object' ? Math.max(0, ...['LCP', 'FCP', 'TBT', 'INP'].map((m) => Number(a.metricSavings[m]) || 0)) : 0,
            );
            const cls = a.metricSavings && Number(a.metricSavings.CLS) > 0 ? Number(a.metricSavings.CLS) : 0;
            if (ms < 50 && cls < 0.01) continue;
            findings.push(finding({
                check: 'lighthouse', rule: id, severity: ms >= 1000 || cls >= 0.1 ? 'serious' : ms >= 300 || cls >= 0.05 ? 'moderate' : 'minor',
                title: `${text(a.title, 200)}${a.displayValue ? ` (${text(a.displayValue, 60)})` : ms ? ` (about ${Math.round(ms)} ms)` : ''}`,
                where: { url, width: width || (formFactor === 'desktop' ? 1350 : 412) },
                help: text(String(a.description || '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'), 400),
            }));
        }
        return { findings, metrics: { url, form_factor: formFactor || null, ...metrics } };
    },

    /** axe-core results (axe.run): one finding per rule per page and width, with how many elements and the first. */
    axe(results, { url = null, width = null } = {}) {
        return (results && Array.isArray(results.violations) ? results.violations : []).map((v) => {
            const nodes = Array.isArray(v.nodes) ? v.nodes : [];
            const first = nodes[0] && Array.isArray(nodes[0].target) ? nodes[0].target.join(' ') : null;
            return finding({
                check: 'axe', rule: v.id, severity: severityOf(v.impact || 'moderate'),
                title: `${text(v.help, 200)} (${nodes.length} element${nodes.length === 1 ? '' : 's'})`,
                where: { url: url || (results && results.url), width, selector: first },
                help: v.helpUrl || null, count: nodes.length,
            });
        });
    },
};

// ── headers: no tool needed ─────────────────────────────────

/** A live page's security headers and cookies (names only), as findings. */
async function checkHeaders(url, { fetch = globalThis.fetch, timeoutMs = 15000 } = {}) {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'openvibe-checks (+https://openvibe.codes/loops)' } });
    const h = (n) => res.headers.get(n);
    const at = res.url || url;
    const out = [];
    const add = (rule, severity, title, help) => out.push(finding({ check: 'headers', rule, severity, title, where: { url: at }, help }));
    const csp = h('content-security-policy');
    if (!csp) add('csp-missing', 'serious', 'No Content-Security-Policy', 'Send a CSP that names where scripts, styles, images and frames may come from (start with default-src \'self\').');
    else {
        const script = (csp.match(/(?:^|;)\s*script-src([^;]*)/i) || csp.match(/(?:^|;)\s*default-src([^;]*)/i) || [])[1] || '';
        if (/'unsafe-inline'/.test(script) && !/'nonce-|'sha(256|384|512)-|'strict-dynamic'/.test(script)) add('csp-unsafe-inline', 'minor', 'The CSP lets any inline script run (\'unsafe-inline\' with no nonce or hash)', 'Move inline scripts to files, or give them a nonce or a hash.');
        if (!/frame-ancestors/i.test(csp) && !h('x-frame-options')) add('frame-ancestors-missing', 'moderate', 'Any site may frame this page (no frame-ancestors, no X-Frame-Options)', 'Add frame-ancestors \'self\' (or \'none\') to the CSP.');
    }
    if (!csp && !h('x-frame-options')) add('frame-ancestors-missing', 'moderate', 'Any site may frame this page (no frame-ancestors, no X-Frame-Options)', 'Add frame-ancestors \'self\' to a CSP, or X-Frame-Options: DENY.');
    if (/^https:/i.test(at) && !/max-age=\d{6,}/i.test(h('strict-transport-security') || '')) add('hsts-missing', 'moderate', 'No Strict-Transport-Security of at least a few months', 'Send Strict-Transport-Security: max-age=31536000; includeSubDomains.');
    if (!/nosniff/i.test(h('x-content-type-options') || '')) add('nosniff-missing', 'minor', 'No X-Content-Type-Options: nosniff', 'Send X-Content-Type-Options: nosniff.');
    if (!h('referrer-policy')) add('referrer-policy-missing', 'minor', 'No Referrer-Policy', 'Send Referrer-Policy: strict-origin-when-cross-origin.');
    const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of cookies) {
        const name = text(String(c).split('=')[0], 60);
        const lack = [!/;\s*secure/i.test(c) && /^https:/i.test(at) ? 'Secure' : null, !/;\s*httponly/i.test(c) ? 'HttpOnly' : null, !/;\s*samesite=/i.test(c) ? 'SameSite' : null].filter(Boolean);
        if (lack.length) add(`cookie-${lack.join('-').toLowerCase()}`, lack.includes('Secure') ? 'moderate' : 'minor', `Cookie ${name} without ${lack.join(', ')}`, 'Set Secure, HttpOnly (unless a script must read it) and SameSite=Lax or Strict.');
    }
    if (res.body && typeof res.body.cancel === 'function') await res.body.cancel().catch(() => {});
    return out;
}

// ── runners ─────────────────────────────────────────────────

/** child_process.execFile as a promise that never rejects on a non-zero exit (tools exit 1 when they find things). */
function defaultExec(cmd, args, { cwd, timeoutMs = 600000, env } = {}) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, env: env || process.env, windowsHide: true }, (err, stdout, stderr) => {
            if (err && (err.code === 'ENOENT' || err.code === 'EACCES')) return reject(Object.assign(new Error(`${cmd} is not installed`), { code: 'ENOENT' }));
            if (err && err.killed) return reject(Object.assign(new Error(`${cmd} took longer than ${Math.round(timeoutMs / 1000)} s`), { code: 'ETIMEDOUT' }));
            resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

const parseJson = (s, what) => {
    try { return JSON.parse(s); } catch { throw new Error(`${what} did not answer JSON`); }
};
const tmpFile = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ov-checks-')), name);

/** The pages a site check visits: the site itself, or each of `pages` on it. */
function urlsOf(site, pages) {
    if (!site) return [];
    const base = String(site);
    const list = Array.isArray(pages) && pages.length ? pages : [''];
    return [...new Set(list.map((p) => (p ? new URL(String(p), base.endsWith('/') ? base : `${base}/`).toString() : base)))];
}

const RUNNERS = {
    async gitleaks({ dir, exec, timeoutMs }) {
        const report = tmpFile('gitleaks.json');
        try {
            let r = await exec('gitleaks', ['dir', '--redact', '--no-banner', '--exit-code', '0', '--report-format', 'json', '--report-path', report, dir], { cwd: dir, timeoutMs });
            if (r.code !== 0 && /unknown command/i.test(r.stderr)) {
                r = await exec('gitleaks', ['detect', '--no-git', '--source', dir, '--redact', '--no-banner', '--exit-code', '0', '--report-format', 'json', '--report-path', report], { cwd: dir, timeoutMs });
            }
            if (r.code !== 0) throw new Error(`gitleaks failed: ${text(r.stderr, 200)}`);
            return { findings: parse.gitleaks(parseJson(fs.readFileSync(report, 'utf8') || '[]', 'gitleaks'), { dir }) };
        } finally {
            fs.rmSync(path.dirname(report), { recursive: true, force: true });
        }
    },

    async osv({ dir, exec, timeoutMs }) {
        try {
            let r = await exec('osv-scanner', ['scan', 'source', '-r', '--format', 'json', dir], { cwd: dir, timeoutMs });
            if (!r.stdout.trim().startsWith('{')) r = await exec('osv-scanner', ['--format', 'json', '-r', dir], { cwd: dir, timeoutMs });
            if (!r.stdout.trim().startsWith('{')) {
                if (/no package sources found/i.test(r.stderr)) return { findings: [], note: 'no lockfile or manifest to scan' };
                throw new Error(`osv-scanner failed: ${text(r.stderr, 200)}`);
            }
            return { findings: parse.osv(parseJson(r.stdout, 'osv-scanner'), { dir }), tool: 'osv-scanner' };
        } catch (e) {
            if (e.code !== 'ENOENT' || !fs.existsSync(path.join(dir, 'package-lock.json'))) throw e;
            const r = await exec('npm', ['audit', '--json'], { cwd: dir, timeoutMs });
            return { findings: parse.npmAudit(parseJson(r.stdout, 'npm audit')), tool: 'npm audit' };
        }
    },

    async semgrep({ dir, exec, timeoutMs }) {
        const r = await exec('semgrep', ['scan', '--config', 'p/default', '--json', '--quiet', '--metrics=off', dir], { cwd: dir, timeoutMs });
        if (!r.stdout.trim().startsWith('{')) throw new Error(`semgrep failed: ${text(r.stderr, 200)}`);
        const json = parseJson(r.stdout, 'semgrep');
        return { findings: parse.semgrep(json, { dir }), note: Array.isArray(json.errors) && json.errors.length ? `${json.errors.length} file(s) semgrep could not read` : undefined };
    },

    async headers({ urls, fetch, timeoutMs }) {
        if (!urls.length) return { skipped: 'needs a site (--site https://…)' };
        const findings = [];
        for (const u of urls) findings.push(...await checkHeaders(u, { fetch, timeoutMs: Math.min(timeoutMs, 30000) }));
        return { findings };
    },

    async lighthouse({ urls, widths, exec, timeoutMs, dir }) {
        if (!urls.length) return { skipped: 'needs a site (--site https://…)' };
        const findings = [];
        const metrics = [];
        const desktop = widths.some((w) => w >= 1000);
        const phone = !widths.length || widths.some((w) => w < 1000);
        for (const u of urls) {
            for (const preset of [phone ? 'mobile' : null, desktop ? 'desktop' : null].filter(Boolean)) {
                const args = ['-y', `lighthouse@${LIGHTHOUSE_VERSION}`, u, '--output=json', '--output-path=stdout', '--quiet', '--only-categories=performance', '--chrome-flags=--headless=new --no-sandbox'];
                if (preset === 'desktop') args.push('--preset=desktop');
                const r = await exec('npx', args, { cwd: dir, timeoutMs });
                if (!r.stdout.trim().startsWith('{')) throw new Error(`lighthouse failed on ${u}: ${text(r.stderr, 200)}`);
                const got = parse.lighthouse(parseJson(r.stdout, 'lighthouse'), { width: preset === 'desktop' ? widths.find((w) => w >= 1000) || 1350 : widths.find((w) => w < 1000) || 412 });
                findings.push(...got.findings);
                metrics.push({ ...got.metrics, width: preset === 'desktop' ? widths.find((w) => w >= 1000) || 1350 : widths.find((w) => w < 1000) || 412 });
            }
        }
        return { findings, metrics };
    },

    async axe({ urls, widths, dir, browser, axeSource, fetch, timeoutMs }) {
        if (!urls.length) return { skipped: 'needs a site (--site https://… or a local address)' };
        const source = axeSource || await loadAxe({ dir, fetch });
        let own = null;
        let b = browser;
        if (!b || typeof b.newPage !== 'function') {
            const launcher = b && typeof b.launch === 'function' ? b : findPlaywright(dir);
            own = await launcher.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
            b = own;
        }
        const findings = [];
        try {
            for (const u of urls) {
                for (const width of widths.length ? widths : [390, 1280]) {
                    const page = await b.newPage({ viewport: { width, height: 900 } });
                    try {
                        await page.goto(u, { waitUntil: 'load', timeout: Math.min(timeoutMs, 60000) });
                        await page.waitForTimeout(800);
                        await page.addScriptTag({ content: source });
                        const results = await page.evaluate((tags) => globalThis.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations'] }), [...AXE_TAGS]);
                        findings.push(...parse.axe(results, { url: u, width }));
                    } finally {
                        await page.close().catch(() => {});
                    }
                }
            }
        } finally {
            if (own) await own.close().catch(() => {});
        }
        return { findings };
    },
};

/** Playwright's chromium from the project being checked (the SDK itself depends on nothing). */
function findPlaywright(dir) {
    const { createRequire } = require('module');
    for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
        try {
            const pw = createRequire(path.join(dir || process.cwd(), 'noop.js'))(name);
            if (pw && pw.chromium) return pw.chromium;
        } catch { /* next */ }
    }
    throw Object.assign(new Error('playwright is not installed here'), { code: 'ENOENT' });
}

/** axe-core's source: the project's own copy, else the pinned release from the CDN. */
async function loadAxe({ dir, fetch = globalThis.fetch }) {
    const { createRequire } = require('module');
    try { return fs.readFileSync(createRequire(path.join(dir || process.cwd(), 'noop.js')).resolve('axe-core/axe.min.js'), 'utf8'); } catch { /* CDN */ }
    const res = await fetch(`https://cdn.jsdelivr.net/npm/axe-core@${AXE_VERSION}/axe.min.js`, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`axe-core ${AXE_VERSION} could not be fetched (${res.status})`);
    return res.text();
}

/** Check ids from ids and loop names, in a stable order, unknown words refused. */
function resolve(what) {
    const words = (Array.isArray(what) ? what : String(what || '').split(/[\s,]+/)).map((w) => String(w).trim().toLowerCase()).filter(Boolean);
    if (!words.length) throw new Error(`Name a loop (${Object.keys(LOOPS).join(', ')}) or checks (${Object.keys(CHECKS).join(', ')})`);
    const ids = new Set();
    for (const w of words) {
        if (w === 'all') Object.keys(CHECKS).forEach((id) => ids.add(id));
        else if (LOOPS[w]) LOOPS[w].forEach((id) => ids.add(id));
        else if (CHECKS[w]) ids.add(w);
        else throw new Error(`${w} is not a loop (${Object.keys(LOOPS).join(', ')}) or a check (${Object.keys(CHECKS).join(', ')})`);
    }
    return Object.keys(CHECKS).filter((id) => ids.has(id));
}

function summarize(findings) {
    const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
    const byCheck = {};
    for (const f of findings) {
        bySeverity[f.severity] += 1;
        byCheck[f.check] = (byCheck[f.check] || 0) + 1;
    }
    return { total: findings.length, by_severity: bySeverity, by_check: byCheck };
}

/** Run checks (ids or loop names) and gather one report. */
async function run(what, opts = {}) {
    const ids = resolve(what);
    const dir = path.resolve(opts.dir || process.cwd());
    const widths = (Array.isArray(opts.widths) ? opts.widths : String(opts.widths || '').split(',')).map(Number).filter((n) => n >= 200 && n <= 4000);
    const urls = urlsOf(opts.site, opts.pages);
    const ctx = {
        dir, urls, widths, exec: opts.exec || defaultExec, fetch: opts.fetch || globalThis.fetch, browser: opts.browser || null,
        axeSource: opts.axeSource || null, timeoutMs: opts.timeoutMs || 10 * 60000,
    };
    const log = typeof opts.log === 'function' ? opts.log : () => {};
    const checks = [];
    for (const id of ids) {
        const c = CHECKS[id];
        const t0 = Date.now();
        log(`${id}: ${c.what}…`);
        const entry = { id, tool: c.tool, available: true, findings: [] };
        try {
            const r = await RUNNERS[id](ctx);
            if (r.skipped) Object.assign(entry, { skipped: r.skipped });
            entry.findings = fingerprint(r.findings || []);
            if (r.metrics) entry.metrics = r.metrics;
            if (r.tool) entry.tool = r.tool;
            if (r.note) entry.note = r.note;
        } catch (e) {
            if (e && e.code === 'ENOENT') Object.assign(entry, { available: false, install: c.install });
            else entry.error = text(e && e.message, 300);
        }
        entry.took_ms = Date.now() - t0;
        log(`${id}: ${entry.available === false ? 'not installed' : entry.error ? `failed: ${entry.error}` : entry.skipped ? `skipped: ${entry.skipped}` : `${entry.findings.length} finding(s)`}`);
        checks.push(entry);
    }
    const findings = checks.flatMap((c) => c.findings).sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.check.localeCompare(b.check));
    return {
        schema: SCHEMA, at: new Date().toISOString(), dir: opts.reportDir === false ? undefined : path.basename(dir), site: opts.site || null,
        pages: urls, widths, checks, summary: summarize(findings),
    };
}

// ── compare and write up ────────────────────────────────────

const allFindings = (report) => (report && Array.isArray(report.checks) ? report.checks.flatMap((c) => (Array.isArray(c.findings) ? c.findings : [])) : []);

/** What changed between two reports: the proof of a fix. Only checks that ran in both count. */
function compare(before, after) {
    if (!before || before.schema !== SCHEMA || !after || after.schema !== SCHEMA) throw new Error(`compare takes two ${SCHEMA} reports`);
    const ran = (r) => new Set(r.checks.filter((c) => c.available !== false && !c.error && !c.skipped).map((c) => c.id));
    const both = [...ran(before)].filter((id) => ran(after).has(id));
    const pick = (r) => new Map(allFindings(r).filter((f) => both.includes(f.check)).map((f) => [f.fingerprint, f]));
    const a = pick(before);
    const b = pick(after);
    const order = (x, y) => RANK[x.severity] - RANK[y.severity];
    const fixed = [...a.values()].filter((f) => !b.has(f.fingerprint)).sort(order);
    const added = [...b.values()].filter((f) => !a.has(f.fingerprint)).sort(order);
    const kept = [...b.values()].filter((f) => a.has(f.fingerprint)).sort(order);
    const metrics = [];
    for (const id of both) {
        const mb = (before.checks.find((c) => c.id === id) || {}).metrics;
        const ma = (after.checks.find((c) => c.id === id) || {}).metrics;
        if (!Array.isArray(mb) || !Array.isArray(ma)) continue;
        for (const m of ma) {
            const o = mb.find((x) => x.url === m.url && x.width === m.width);
            if (!o) continue;
            for (const k of ['score', 'lcp_ms', 'cls', 'tbt_ms', 'fcp_ms', 'si_ms']) {
                if (typeof o[k] !== 'number' || typeof m[k] !== 'number') continue;
                metrics.push({ check: id, url: m.url, width: m.width, metric: k, before: o[k], after: m[k], delta: Math.round((m[k] - o[k]) * 1000) / 1000 });
            }
        }
    }
    const weight = (list) => list.reduce((n, f) => n + (10 ** (4 - RANK[f.severity])), 0);
    return {
        schema: 'openvibe.checks.compare@1', checks: both, fixed, added, kept, metrics,
        better: weight(added) < weight(fixed) || (fixed.length === 0 && added.length === 0 && metrics.some((m) => (m.metric === 'score' ? m.delta > 0 : m.delta < 0))),
    };
}

const where = (f) => {
    const w = f.where || {};
    if (w.file) return `\`${w.file}${w.line ? `:${w.line}` : ''}\``;
    if (w.package) return `\`${w.package}${w.version ? `@${w.version}` : ''}\``;
    if (w.url) return `${w.url}${w.width ? ` at ${w.width} px` : ''}${w.selector ? ` \`${w.selector}\`` : ''}`;
    return '';
};
const md = (s) => String(s).replace(/\|/g, '\\|').replace(/</g, '&lt;');
const line = (f) => `- **${f.severity}** ${md(f.title)} — ${where(f)}${f.help && /^https?:/.test(f.help) ? ` ([why](${f.help}))` : ''}`;

/** A pull request's section: a report's findings, or a comparison's before and after. */
function markdown(doc, { limit = 15 } = {}) {
    if (doc && doc.schema === 'openvibe.checks.compare@1') {
        const out = [`### Checks before and after (${doc.checks.join(', ') || 'none ran in both'})`, '',
            `**${doc.fixed.length} fixed**, ${doc.added.length} new, ${doc.kept.length} still open.`];
        if (doc.fixed.length) out.push('', '**Fixed**', ...doc.fixed.slice(0, limit).map(line));
        if (doc.added.length) out.push('', '**New** (look at these before merging)', ...doc.added.slice(0, limit).map(line));
        if (doc.metrics.length) {
            out.push('', '| Page | Width | Metric | Before | After |', '|---|---|---|---|---|');
            for (const m of doc.metrics) out.push(`| ${md(m.url)} | ${m.width} | ${m.metric} | ${m.before} | ${m.after} |`);
        }
        if (doc.kept.length) out.push('', `<details><summary>${doc.kept.length} still open</summary>`, '', ...doc.kept.slice(0, 50).map(line), '', '</details>');
        return out.join('\n');
    }
    if (!doc || doc.schema !== SCHEMA) throw new Error(`markdown takes an ${SCHEMA} report or a comparison`);
    const s = doc.summary;
    const out = [`### Checks (${doc.checks.map((c) => c.id).join(', ')})`, '',
        `${s.total} finding(s): ${SEVERITIES.filter((x) => s.by_severity[x]).map((x) => `${s.by_severity[x]} ${x}`).join(', ') || 'none'}.`];
    for (const c of doc.checks) {
        if (c.available === false) out.push(`- ${c.id}: not installed (${c.install})`);
        else if (c.error) out.push(`- ${c.id}: failed (${md(c.error)})`);
        else if (c.skipped) out.push(`- ${c.id}: skipped (${md(c.skipped)})`);
    }
    const all = allFindings(doc).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
    if (all.length) out.push('', ...all.slice(0, limit).map(line));
    if (all.length > limit) out.push(`- … and ${all.length - limit} more`);
    for (const c of doc.checks) {
        if (!Array.isArray(c.metrics) || !c.metrics.length) continue;
        out.push('', '| Page | Width | Score | LCP | CLS | TBT |', '|---|---|---|---|---|---|');
        for (const m of c.metrics) out.push(`| ${md(m.url)} | ${m.width} | ${m.score ?? '—'} | ${m.lcp_ms != null ? `${(m.lcp_ms / 1000).toFixed(1)} s` : '—'} | ${m.cls ?? '—'} | ${m.tbt_ms != null ? `${m.tbt_ms} ms` : '—'} |`);
    }
    return out.join('\n');
}

module.exports = {
    SCHEMA, SEVERITIES, CHECKS, LOOPS, LIGHTHOUSE_VERSION, AXE_VERSION, AXE_TAGS,
    run, compare, markdown, parse, checkHeaders, severityOf, resolve, urlsOf, fingerprint,
};
