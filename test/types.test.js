'use strict';
/**
 * Type declarations stay honest: every runtime export of a subpath is declared in its .d.ts, and
 * the contract types copied from openvibe-contracts match a Contracts checkout when one is next
 * to this repository (skipped otherwise).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { run } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const pkg = require('../package.json');

function declared(dtsFile, seen = new Set()) {
    if (seen.has(dtsFile)) return new Set();
    seen.add(dtsFile);
    const src = fs.readFileSync(dtsFile, 'utf8');
    const names = new Set();
    const re = /export\s+(?:declare\s+)?(?:function|const|class|interface|type|let)\s+([A-Za-z_$][\w$]*)/g;
    let m;
    while ((m = re.exec(src))) names.add(m[1]);
    const ns = /export\s+\*\s+as\s+(\w+)\s+from/g;
    while ((m = ns.exec(src))) names.add(m[1]);
    const star = /export\s+\*\s+from\s+'(\.\/[^']+)'/g;
    while ((m = star.exec(src))) for (const n of declared(path.join(path.dirname(dtsFile), `${m[1]}.d.ts`), seen)) names.add(n);
    return names;
}

run([
    ['every runtime export has a declaration', async () => {
        const missing = [];
        for (const [sub, entry] of Object.entries(pkg.exports)) {
            if (sub === './package.json') continue;
            const names = declared(path.join(ROOT, entry.types));
            const runtime = entry.default.endsWith('.mjs')
                ? Object.keys(await import(pathToFileURL(path.join(ROOT, entry.default)).href)).filter((k) => k !== 'default')
                : Object.keys(require(path.join(ROOT, entry.default)));
            for (const n of runtime) if (!names.has(n)) missing.push(`${sub}: ${n}`);
            const browser = entry.browser ? Object.keys(require(path.join(ROOT, entry.browser))) : [];
            for (const n of browser) if (!names.has(n)) missing.push(`${sub} (browser): ${n}`);
        }
        assert.deepEqual(missing, []);
    }],

    ['connections types cover Network account IDs, nullable state and credential state', async () => {
        const ts = require('typescript');
        const os = require('node:os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-types-'));
        try {
            const fixture = path.join(dir, 'connections.ts');
            const imp = path.join(ROOT, 'types', 'connections').split(path.sep).join('/');
            fs.writeFileSync(fixture, [
                `import { ConnectionsClient } from '${imp}';`,
                `declare const connections: ConnectionsClient;`,
                `async function credentialState() {`,
                `  const { connections: [view] } = await connections.list();`,
                `  const state: 'present' | 'cleared' | 'unreadable' | undefined = view.secret_state;`,
                `  const unreadable: boolean | undefined = view.secret_unreadable;`,
                `  return { state, unreadable };`,
                `}`,
                `connections.create({ platform: 'robotstreamer', account_id: 123, secret: 'fixture', state: null });`,
                `connections.update(7, { state: null });`,
                `const site = connections.forPerson('usr_01JAB2C3D4E5F6G7H8J9K0MNPQ');`,
                `site.list();`,
                `// @ts-expect-error delegated connections cannot manage grants`,
                `site.grants.list();`,
                `// @ts-expect-error delegation always requires a subject`,
                `connections.forPerson();`,
            ].join('\n'));
            const program = ts.createProgram([fixture], {
                strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs,
            });
            const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
            assert.deepEqual(diagnostics, []);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }],

    ['notifications declarations match the runtime (keyed mute service, MCP context)', async () => {
        const ts = require('typescript');
        const os = require('node:os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-types-'));
        try {
            const fixture = path.join(dir, 'fixture.ts');
            const imp = path.join(ROOT, 'types', 'notifications').split(path.sep).join('/');
            fs.writeFileSync(fixture, [
                `import { MuteInput, MuteToolArgs, McpContext, NotificationsClient } from '${imp}';`,
                `declare const c: NotificationsClient;`,
                `const a: MuteInput = { key: 'k', service: 'live' };`,
                `const b: MuteInput = { type: 'T' };`,
                `const args: MuteToolArgs = { operation: 'mute', key: 'k', service: 'live' };`,
                `const ctx: McpContext = { userToken: 'tok' };`,
                `c.mcpCall('notifications_mute', { operation: 'mute', key: 'k', service: 'live' }, ctx);`,
                `c.mcpCall('notifications_mute', { operation: 'mute', type: 'T' }, ctx);`,
                `// @ts-expect-error the mute overload requires the context argument`,
                `c.mcpCall('notifications_mute', { operation: 'mute', key: 'k', service: 'live' });`,
                `// @ts-expect-error a keyed mute through mcpCall requires its service`,
                `c.mcpCall('notifications_mute', { operation: 'mute', key: 'k' }, ctx);`,
                `// @ts-expect-error a bearer is never a tool argument`,
                `c.mcpCall('notifications_mute', { operation: 'mute', type: 'T', user_token: 'tok' }, ctx);`,
                `// @ts-expect-error a keyed mute requires its service`,
                `const bad1: MuteInput = { key: 'k' };`,
                `// @ts-expect-error keyed tool args require their service`,
                `const bad2: MuteToolArgs = { operation: 'mute', key: 'k' };`,
                `c.mcpCall('notifications_upsert', { key: 'k', subject_id: 'usr_x' });`,
                `c.mcpCall('notifications_resolve', { key: 'k', user_id: 5 });`,
                `// @ts-expect-error an empty context carries no person: the mute cannot compile`,
                `c.mcpCall('notifications_mute', { operation: 'mute', key: 'k', service: 'live' }, {});`,
                `// @ts-expect-error an upsert with no recipient selector cannot compile`,
                `c.mcpCall('notifications_upsert', { key: 'k' });`,
                `// @ts-expect-error a resolve with no recipient selector cannot compile`,
                `c.mcpCall('notifications_resolve', { key: 'k' });`,
                `// @ts-expect-error no bearer is ever a tool argument`,
                `const bad3: MuteToolArgs = { operation: 'mute', type: 'T', user_token: 'tok' };`,
                `// @ts-expect-error identity arrives as the typed context argument, not a string`,
                `c.mcpCall('notifications_mute', {}, 'tok');`,
                `void [a, b, args];`,
            ].join('\n'));
            const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
            const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
            assert.deepEqual(diags, [], 'the notifications declarations compile as the runtime behaves');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }],

    ['chat archive declarations compile: methods, MCP search tool and required q', async () => {
        const ts = require('typescript');
        const os = require('node:os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-types-'));
        try {
            const fixture = path.join(dir, 'fixture.ts');
            const imp = path.join(ROOT, 'types', 'chat').split(path.sep).join('/');
            fs.writeFileSync(fixture, [
                `import { ChatClient, ChatArchiveSearchRequest, MCP_TOOLS } from '${imp}';`,
                `declare const c: ChatClient;`,
                `const req: ChatArchiveSearchRequest = { q: 'hello', scope: 'global' };`,
                `const page = c.archive.messages({ scope: 'room', roomSlug: 'builders', limit: 5 });`,
                `const hits = c.archive.search(req);`,
                `const one = c.archive.message('c12', { context: 5 });`,
                `const person = c.archive.person('alice', { platform: 'twitch' });`,
                `const viaMcp = c.mcpCall('chat_archive_search', { q: 'hello' });`,
                `const delegated = c.archive.messages({ scope: 'global' }, { token: 'chat-token', chatToken: 'chat-token-2' });`,
                `// @ts-expect-error search needs q`,
                `c.archive.search({});`,
                `// @ts-expect-error the MCP search tool needs q`,
                `c.mcpCall('chat_archive_search', {});`,
                `void [page, hits, one, person, viaMcp, delegated, MCP_TOOLS];`,
            ].join('\n'));
            const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
            const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
            assert.deepEqual(diags, [], 'the chat archive declarations compile as the runtime behaves');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }],

    ['frames declarations compile: image accepts the documented jpg input and returns the canonical format', async () => {
        const ts = require('typescript');
        const os = require('node:os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-types-'));
        try {
            const fixture = path.join(dir, 'fixture.ts');
            const imp = path.join(ROOT, 'types', 'frames').split(path.sep).join('/');
            fs.writeFileSync(fixture, [
                `import { FrameImage, FramesClient } from '${imp}';`,
                `declare const c: FramesClient;`,
                `const webp = c.image(0);`,
                `const jpg = c.image(1000, { format: 'jpg' });`,
                `const jpeg = c.image(1000, { format: 'jpeg' });`,
                `const out: Promise<FrameImage> = jpg;`,
                `const canonical: FrameImage['format'] = 'jpeg';`,
                `// @ts-expect-error gif is not a frame image format`,
                `c.image(0, { format: 'gif' });`,
                `// @ts-expect-error jpg is normalized to jpeg in the result`,
                `const bad: FrameImage['format'] = 'jpg';`,
                `void [webp, jpg, jpeg, out, canonical, bad];`,
            ].join('\n'));
            const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
            const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
            assert.deepEqual(diags, [], 'the frames declarations compile as the runtime behaves');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }],

    ['broadcast declarations match the browser exports and both Media list versions', async () => {
        const ts = require('typescript');
        const os = require('node:os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-types-'));
        try {
            const fixture = path.join(dir, 'fixture.ts');
            const bundle = path.join(ROOT, 'types', 'bundle').split(path.sep).join('/');
            const types = path.join(ROOT, 'types', 'broadcast').split(path.sep).join('/');
            fs.writeFileSync(fixture, [
                `import sdk, { broadcast, createClient } from '${bundle}';`,
                `import { BroadcastListItem, BroadcastPart, BroadcastTimelineEvent } from '${types}';`,
                `const c = createClient();`,
                `const list = broadcast.createBroadcastClient(c).list();`,
                `const same: typeof list = sdk.broadcast.createBroadcastClient(c).list();`,
                `const bound: typeof list = c.broadcast().list();`,
                `const old: BroadcastListItem = { object_id: 'med_example', revision: 1, state: 'live' };`,
                `const current: BroadcastListItem = { ...old, state: 'ended', lifecycle: { state: 'ended', ended_at: '2026-12-20T00:00:00Z', reason: 'creator_end' } };`,
                `declare const row: BroadcastListItem;`,
                `if (row.lifecycle?.state === 'ended') { const reason: 'creator_end' | 'grace_expired' | 'split' = row.lifecycle.reason; void reason; }`,
                `// @ts-expect-error the pre-lifecycle server is still supported, so lifecycle must be checked`,
                `row.lifecycle.state;`,
                `// @ts-expect-error an ended lifecycle must have a valid end reason`,
                `const bad: BroadcastListItem = { ...current, lifecycle: { state: 'ended', ended_at: '2026-12-20T00:00:00Z', reason: 'network' } };`,
                `const part: BroadcastPart = { part_id: 'p', from_ms: 0, to_ms: 1500, playback: { from_ms: 0, to_ms: 1500 } };`,
                `const timed: BroadcastPart = { ...part, from_at: '2026-12-20T00:00:00Z', to_at: '2026-12-20T00:00:01.5Z' };`,
                `// @ts-expect-error part UTC bounds are paired`,
                `const half: BroadcastPart = { ...part, from_at: '2026-12-20T00:00:00Z' };`,
                `declare const event: BroadcastTimelineEvent;`,
                `const base = { event_id: 'evt_example', object_id: 'med_example', part_id: 'p', revision: 2, source: { kind: 'media', event_id: 'evt_example' }, at_ms: 1500, provenance: 'confirmed' as const };`,
                `// Media's verified-events reader emits exactly this part boundary: playback unavailable, no offset.`,
                `const emitted: BroadcastTimelineEvent = { ...base, kind: 'part_boundary', playback: { state: 'unavailable' }, payload: {} };`,
                `const seekable: BroadcastTimelineEvent = { ...base, kind: 'part_boundary', playback: { state: 'playable', at_ms: 1500 }, payload: {} };`,
                `// @ts-expect-error an unavailable playback has no offset`,
                `const forged: BroadcastTimelineEvent = { ...base, kind: 'part_boundary', playback: { state: 'unavailable', at_ms: 1500 }, payload: {} };`,
                `// @ts-expect-error a gap event's playback is always gap`,
                `const wrongGap: BroadcastTimelineEvent = { ...base, kind: 'gap', playback: { state: 'unavailable' }, payload: { to_ms: 3000, reason: 'network' } };`,
                `if (event.kind === 'part_boundary') {`,
                `  // @ts-expect-error a part boundary's offset may be unavailable, so state must be checked first`,
                `  event.playback.at_ms;`,
                `  if (event.playback.state === 'playable') { const offset: number = event.playback.at_ms; void offset; }`,
                `}`,
                `if (event.kind === 'gap') { const finish: number = event.payload.to_ms; void finish;`,
                `  // @ts-expect-error gaps cannot have playable offsets`,
                `  event.playback.at_ms;`,
                `}`,
                `void [same, bound, current, timed, emitted, seekable, forged, wrongGap];`,
            ].join('\n'));
            const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
            const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
            assert.deepEqual(diags, []);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }],

    ['data-rights declarations compile: a public group may be a numeric bucket, never forced to string', async () => {
        const ts = require('typescript');
        const os = require('node:os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-types-'));
        try {
            const fixture = path.join(dir, 'fixture.ts');
            const imp = path.join(ROOT, 'types', 'data-rights').split(path.sep).join('/');
            fs.writeFileSync(fixture, [
                `import { publicAggregate, hideSmallCounts, PublicAggregateRow } from '${imp}';`,
                `declare const rows: { hour: number; site: string; who: string }[];`,
                `const hourly: PublicAggregateRow[] = publicAggregate(rows, { groupOf: (r) => r.hour, subjectOf: (r) => r.who });`,
                `const gs: (string | number | boolean)[] = hourly.map((g) => g.group);`,
                `// @ts-expect-error a bucket may be a number: assigning the group to a string must not compile`,
                `const forced: string = hourly[0].group;`,
                `const bySite = publicAggregate(rows, { groupOf: (r) => r.site, subjectOf: (r) => r.who });`,
                `const kept = hideSmallCounts(bySite);`,
                `declare const flags: { bot: boolean; who: string }[];`,
                `const byKind = publicAggregate(flags, { groupOf: (r) => r.bot, subjectOf: (r) => r.who });`,
                `const all: (string | number | boolean)[] = byKind.map((g) => g.group);`,
                `// @ts-expect-error an object is not a bucket a public number may be grouped by`,
                `publicAggregate(rows, { groupOf: (r) => ({ hour: r.hour }), subjectOf: (r) => r.who });`,
                `// @ts-expect-error a person is a stable ID string, not an object: one person as two objects would count twice`,
                `publicAggregate(rows, { groupOf: (r) => r.site, subjectOf: (r) => ({ id: r.who }) });`,
                `// @ts-expect-error a numeric opt-out never matches a person ID string`,
                `publicAggregate(rows, { groupOf: (r) => r.site, subjectOf: (r) => r.who, optedOut: new Set([5]) });`,
                `const anon = publicAggregate(rows, { groupOf: (r) => r.site, subjectOf: () => null, optedOut: new Set(['usr_x']) });`,
                `declare const counts: { site: string; people: string }[];`,
                `const fromPg = hideSmallCounts(counts, { peopleOf: (g) => g.people });`,
                `void [gs, forced, kept, all, anon, fromPg];`,
            ].join('\n'));
            const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
            const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
            assert.deepEqual(diags, [], 'the data-rights declarations match the runtime group types');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }],

    ['timeline ranges declarations compile: ranges() projects the snapshot and hands back nothing else', async () => {
        const ts = require('typescript');
        const os = require('node:os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-types-'));
        try {
            const fixture = path.join(dir, 'fixture.ts');
            const imp = path.join(ROOT, 'types', 'timeline').split(path.sep).join('/');
            fs.writeFileSync(fixture, [
                `import { TimelineClient, TimelineGap, TimelineRange, TimelineRangesResult, TimelineSnapshot } from '${imp}';`,
                `declare const c: TimelineClient;`,
                `const p = c.ranges();`,
                `const out: Promise<TimelineRangesResult> = p;`,
                `const withOpts = c.ranges({ signal: new AbortController().signal });`,
                `async () => {`,
                `  const r = await c.ranges();`,
                `  const ranges: TimelineRange[] = r.ranges;`,
                `  const gaps: TimelineGap[] = r.gaps;`,
                `  const edgeMs: number | null = r.live_edge_ms;`,
                `  const edgeAt: string | null = r.live_edge_at;`,
                `  const started: string | null = r.started_at;`,
                `  // @ts-expect-error the ranges projection does not hand back markers`,
                `  const markers = r.markers;`,
                `  // @ts-expect-error the ranges projection does not hand back chapters`,
                `  const chapters = r.chapters;`,
                `  // @ts-expect-error the ranges projection does not hand back the hls playlist`,
                `  const hls = r.hls;`,
                `  // @ts-expect-error a ranges projection is not a full snapshot`,
                `  const snap: TimelineSnapshot = r;`,
                `  // @ts-expect-error live_edge_ms is a number or null, never a string`,
                `  const badEdge: string = r.live_edge_ms;`,
                `  void [ranges, gaps, edgeMs, edgeAt, started, markers, chapters, hls, snap, badEdge];`,
                `};`,
                `// @ts-expect-error ranges takes opts, not a bare string`,
                `c.ranges('soon');`,
                `void [p, out, withOpts];`,
            ].join('\n'));
            const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs });
            const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
            assert.deepEqual(diags, [], 'the timeline ranges declarations compile as the runtime behaves');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }],

    ['find declarations compile: a photo nothing could be named in has null fields, exchange.find takes findUrl, and a request takes a schema', async () => {
        const ts = require('typescript');
        const os = require('node:os');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-types-'));
        try {
            const fixture = path.join(dir, 'fixture.ts');
            const imp = (name) => path.join(ROOT, 'types', name).split(path.sep).join('/');
            fs.writeFileSync(fixture, [
                `import { FindAnswer, FindSeen, FindRequest, checkFindInput, createFindFake } from '${imp('find')}';`,
                `import { createExchangeClient } from '${imp('exchange')}';`,
                `import bundle, * as bundled from '${imp('bundle')}';`,
                // What OpenVibe.AI's /v1/find sends for a photo of a plain wall (server/search/find.js, AI #989).
                `const wall: FindAnswer = {`,
                `  things: [],`,
                `  seen: { recognised: false, name: null, kind: null, maker: null, words: [], confidence: 'low', why: 'a plain wall' },`,
                `  sources: [], gaps: ['Nothing in the photo could be named: a plain wall'],`,
                `  receipt: { engine: 'find', profile: 'shoe_release', cost_usd: 0.004 },`,
                `};`,
                `const unreadable: FindSeen = { recognised: false, name: null, kind: null, maker: null, why: null };`,
                `const name: string | null | undefined = wall.seen && wall.seen.name;`,
                `// @ts-expect-error recognised is always a boolean`,
                `const noFlag: FindSeen = { name: null };`,
                `const exchange = createExchangeClient({ developerKey: 'k', findUrl: 'https://find.example.test' });`,
                `const asked: Promise<FindAnswer> = exchange.find({ q: 'sonic timberland' });`,
                `const fromBundle: string = bundle.find.factText({ amount: 0.125, currency: 'USD' });`,
                `const named: typeof bundle.find = bundled.find;`,
                // checkFindInput returns a plain copy (src/find.js snapshotOf): a class instance's methods are not on it.
                `class Ask { q = 'boot'; get max_cost_usd() { return 0.05; } label() { return this.q; } }`,
                `const sent: FindRequest = checkFindInput(new Ask());`,
                `const cap: number | undefined = checkFindInput(new Ask()).max_cost_usd;`,
                `// @ts-expect-error the copy is plain: a method of the class passed in is not on it`,
                `checkFindInput(new Ask()).label();`,
                `// @ts-expect-error the bundle's copy is plain too`,
                `bundle.find.checkFindInput(new Ask()).label();`,
                // A caller's own JSON schema instead of fields (AI server/search/find.js reads b.schema; src/find.js keeps it).
                `const withSchema: FindRequest = checkFindInput({ q: 'boot', schema: { properties: { brand: { type: 'string' } } } });`,
                `const schemaAsked: Promise<FindAnswer> = exchange.find({ q: 'boot', schema: { type: 'object', properties: { brand: { type: 'string', description: 'the maker', 'x-owner': true }, sizes: { type: 'array', items: { type: 'number' } }, out: { type: 'string', format: 'date' } } } });`,
                `const fakeSchema: Promise<FindAnswer> = createFindFake().find({ q: 'boot', schema: { properties: { pairs: { type: 'integer' } } } });`,
                `// @ts-expect-error a schema property is a string, number, integer or boolean, or an array of one`,
                `checkFindInput({ q: 'boot', schema: { properties: { brand: { type: 'object' } } } });`,
                `// @ts-expect-error a schema has properties`,
                `checkFindInput({ q: 'boot', schema: { type: 'object' } });`,
                `void [wall, unreadable, name, noFlag, asked, fromBundle, named, sent, cap, withSchema, schemaAsked, fakeSchema];`,
            ].join('\n'));
            const program = ts.createProgram([fixture], { strict: true, noEmit: true, skipLibCheck: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, moduleResolution: ts.ModuleResolutionKind.NodeJs, esModuleInterop: true });
            const diags = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
            assert.deepEqual(diags, [], 'the find declarations take what /v1/find sends');
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }],

    ['copied contract types match openvibe-contracts', async () => {
        const candidates = [
            path.join(ROOT, 'node_modules/openvibe-contracts/generated/typescript/index.d.ts'),
            path.join(ROOT, '../OpenVibe.Contracts/generated/typescript/index.d.ts'),
        ];
        const source = candidates.find((p) => fs.existsSync(p));
        if (!source) { console.log('copied contract types: skipped (no openvibe-contracts checkout next to this repository)'); return; }
        const theirs = fs.readFileSync(source, 'utf8');
        const ours = fs.readFileSync(path.join(ROOT, 'types/contracts.d.ts'), 'utf8');
        const blocks = ours.split(/\n(?=\/\*\* [a-z]+\.[a-z-]+@)/).slice(1).map((b) => b.trim());
        assert.ok(blocks.length >= 9);
        for (const b of blocks) {
            const id = b.match(/^\/\*\* ([a-z]+\.[a-z-]+)@/)[1];
            const at = theirs.indexOf(`/** ${id}@`);
            assert.ok(at >= 0, `${id} exists in Contracts`);
            assert.ok(theirs.includes(b), `${id} is identical to Contracts (run node scripts/copy-contract-types.js after a Contracts release)`);
        }
    }],

    ['a Contracts pin re-copies the types it changed and leaves the rest', async () => {
        const { recopy } = require('../scripts/copy-contract-types');
        const a1 = '/** a.one@1 */\nexport interface AOne {\n  x: string;\n}';
        const a2 = a1.replace('x: string;', 'x: string;\n  /** costs $1 & more */\n  y?: number;');
        const b = '/** b.two@1 */\nexport interface BTwo {\n  z: boolean;\n}';
        const c = '/** c.new@1 */\nexport interface CNew {}';
        const r = recopy(['// head', a1, b].join('\n\n') + '\n', ['// theirs', b, a2, c].join('\n\n') + '\n');
        assert.deepEqual(r.changed, ['a.one']);
        assert.equal(r.text, ['// head', a2, b].join('\n\n') + '\n', 'the changed block is replaced in place, a contract we do not copy is not added');
        assert.deepEqual(recopy(r.text, ['// theirs', b, a2, c].join('\n\n') + '\n').changed, [], 'a second run changes nothing');
        assert.throws(() => recopy(r.text, b), /a\.one is not in openvibe-contracts/);
        const declared = require('../package.json').pinBump['openvibe-contracts'];
        assert.ok(declared.every((f) => fs.existsSync(path.join(ROOT, f))), 'the pin bot finds the script');
    }],
]);
