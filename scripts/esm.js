#!/usr/bin/env node
'use strict';
/**
 * The ESM entry points (esm/*.mjs) re-export the CommonJS modules with named exports. They are
 * checked in (no build step); this script writes them, and test/esm.test.js fails if they are stale.
 *
 *   node scripts/esm.js           write esm/*.mjs
 *   node scripts/esm.js --check   exit 1 if any file differs
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ENTRIES = {
    'usernames.mjs': '../src/usernames.js',
    'user-card.mjs': '../src/user-card.js',
    'agent-sheet.mjs': '../src/agent-sheet.js',
    'streaming.mjs': '../src/streaming.js',
    'streaming-graph.mjs': '../src/streaming/graph.js',
    'wallet.mjs': '../src/wallet.js',
    'compute.mjs': '../src/compute/index.js',
    'share.mjs': '../src/share.js',
    'locker.mjs': '../src/locker.js',
    'locker-server.mjs': '../src/locker/server.js',
    'locker-vectors.mjs': '../src/locker/vectors.js',
    'index.mjs': '../index.js',
    'speech.mjs': '../src/speech.js',
    'core.mjs': '../src/core/index.js',
    'auth.mjs': '../src/auth/index.js',
    'auth-browser.mjs': '../src/auth/browser.js',
    'auth-delegated.mjs': '../src/auth/delegated.js',
    'assertions.mjs': '../src/assertions.js',
    'registry.mjs': '../src/registry.js',
    'identity.mjs': '../src/identity.js',
    'trust.mjs': '../src/trust.js',
    'levels.mjs': '../src/levels.js',
    'notifications.mjs': '../src/notifications.js',
    'modules.mjs': '../src/modules.js',
    'connections.mjs': '../src/connections.js',
    'friends.mjs': '../src/friends.js',
    'confirmations.mjs': '../src/confirmations.js',
    'events.mjs': '../src/events.js',
    'sso.mjs': '../src/sso/index.js',
    'app-signin.mjs': '../src/app-signin/index.js',
    'cam.mjs': '../src/cam/index.js',
    'realtime.mjs': '../src/realtime.js',
    'media.mjs': '../src/media.js',
    'composer.mjs': '../src/composer.js',
    'media-upload.mjs': '../src/media-upload.js',
    'ui.mjs': '../src/ui.js',
    'ui-layout.mjs': '../src/ui-layout.js',
    'community.mjs': '../src/community.js',
    'bot.mjs': '../src/bot.js',
    'machines.mjs': '../src/machines.js',
    'search.mjs': '../src/search.js',
    'compare.mjs': '../src/compare.js',
    'meme.mjs': '../src/meme.js',
    'themes.mjs': '../src/themes.js',
    'elements.mjs': '../src/elements.js',
    'design.mjs': '../src/design.js',
    'limits.mjs': '../src/limits.js',
    'standing.mjs': '../src/standing.js',
    'account-data.mjs': '../src/account-data.js',
    'govern.mjs': '../src/govern.js',
    'placement.mjs': '../src/placement.js',
    'usage.mjs': '../src/usage.js',
    'resources.mjs': '../src/resources.js',
    'analytics.mjs': '../src/analytics.js',
    'analytics-query.mjs': '../src/analytics-query.js',
    'routes.mjs': '../src/routes.js',
    'telemetry.mjs': '../src/telemetry.js',
    'cost.mjs': '../src/cost.js',
    'runtime.mjs': '../src/runtime.js',
    'storage.mjs': '../src/storage.js',
    'commerce.mjs': '../src/commerce.js',
    'exchange.mjs': '../src/exchange.js',
    'report.mjs': '../src/report.js',
    'views.mjs': '../src/views.js',
    'vibes.mjs': '../src/vibes.js',
    'delivery.mjs': '../src/delivery.js',
    'link.mjs': '../src/link.js',
    'db.mjs': '../src/db/index.js',
    'valkey.mjs': '../src/valkey.js',
    'cache.mjs': '../src/cache.js',
    'job-inputs.mjs': '../src/job-inputs.js',
    'timed-pieces.mjs': '../src/timed-pieces.js',
    'queue.mjs': '../src/queue.js',
    'pubsub.mjs': '../src/pubsub.js',
    'chat.mjs': '../src/chat.js',
    'chat-apps.mjs': '../src/chat-apps.js',
    'ai.mjs': '../src/ai.js',
    'jobs.mjs': '../src/jobs.js',
    'agents.mjs': '../src/agents.js',
    'agents-loop.mjs': '../src/agents/loop.js',
    'agents-local.mjs': '../src/agents/local.js',
    'agents-dispatch.mjs': '../src/agents/dispatch.js',
    'agents-api.mjs': '../src/agents/api.js',
    'ai-meter.mjs': '../src/ai-meter.js',
    'memory.mjs': '../src/memory.js',
    'insights.mjs': '../src/insights.js',
    'checks.mjs': '../src/checks.js',
    'agents-rules.mjs': '../src/agents/rules.js',
    'agents-router.mjs': '../src/agents/router.js',
    'agents-roads.mjs': '../src/agents/roads.js',
    'agents-group.mjs': '../src/agents/group.js',
    'agents-metrics.mjs': '../src/agents/metrics.js',
    'agents-blueprint.mjs': '../src/agents/blueprint.js',
    'agents-soul.mjs': '../src/agents/soul.js',
    'tools.mjs': '../src/tools.js',
    'projects.mjs': '../src/projects.js',
    'geo.mjs': '../src/geo.js',
    'history.mjs': '../src/history.js',
    'openre.mjs': '../src/openre.js',
    'restream.mjs': '../src/restream.js',
    'platforms.mjs': '../src/platforms.js',
    'play.mjs': '../src/play.js',
    'download.mjs': '../src/download.js',
    'quest.mjs': '../src/quest.js',
    'live.mjs': '../src/live.js',
    'player.mjs': '../src/player.js',
    'streams.mjs': '../src/streams.js',
    'reports.mjs': '../src/reports.js',
    'inventory.mjs': '../src/inventory.js',
    'tips.mjs': '../src/tips.js',
    'blog.mjs': '../src/blog.js',
    'reviews.mjs': '../src/reviews.js',
    'wiki.mjs': '../src/wiki.js',
    'coupons.mjs': '../src/coupons.js',
    'deals.mjs': '../src/deals.js',
    'trade.mjs': '../src/trade.js',
    'space.mjs': '../src/space.js',
    'host.mjs': '../src/host.js',
    'news.mjs': '../src/news.js',
    'explicit.mjs': '../src/explicit.js',
    'no-looks.mjs': '../src/no-looks.js',
    'redact.mjs': '../src/redact.js',
    'operator.mjs': '../src/operator.js',
    'data-rights.mjs': '../src/data-rights.js',
    'consent.mjs': '../src/consent.js',
    'ai-training.mjs': '../src/ai-training.js',
    'vision.mjs': '../src/vision.js',
    'front-page.mjs': '../src/front-page.js',
    'food.mjs': '../src/food.js',
    'actor.mjs': '../src/actor.js',
    'codes.mjs': '../src/codes.js',
    'run.mjs': '../src/run.js',
    'video.mjs': '../src/video.js',
    'pics.mjs': '../src/pics.js',
    'work.mjs': '../src/work.js',
    'zone.mjs': '../src/zone.js',
    'git.mjs': '../src/git.js',
    'vip.mjs': '../src/vip.js',
    'frame.mjs': '../src/frame.js',
    'frames.mjs': '../src/frames.js',
    'transcript.mjs': '../src/transcript.js',
    'timeline.mjs': '../src/timeline.js',
    'find.mjs': '../src/find.js',
    'clips.mjs': '../src/clips.js',
    'menu.mjs': '../src/menu/index.js',
    'home-feed.mjs': '../src/home-feed.js',
    'feed.mjs': '../src/feed.js',
    'service.mjs': '../src/service/index.js',
    'site.mjs': '../src/site/index.js',
    'html.mjs': '../src/html/index.js',
    'markdown.mjs': '../src/markdown/index.js',
    'svg.mjs': '../src/svg/index.js',
    'code-mode.mjs': '../src/code-mode/index.js',
    'mcp.mjs': '../src/mcp/index.js',
    'testing.mjs': '../src/testing/index.js',
};

/**
 * A getter on the CommonJS exports is a lazy re-export (openvibe-sdk/service's openvibe-shared and openvibe-contracts
 * functions): destructuring would load its package on import, so the ESM name is a function that reads it on call.
 */
