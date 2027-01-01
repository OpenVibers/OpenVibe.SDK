#!/usr/bin/env node
'use strict';
/**
 * Stream to three places at once through OpenRestream, then say how each one is doing.
 *
 *   OPENVIBE_TOKEN=… node examples/restream-three-places.js <stream id> [twitch youtube kick]
 *
 * Go live first (OBS or the studio). The places must be on the stream already, each with its key
 * (restream.destinations.add or openre.stream). A place that is off is turned on; one that fails does not stop the others.
 */
const { createClient } = require('../src/core');
const { createRestreamClient } = require('../src/restream');

async function main() {
    const [streamId, ...named] = process.argv.slice(2);
    if (!streamId || !process.env.OPENVIBE_TOKEN) {
        console.error('usage: OPENVIBE_TOKEN=… node examples/restream-three-places.js <stream id> [twitch youtube kick]');
        process.exit(2);
    }
    const restream = createRestreamClient(createClient({
        token: process.env.OPENVIBE_TOKEN,
        baseUrls: { openre: process.env.OPENRE_URL || 'https://openre.stream' },
    }));
    const { started, failed } = await restream.startTo(streamId, named.length ? named : ['twitch', 'youtube', 'kick']);
    for (const s of started) console.log(`sending to ${s.destination.name || s.destination.platform}`);
    for (const f of failed) console.log(`not sending to ${f.destination.name || f.destination.platform}: ${f.error.message}`);
    const { places } = await restream.health(streamId);
    for (const p of places) console.log(`${(p.name || p.platform).padEnd(20)} ${p.words}`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
