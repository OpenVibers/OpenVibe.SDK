'use strict';
/**
 * A tie goes to the likelier success (12-06): two free lanes on one device scored alike, and the one listed first won
 * at 80% over the other at 92% (live speech on OpenVibe.Run: 71 of 80 jobs expired unstarted on the losing lane).
 */
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { plan, place } = require('../src/placement');

const T = Date.parse('2026-12-06T07:00:00Z');
const free = (id) => ({
    offer_id: id, kind: 'node', provider: 'self', region: 'us-west', trust: 'first-party',
    capabilities: ['worker:linux'], health: { status: 'up' },
    pricing: { model: 'free-allowance', marginal_usd_per_unit: 0 }, updated_at: '2026-12-06T00:00:00Z',
});
const req = { kind: 'run.linux', mobility: 'job', latency_class: 'background', objective: 'cheapest', capabilities: ['worker:linux'] };

run([
    ['plan: on a cost tie the likelier success wins, whatever the order', async () => {
        const offers = [free('jobs:dev_1'), free('node:dev_1')];
        const success = { 'jobs:dev_1': 0.80, 'node:dev_1': 0.92 };
        assert.equal(plan(req, offers, { now: T, success }).selected, 'node:dev_1');
        assert.equal(plan(req, offers.slice().reverse(), { now: T, success }).selected, 'node:dev_1');
    }],
    ['plan: with no chance given, the order still decides (nothing else changes)', async () => {
        assert.equal(plan(req, [free('a'), free('b')], { now: T }).selected, 'a');
    }],
    ['place: the ranked list puts the likelier of two free lanes first', async () => {
        const r = place(req, [free('jobs:dev_1'), free('node:dev_1')], { now: T, rateCards: [], states: [], floor: 0, step: { kind: 'run.linux' },
            priors: { 'jobs:dev_1': 0.80, 'node:dev_1': 0.92 } });
        assert.equal(r.result.selected, 'node:dev_1', 'the pick');
        assert.equal(r.ranked[0].id, 'node:dev_1', 'the explanation agrees');
    }],
]);
