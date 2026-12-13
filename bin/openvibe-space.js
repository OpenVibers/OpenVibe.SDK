#!/usr/bin/env node
'use strict';
/**
 * openvibe-space — deploy a static site to OpenVibe.Space, any size (openvibe-sdk/space).
 *
 *   openvibe-space deploy <folder | site.tar.gz> --site sit_… [--activate | --preview] [--concurrency 4] [--resume upl_…]
 *   openvibe-space status upl_…
 *
 * It sends the file list first and then only the files Space does not have yet: small ones together, large ones in
 * parts, several at once, each request at most 64 MiB (Cloudflare refuses one over 100 MB), with retries; then Space
 * publishes the deploy. A stopped deploy prints its upload id: run the same command with --resume <id> to continue.
 *
 * Sign-in, one of:
 *   OPENVIBE_TOKEN                          a Network access token for audience openvibe.space
 *   OV_CLIENT_ID + OV_CLIENT_SECRET         a client-credentials app (tokens are minted and refreshed as needed;
 *     [OV_SCOPE or OV_SCOPES, OV_NETWORK_URL]  the scope defaults to space.deploy.create)
 *   --env-file <file>                       reads those variables from a KEY=value file (mode 600)
 * OPENVIBE_SPACE_URL points elsewhere (tests). Exit status: 0 deployed, 1 failed (the upload id is printed), 2 bad usage.
 */
const fs = require('fs');
const { createClient } = require('../src/core');
const { createSpaceClient } = require('../src/space');
const { createServiceTokenClient } = require('../src/auth/tokens');
const { filesFromDirectory, filesFromArchive } = require('../src/space-files');

const USAGE = `Usage:
  openvibe-space deploy <folder | archive.tar.gz> --site <sit_…> [--activate | --preview]
                 [--concurrency N] [--part-mib N] [--resume upl_…] [--include-hidden] [--env-file FILE] [--json] [--quiet]
  openvibe-space status <upl_…> [--env-file FILE]

Sign in with OPENVIBE_TOKEN, or OV_CLIENT_ID and OV_CLIENT_SECRET (an app with space.deploy.create).`;

function parse(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const val = () => { const v = argv[++i]; if (v == null || v.startsWith('--')) throw new Error(`${a} needs a value`); return v; };
        if (a === '--site') out.site = val();
        else if (a === '--activate') out.activate = true;
        else if (a === '--preview') out.preview = true;
        else if (a === '--concurrency') out.concurrency = Number(val());
        else if (a === '--part-mib') out.partMib = Number(val());
        else if (a === '--resume') out.resume = val();
        else if (a === '--include-hidden') out.includeHidden = true;
        else if (a === '--env-file') out.envFile = val();
        else if (a === '--json') out.json = true;
        else if (a === '--quiet' || a === '-q') out.quiet = true;
        else if (a === '--help' || a === '-h') out.help = true;
        else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
        else out._.push(a);
    }
    return out;
}

/** KEY=value lines (quotes and `export ` allowed); never printed. */
/**
 * Where this deploy can be seen. Space's `url` is the site's address, which serves the active deploy; a preview is served
 * only at /preview/<deploy id>/ on that host, to the project's members (12-13, PowerChat: --preview printed the live address).
 */
function whereServed(r) {
    if (!r || !r.url) return '';
    if (r.activated || !r.preview) return r.url;
    if (r.preview.url) return r.preview.url;
    const id = r.preview.deploy_id || (r.deploy && r.deploy.id);
    return id ? `${String(r.url).replace(/\/?$/, '/')}preview/${id}/` : r.url;
}

function readEnvFile(file) {
    const vars = {};
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
        if (!m) continue;
        vars[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
    return vars;
}

const size = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(0)} KB` : `${n} B`);
const clock = (s) => (s == null ? '…' : s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`);

function client(env) {
    const base = env.OPENVIBE_SPACE_URL || 'https://openvibe.space';
    const opts = { baseUrls: { space: base }, timeoutMs: 120000 };
    if (env.OPENVIBE_TOKEN) opts.token = env.OPENVIBE_TOKEN;
    else if (env.OV_CLIENT_ID && env.OV_CLIENT_SECRET) {
        opts.tokenProvider = createServiceTokenClient({
            network: env.OV_NETWORK_URL || undefined, clientId: env.OV_CLIENT_ID, clientSecret: env.OV_CLIENT_SECRET,
            audience: env.OV_AUDIENCE || 'openvibe.space', scope: env.OV_SCOPE || env.OV_SCOPES || 'space.deploy.create',
        });
    } else return null;
    return createSpaceClient(createClient(opts), { baseUrl: base });
}

