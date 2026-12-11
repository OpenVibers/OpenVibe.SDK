'use strict';
// report.traffic (0.203.0; the owner, 12-11: "a more comprehensive analytics suite across all our websites and services,
// fully sdk and API enabled"): Report's traffic of every site from code.
const assert = require('node:assert/strict');
const { createReportClient, TRAFFIC_DAYS } = require('../src/report');

(async () => {
    const calls = [];
    const report = createReportClient({ json: async (opts) => { calls.push(opts); return {}; } }, { baseUrl: 'https://report.test' });
    await report.traffic.network({ days: 7 });
    await report.traffic.site('OpenVibe.Live', { days: 1 });
    await report.traffic.bot('GPTBot', { days: 30 });
    await report.traffic.now();
    await report.traffic.network();
    assert.deepEqual(calls.map((c) => [c.path, c.query]), [
        ['/api/v1/traffic', { days: 7 }],
        ['/api/v1/traffic/sites/openvibe.live', { days: 1 }],
        ['/api/v1/traffic/bots/GPTBot', { days: 30 }],
        ['/api/v1/traffic/now', null],
        ['/api/v1/traffic', {}],
    ]);
    assert.ok(calls.every((c) => c.service === 'report' && c.baseUrl === 'https://report.test'));
    assert.deepEqual([...TRAFFIC_DAYS], [1, 7, 30, 90]);
    assert.throws(() => report.traffic.network({ days: 14 }), /days is one of 1, 7, 30, 90/);
    assert.throws(() => report.traffic.site('not a host!'), /a host like openvibe\.live/);
    assert.throws(() => report.traffic.bot(' '), /a bot name/);
    console.log('report-traffic: every site\'s traffic from code');
})().catch((e) => { console.error(e); process.exit(1); });
