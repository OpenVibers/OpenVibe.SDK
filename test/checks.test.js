'use strict';
// openvibe-sdk/checks: the Loop's measuring tools (plan §AD.37). Every tool's real JSON shape becomes one finding
// shape, nothing secret survives, a fix is proven by comparing two runs, and the CLI writes what a PR needs. No tool is
// run here: exec, fetch and the browser are stand-ins that answer like the real ones (the Lighthouse fixture is a
// trimmed real run on openvibe.report, 2026-11-29).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const checks = require('../src/checks');
const cli = require('../bin/openvibe-checks');

const fx = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'testdata', 'checks', `${name}.json`), 'utf8'));
let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };

(async () => {
    // Severity words and scores from every tool land on one scale.
    assert.deepStrictEqual(['critical', 'HIGH', 'ERROR', 'serious', 'MODERATE', 'WARNING', 'low', 'INFO', 9.8, 7.4, 5, 0.1, 0, '7.5'].map(checks.severityOf),
        ['critical', 'serious', 'serious', 'serious', 'moderate', 'moderate', 'minor', 'info', 'critical', 'serious', 'moderate', 'minor', 'info', 'serious']);
    n++;

    // gitleaks: rule, file (relative to the project), line, short commit; never the secret, the match, the author or email.
    const leaks = checks.parse.gitleaks(fx('gitleaks'), { dir: '/work/app' });
    ok(leaks.length === 2 && leaks[0].severity === 'critical' && leaks[0].where.file === 'src/config.js' && leaks[0].where.line === 12 && leaks[0].where.commit === 'db4e8f8d7964', 'gitleaks: where, not what');
    const leakText = JSON.stringify(leaks);
    ok(!/REDACTED|someone@example|Someone Example|add config/.test(leakText), 'nothing of the secret or its author survives');
    ok(!('commit' in leaks[1].where), 'a finding outside history has no commit');

    // osv-scanner groups (CVSS max severity, the GHSA id first, the fixed version) and plain vulnerabilities.
    const osv = checks.parse.osv(fx('osv'), { dir: '/work/app' });
    ok(osv.length === 2, 'one finding per group or vulnerability');
    ok(osv[0].rule === 'GHSA-p6mc-m468-83gw' && osv[0].severity === 'serious' && osv[0].help === 'Fixed in 4.17.19' && osv[0].where.file === 'package-lock.json', 'osv: GHSA id, CVSS 7.4 is serious, the fix');
    ok(osv[1].severity === 'minor' && /left-pad@1\.0\.0/.test(osv[1].title), 'osv: a database severity when no group');

    // npm audit: the advisory, not the packages that only depend on it.
    const audit = checks.parse.npmAudit(fx('npm-audit'));
    ok(audit.length === 1 && audit[0].rule === 'GHSA-xvch-5gv4-984h' && audit[0].severity === 'critical' && audit[0].help === 'npm audit fix', 'npm audit: advisories only');

    // semgrep: message, file and line; ERROR with high impact is serious.
    const sg = checks.parse.semgrep(fx('semgrep'), { dir: '/work/app' });
    ok(sg.length === 2 && sg[0].severity === 'moderate' && sg[0].where.file === 'server/routes.js' && /owasp/.test(sg[0].help), 'semgrep: warning is moderate, with its reference');
    ok(sg[1].severity === 'serious' && sg[1].where.line === 9, 'semgrep: error is serious');

    // Lighthouse (a real run): metrics rounded, findings for the audits that cost time.
    const lh = checks.parse.lighthouse(fx('lighthouse'), { width: 412 });
    ok(lh.metrics.score === 90 && lh.metrics.lcp_ms === 3052 && lh.metrics.cls === 0 && lh.metrics.form_factor === 'mobile', 'lighthouse metrics');
    ok(lh.findings.some((f) => f.rule === 'render-blocking-resources' && f.severity === 'moderate' && /280 ms/.test(f.title)), 'lighthouse: render blocking, with its savings');
    ok(lh.findings.every((f) => f.where.url === 'https://openvibe.report/' && f.where.width === 412 && !/\]\(http/.test(f.help || '')), 'lighthouse: the page, the width, plain help');

    // axe: one finding per rule per page and width, how many elements, the first.
    const ax = checks.parse.axe(fx('axe'), { width: 390 });
    ok(ax.length === 2 && ax[0].count === 2 && ax[0].where.selector === '.hero p.lead' && ax[1].severity === 'critical' && ax[0].where.url === 'https://example.test/', 'axe findings');

    // Fingerprints leave the line out: a finding that only moved is the same finding.
    const a = checks.fingerprint(checks.parse.semgrep(fx('semgrep'), { dir: '/work/app' }));
    const moved = fx('semgrep');
    moved.results[0].start.line = 60;
    const b = checks.fingerprint(checks.parse.semgrep(moved, { dir: '/work/app' }));
    ok(a[0].fingerprint === b[0].fingerprint && a[0].fingerprint !== a[1].fingerprint && /^[0-9a-f]{16}$/.test(a[0].fingerprint), 'stable fingerprints');

    // Words: loops and checks, in a stable order; anything else is refused.
    assert.deepStrictEqual(checks.resolve('security'), ['gitleaks', 'osv', 'semgrep', 'headers']);
    assert.deepStrictEqual(checks.resolve('latency, axe'), ['lighthouse', 'axe']);
    assert.strictEqual(checks.resolve('all').length, 6);
    assert.throws(() => checks.resolve('speed-ish'), /not a loop/);
    assert.throws(() => checks.resolve(''), /Name a loop/);
    assert.deepStrictEqual(checks.urlsOf('https://x.test', ['/', '/a', 'b']), ['https://x.test/', 'https://x.test/a', 'https://x.test/b']);
    n += 6;

    // Headers: what is missing, and cookies by name only.
    const fakeFetch = (headers, cookies = []) => async (url) => ({
        url, headers: { get: (k) => headers[k.toLowerCase()] || null, getSetCookie: () => cookies }, body: { cancel: async () => {} },
    });
    const bare = await checks.checkHeaders('https://x.test/', { fetch: fakeFetch({}, ['sid=abc123; Path=/']) });
    const rules = bare.map((f) => f.rule);
    ok(['csp-missing', 'frame-ancestors-missing', 'hsts-missing', 'nosniff-missing', 'referrer-policy-missing', 'cookie-secure-httponly-samesite'].every((r) => rules.includes(r)), 'every missing header');
    ok(!JSON.stringify(bare).includes('abc123') && bare.some((f) => f.title === 'Cookie sid without Secure, HttpOnly, SameSite'), 'cookies named, never shown');
    const good = await checks.checkHeaders('https://x.test/', { fetch: fakeFetch({
        'content-security-policy': "default-src 'self'; script-src 'self' 'nonce-r4nd'; frame-ancestors 'none'",
        'strict-transport-security': 'max-age=31536000', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    }, ['sid=x; Secure; HttpOnly; SameSite=Lax']) });
    ok(good.length === 0, 'a well-set page has nothing');
    const inline = await checks.checkHeaders('https://x.test/', { fetch: fakeFetch({ 'content-security-policy': "script-src 'self' 'unsafe-inline'", 'x-frame-options': 'DENY' }) });
    ok(inline.some((f) => f.rule === 'csp-unsafe-inline') && !inline.some((f) => f.rule === 'frame-ancestors-missing'), 'unsafe-inline without a nonce; X-Frame-Options counts');

    // run(): every runner through stand-ins. gitleaks writes its report file; osv-scanner is missing so npm audit
    // answers (there is a lockfile); semgrep is missing and says how to install it; Lighthouse at both widths; axe
    // through a stand-in browser.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-test-'));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
    const calls = [];
    const exec = async (cmd, args) => {
        calls.push([cmd, ...args].join(' '));
        if (cmd === 'gitleaks') {
            const out = args[args.indexOf('--report-path') + 1];
            fs.writeFileSync(out, JSON.stringify(fx('gitleaks').map((r) => ({ ...r, File: path.join(dir, path.basename(r.File)) }))));
            return { code: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'osv-scanner' || cmd === 'semgrep') throw Object.assign(new Error(`${cmd} is not installed`), { code: 'ENOENT' });
        if (cmd === 'npm') return { code: 1, stdout: JSON.stringify(fx('npm-audit')), stderr: '' };
        if (cmd === 'npx') {
            const lhr = fx('lighthouse');
            if (args.includes('--preset=desktop')) lhr.configSettings.formFactor = 'desktop';
            return { code: 0, stdout: JSON.stringify(lhr), stderr: '' };
        }
        throw new Error(`unexpected ${cmd}`);
    };
    const pages = [];
    const browser = {
        newPage: async ({ viewport }) => ({
            goto: async (u) => pages.push(`${u}@${viewport.width}`), waitForTimeout: async () => {}, addScriptTag: async ({ content }) => assert.strictEqual(content, '/* axe */'),
            evaluate: async (_fn, tags) => { assert.deepStrictEqual(tags, checks.AXE_TAGS); return fx('axe'); }, close: async () => {},
        }),
    };
    const logs = [];
    const report = await checks.run('security,latency,accessibility', {
        dir, site: 'https://x.test', pages: ['/'], widths: '390,1280', exec, fetch: fakeFetch({}), browser, axeSource: '/* axe */', log: (m) => logs.push(m),
    });
    const by = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    ok(report.schema === 'openvibe.checks@1' && report.checks.length === 6, 'six checks ran');
    ok(by.gitleaks.findings.length === 2 && by.gitleaks.findings.every((f) => f.fingerprint) && /^gitleaks dir --redact/.test(calls[0]), 'gitleaks: redacted, findings fingerprinted');
    ok(by.osv.tool === 'npm audit' && by.osv.findings.length === 1, 'no osv-scanner: npm audit answers');
    ok(by.semgrep.available === false && /pipx install semgrep/.test(by.semgrep.install), 'missing semgrep says how to install, never throws');
    ok(by.lighthouse.metrics.length === 2 && by.lighthouse.metrics.map((m) => m.width).join() === '390,1280', 'lighthouse at phone and desktop');
    ok(pages.join() === 'https://x.test/@390,https://x.test/@1280' && by.axe.findings.length === 4, 'axe on each page at each width');
    ok(report.summary.total === report.checks.reduce((s, c) => s + c.findings.length, 0) && report.summary.by_severity.critical >= 3, 'summary');
    ok(logs.some((l) => l === 'semgrep: not installed'), 'progress is told');
    const noSite = await checks.run('headers', { dir, exec });
    ok(noSite.checks[0].skipped && noSite.summary.total === 0, 'a site check without a site is skipped, not failed');

    // compare(): the proof. The contrast problem is fixed, a new one appears, Lighthouse got faster.
    const after = JSON.parse(JSON.stringify(report));
    const axAfter = after.checks.find((c) => c.id === 'axe');
    axAfter.findings = axAfter.findings.filter((f) => f.rule !== 'color-contrast');
    axAfter.findings.push({ ...axAfter.findings[0], rule: 'image-alt', title: 'Images must have alternate text (1 element)', severity: 'critical', fingerprint: 'feedfacefeedface' });
    after.checks.find((c) => c.id === 'lighthouse').metrics[0].lcp_ms = 2100;
    const cmp = checks.compare(report, after);
    ok(cmp.fixed.length === 2 && cmp.fixed.every((f) => f.rule === 'color-contrast') && cmp.added.length === 1 && cmp.added[0].rule === 'image-alt', 'fixed and new by fingerprint');
    ok(!cmp.checks.includes('semgrep'), 'a check that did not run in both is left out');
    ok(cmp.metrics.some((m) => m.metric === 'lcp_ms' && m.before === 3052 && m.after === 2100 && m.delta === -952), 'metric deltas');
    ok(cmp.better === false, 'a new critical outweighs two fixed serious ones');
    assert.throws(() => checks.compare({}, report), /two openvibe\.checks@1 reports/);
    n++;

    // markdown(): what a pull request carries.
    const mdReport = checks.markdown(report);
    ok(/### Checks \(gitleaks, osv, semgrep, headers, lighthouse, axe\)/.test(mdReport) && /semgrep: not installed/.test(mdReport) && /\| https:\/\/openvibe\.report\/ \| 390 \| 90 \| 3\.1 s \|/.test(mdReport), 'report section');
    const mdCmp = checks.markdown(cmp);
    ok(/\*\*2 fixed\*\*, 1 new/.test(mdCmp) && /\*\*New\*\* \(look at these before merging\)/.test(mdCmp) && /\| lcp_ms \| 3052 \| 2100 \|/.test(mdCmp), 'comparison section');

    // The CLI: list, run to a file, compare to markdown, usage errors are 2, --fail-on is 1.
    const sink = () => { const s = { text: '', write: (t) => { s.text += t; } }; return s; };
    let o = sink(); let e = sink();
    ok(await cli.main(['list'], { out: o, err: e }) === 0 && /^gitleaks\s+security/m.test(o.text), 'cli list');
    const before = path.join(dir, '.openvibe', 'before.json');
    o = sink(); e = sink();
    ok(await cli.main(['run', 'security', '--dir', dir, '--out', before, '--quiet'], { out: o, err: e, deps: { exec, fetch: fakeFetch({}) } }) === 0 && JSON.parse(fs.readFileSync(before, 'utf8')).schema === 'openvibe.checks@1', 'cli run --out');
    o = sink(); e = sink();
    ok(await cli.main(['run', 'security', '--dir', dir, '--fail-on', 'critical', '--quiet'], { out: o, err: e, deps: { exec, fetch: fakeFetch({}) } }) === 1, 'cli --fail-on critical');
    o = sink(); e = sink();
    ok(await cli.main(['compare', before, before, '--markdown'], { out: o, err: e }) === 0 && /\*\*0 fixed\*\*, 0 new/.test(o.text) && /0 fixed, 0 new/.test(e.text), 'cli compare');
    o = sink(); e = sink();
    ok(await cli.main(['run'], { out: o, err: e }) === 2 && await cli.main(['run', 'x', '--fail-on', 'bad'], { out: o, err: e }) === 2 && await cli.main(['nope'], { out: o, err: e }) === 2 && await cli.main(['run', 'headers', '--site', 'ftp://x'], { out: o, err: e }) === 2, 'cli usage errors are 2');

    // The package: a server-only subpath with its ESM entry, and the CLI as a bin.
    const pkg = require('../package.json');
    assert.deepStrictEqual(pkg.exports['./checks'], { types: './types/checks.d.ts', browser: null, import: './esm/checks.mjs', default: './src/checks.js' });
    assert.strictEqual(pkg.bin['openvibe-checks'], 'bin/openvibe-checks.js');
    const esm = await import('../esm/checks.mjs');
    ok(esm.run === checks.run && esm.compare === checks.compare && esm.default === checks, 'the ESM entry is the same module');

    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`checks: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
