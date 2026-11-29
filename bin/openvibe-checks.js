#!/usr/bin/env node
'use strict';
/**
 * openvibe-checks — measure a project the way an OpenVibe Loop does (openvibe-sdk/checks), and prove a fix.
 *
 *   openvibe-checks run security --dir . --out .openvibe/checks-before.json
 *   openvibe-checks run accessibility,latency --site https://example.com --pages /,/pricing --widths 390,1280
 *   openvibe-checks compare .openvibe/checks-before.json .openvibe/checks-after.json --markdown
 *   openvibe-checks list
 *
 * Without installing: npx -y --package=https://codeload.github.com/OpenVibers/OpenVibe.SDK/tar.gz/refs/tags/vX.Y.Z openvibe-checks …
 * Exit status: 0 done, 1 a finding at or above --fail-on (or a check failed with --strict), 2 bad usage.
 */
const fs = require('fs');
const path = require('path');
const checks = require('../src/checks');

const USAGE = `Usage:
  openvibe-checks run <loop|check>[,…] [--dir DIR] [--site URL] [--pages /,/a] [--widths 390,1280]
                      [--out FILE] [--markdown] [--fail-on SEVERITY] [--strict] [--quiet]
  openvibe-checks compare <before.json> <after.json> [--markdown] [--out FILE]
  openvibe-checks list

Loops: ${Object.entries(checks.LOOPS).map(([k, v]) => `${k} (${v.join(', ')})`).join('; ')}. "all" runs every check.
Severities: ${checks.SEVERITIES.join(', ')}.`;

function parseArgs(argv) {
    const out = { _: [] };
    const value = (i, a) => {
        if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
        return argv[i + 1];
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (['--dir', '--site', '--pages', '--widths', '--out', '--fail-on'].includes(a)) { out[a.slice(2).replace('-on', 'On')] = value(i, a); i++; }
        else if (a === '--markdown') out.markdown = true;
        else if (a === '--strict') out.strict = true;
        else if (a === '--quiet' || a === '-q') out.quiet = true;
        else if (a === '--help' || a === '-h') out.help = true;
        else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
        else out._.push(a);
    }
    return out;
}

function write(file, body) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, body);
}

async function main(argv, { out = process.stdout, err = process.stderr, deps = {} } = {}) {
    let a;
    try { a = parseArgs(argv); } catch (e) { err.write(`${e.message}\n${USAGE}\n`); return 2; }
    const [verb, ...rest] = a._;
    if (a.help || !verb) { (a.help ? out : err).write(`${USAGE}\n`); return a.help ? 0 : 2; }

    if (verb === 'list') {
        for (const [id, c] of Object.entries(checks.CHECKS)) out.write(`${id.padEnd(11)} ${c.loop.padEnd(14)} ${c.what}${c.install ? `\n${' '.repeat(27)}install: ${c.install}` : ''}\n`);
        return 0;
    }

    if (verb === 'compare') {
        if (rest.length !== 2) { err.write(`compare takes two report files\n${USAGE}\n`); return 2; }
        let cmp;
        try { cmp = checks.compare(JSON.parse(fs.readFileSync(rest[0], 'utf8')), JSON.parse(fs.readFileSync(rest[1], 'utf8'))); } catch (e) { err.write(`${e.message}\n`); return 2; }
        const body = a.markdown ? `${checks.markdown(cmp)}\n` : `${JSON.stringify(cmp, null, 2)}\n`;
        if (a.out) write(a.out, body); else out.write(body);
        if (!a.quiet) err.write(`${cmp.fixed.length} fixed, ${cmp.added.length} new, ${cmp.kept.length} still open\n`);
        return 0;
    }

    if (verb !== 'run') { err.write(`unknown command ${verb}\n${USAGE}\n`); return 2; }
    if (!rest.length) { err.write(`run needs a loop or checks\n${USAGE}\n`); return 2; }
    if (a.failOn && !checks.SEVERITIES.includes(a.failOn)) { err.write(`--fail-on is one of ${checks.SEVERITIES.join(', ')}\n`); return 2; }
    if (a.site && !/^https?:\/\/[^\s]+$/.test(a.site)) { err.write('--site is an http(s) address\n'); return 2; }
    let report;
    try {
        report = await checks.run(rest.join(','), {
            dir: a.dir || process.cwd(), site: a.site || null, pages: a.pages ? a.pages.split(',') : null, widths: a.widths || '',
            log: a.quiet ? null : (m) => err.write(`${m}\n`), ...deps,
        });
    } catch (e) { err.write(`${e.message}\n`); return 2; }
    const body = a.markdown ? `${checks.markdown(report)}\n` : `${JSON.stringify(report, null, 2)}\n`;
    if (a.out) {
        write(a.out, `${JSON.stringify(report, null, 2)}\n`);
        if (a.markdown) out.write(body);
    } else out.write(body);
    const rank = Object.fromEntries(checks.SEVERITIES.map((s, i) => [s, i]));
    const bad = a.failOn ? report.checks.flatMap((c) => c.findings).filter((f) => rank[f.severity] <= rank[a.failOn]).length : 0;
    const broken = a.strict ? report.checks.filter((c) => c.error || c.available === false).length : 0;
    return bad || broken ? 1 : 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`${e && e.stack ? e.stack : e}\n`); process.exitCode = 1; });
}

module.exports = { main, parseArgs, USAGE };