function render(file, target) {
    const mod = require(path.join(ROOT, 'esm', target));
    const all = Object.keys(mod);
    const names = all.filter((n) => !Object.getOwnPropertyDescriptor(mod, n).get);
    const lazy = all.filter((n) => Object.getOwnPropertyDescriptor(mod, n).get);
    const lines = [];
    for (let i = 0; i < names.length; i += 6) lines.push(`    ${names.slice(i, i + 6).join(', ')},`);
    return `// Generated by scripts/esm.js from ${target.slice(3)}. Do not edit.\n`
        + `import cjs from '${target}';\n\n`
        + `export const {\n${lines.join('\n')}\n} = cjs;\n`
        + lazy.map((n) => `export function ${n}(...args) { return cjs.${n}(...args); }\n`).join('')
        + `export default cjs;\n`;
}

function main() {
    const check = process.argv.includes('--check');
    let stale = 0;
    for (const [file, target] of Object.entries(ENTRIES)) {
        const out = render(file, target);
        const p = path.join(ROOT, 'esm', file);
        const have = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
        if (have === out) continue;
        stale++;
        if (check) console.error(`stale: esm/${file}`);
        else fs.writeFileSync(p, out);
    }
    if (check && stale) process.exit(1);
}

if (require.main === module) main();
module.exports = { ENTRIES, render };