async function main(argv, env = process.env, out = process.stdout, err = process.stderr) {
    let args;
    try { args = parse(argv); } catch (e) { err.write(`${e.message}\n\n${USAGE}\n`); return 2; }
    const [command, target] = args._;
    if (args.help || !command) { out.write(`${USAGE}\n`); return command || args.help ? 0 : 2; }
    if (args.envFile) {
        try { env = { ...env, ...readEnvFile(args.envFile) }; } catch (e) { err.write(`could not read ${args.envFile}: ${e.message}\n`); return 2; }
    }
    const space = client(env);
    if (!space) { err.write(`Sign in first: set OPENVIBE_TOKEN, or OV_CLIENT_ID and OV_CLIENT_SECRET.\n\n${USAGE}\n`); return 2; }

    if (command === 'status') {
        if (!target) { err.write(`${USAGE}\n`); return 2; }
        const { upload } = await space.uploads.get(target);
        out.write(args.json ? `${JSON.stringify(upload)}\n` : `${upload.id}: ${upload.state}, ${upload.missing} of ${upload.required.length} files still to send (${size(upload.missing_bytes)})${upload.deploy_id ? `; deploy ${upload.deploy_id}` : ''}\n`);
        return 0;
    }
    if (command !== 'deploy' || !target || !args.site) { err.write(`${USAGE}\n`); return 2; }
    if (args.activate && args.preview) { err.write('choose --activate or --preview, not both\n'); return 2; }

    const say = (s) => { if (!args.quiet && !args.json) err.write(s); };
    const skipped = [];
    const onSkip = (p, why) => skipped.push(`${p} (${why})`);
    let list;
    try {
        const st = fs.statSync(target);
        if (st.isDirectory()) list = await filesFromDirectory(target, { includeHidden: args.includeHidden, onSkip });
        else list = filesFromArchive(fs.readFileSync(target), { includeHidden: args.includeHidden, onSkip });
    } catch (e) { err.write(`could not read ${target}: ${e.message}\n`); return 2; }
    if (skipped.length) say(`left out ${skipped.length} hidden or special file(s) Space would refuse: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', …' : ''}\n`);
    if (!list.length) { err.write(`${target} has no files to deploy\n`); return 2; }
    const total = list.reduce((n, f) => n + (f.size != null ? f.size : f.data.length), 0);
    say(`${list.length} files, ${size(total)}\n`);

    let last = 0;
    const tty = Boolean(err.isTTY);
    const onProgress = (p) => {
        if (args.quiet || args.json) return;
        const t = Date.now();
        if (p.phase === 'sending' && p.done < p.total && t - last < (tty ? 250 : 5000)) return;
        last = t;
        let line;
        if (p.phase === 'hashing') line = `checking files ${p.done || 0}/${p.total}`;
        else if (p.phase === 'checking') line = 'asking Space what it already has';
        else if (p.phase === 'sending') line = p.total ? `sending ${size(p.done)} of ${size(p.total)} (${Math.floor((p.done / p.total) * 100)}%) · ${size(p.speed)}/s · ${clock(p.eta)} left` : 'sending';
        else if (p.phase === 'publishing') line = 'publishing';
        else return;
        err.write(tty ? `\r\x1b[2K${line}` : `${line}\n`);
    };
    try {
        const r = await space.deploys.deployFiles(args.site, list, {
            activate: args.activate, preview: args.preview, resume: args.resume || null, onProgress,
            concurrency: Number.isInteger(args.concurrency) && args.concurrency > 0 ? Math.min(args.concurrency, 16) : 4,
            partBytes: args.partMib > 0 ? Math.round(args.partMib * 1048576) : undefined,
        });
        if (tty && !args.quiet && !args.json) err.write('\r\x1b[2K');
        if (args.json) { out.write(`${JSON.stringify(r)}\n`); return 0; }
        const d = r.deploy || {};
        out.write(`${d.id || 'deployed'}: ${r.sent_files || 0} new file(s) sent (${size(r.sent_bytes || 0)}), ${list.length - (r.sent_files || 0)} already on Space`
            + `${r.activated ? '; live' : r.preview ? '; preview' : '; ready (not active)'}${whereServed(r) ? ` at ${whereServed(r)}` : ''}\n`);
        return 0;
    } catch (e) {
        if (tty) err.write('\r\x1b[2K');
        err.write(`deploy failed: ${e.code ? `${e.code}: ` : ''}${e.detail || e.message}\n`);
        if (e.problem && Array.isArray(e.problem.log)) for (const l of e.problem.log.slice(0, 10)) err.write(`  ${l}\n`);
        if (e.upload_id) err.write(`resume with: openvibe-space deploy ${target} --site ${args.site} --resume ${e.upload_id}\n`);
        return 1;
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`${e.stack || e}\n`); process.exitCode = 1; });
}

module.exports = { main, parse, readEnvFile };
