'use strict';
/**
 * openvibe-sdk/operator: the browser operator's shared rules, against the shapes that cost hours on 2026-12-05 (the
 * agentic automation handbook, 2026-12-06). The code cases are the desk tool's own (~/Claude/bin/tests/pick_code_cases.json).
 */
const assert = require('node:assert/strict');
const { run } = require('./helpers');
const { mask, maskDeep, dialogAnswer, pickCode, verdict, waitResult, createLinkBroker, unwrap, policy } = require('../src/operator');

const T = Date.parse('2026-12-06T08:00:00Z');

run([
    ['mask: setup keys in either case, spaced or not, recovery codes and provider keys never pass', async () => {
        const page = 'Setup key: JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP · lower: jbswy3dpehpk3pxp · spaced: JBSW Y3DP EHPK 3PXP JBSW Y3DP\n'
            + 'Recovery codes: 4f8a2-9b1c3 7d2e9-c4a1b · key sk-ABCDEF1234567890abcdef · token ghp_abcdefghijklmnop1234';
        const r = mask(page);
        for (const s of ['JBSWY3DPEHPK3PXP', 'jbswy3dpehpk3pxp', 'JBSW Y3DP EHPK', '4f8a2-9b1c3', 'sk-ABCDEF', 'ghp_abcdef']) {
            assert.ok(!r.text.includes(s), `${s} was shown: ${r.text}`);
        }
        assert.ok(r.count >= 6, `count ${r.count}`);
        assert.match(r.text, /\[secret: 32 chars\]/, 'a hidden value says its length');
    }],
    ['mask: setup keys set apart by two spaces, no-break spaces, tabs or one line break never pass (12-06 Square)', async () => {
        for (const page of ['Enter this code manually JBSW  Y3DP  EHPK  3PXP Learn more', 'Key: JBSW\u00a0Y3DP\u00a0EHPK\u00a03PXP',
            'Key: JBSW\tY3DP\tEHPK\t3PXP', 'Key:\nJBSW\nY3DP\nEHPK\n3PXP', 'key: jbsw  y3dp  ehpk  3pxp']) {
            const r = mask(page);
            assert.ok(!/JBSW|Y3DP|EHPK|3PXP|jbsw|y3dp/.test(r.text), `shown: ${JSON.stringify(r.text)}`);
            assert.equal(r.count, 1, JSON.stringify(page));
        }
    }],
    ['mask: four-letter words of a sentence stay readable even next to a code', async () => {
        const text = 'Make sure that your code is 482913.';
        assert.equal(mask(text).text, text);
    }],
    ['mask: ordinary words, dates and phone numbers stay readable', async () => {
        const text = 'Sign in at well-known places on 2026-12-06; call +1 360-395-0067. Contact@OpenVibe.Network is verified.';
        assert.equal(mask(text).text, text);
        assert.equal(mask(text).count, 0);
    }],
    ['mask: raw is an explicit opt-in, and maskDeep reaches every string', async () => {
        assert.equal(mask('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', { raw: true }).text, 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP');
        const deep = maskDeep({ page: { lines: ['code list 4f8a2-9b1c3'], url: 'https://x.test/?k=sk-ABCDEF1234567890' }, n: 3 });
        assert.ok(!JSON.stringify(deep).includes('4f8a2-9b1c3') && !JSON.stringify(deep).includes('sk-ABCDEF'));
        assert.equal(deep.n, 3);
    }],
    ['dialogs: alerts are recorded, plain confirms OK, destructive ones Cancel until told, prompts cancelled', async () => {
        assert.equal(dialogAnswer({ kind: 'alert', text: 'Saved!' }).answer, 'ok');
        assert.equal(dialogAnswer({ kind: 'confirm', text: 'Make sure your details are true and correct.' }).answer, 'ok');
        assert.equal(dialogAnswer({ kind: 'confirm', text: 'Delete your account permanently?' }).answer, 'cancel');
        assert.equal(dialogAnswer({ kind: 'confirm', text: 'This cannot be undone.' }).answer, 'cancel');
        assert.equal(dialogAnswer({ kind: 'confirm', text: 'Delete this draft?', forced: 'yes' }).answer, 'ok');
        assert.equal(dialogAnswer({ kind: 'prompt', text: 'Name?' }).answer, 'cancel');
    }],
    ['pickCode: the real mail and text shapes of 12-05', async () => {
        const cases = [
            ['Or enter this code at https://porkbun.com/account/verifyEmail: QWERTYUIOP', 'QWERTYUIOP'],
            ['Your verification code is 482913. It expires in 10 minutes.', '482913'],
            ['Use 731 552 to sign in. This code expires soon.', '731552'],
            ['Your Discord security code: 9182-7364', '91827364'],
            ['G-583920 is your Google verification code.', '583920'],
            ['Here is your login code: 4417', '4417'],
            ['Order total $123456.00 shipped to 11575 SW Pacific', null],
            ['Call 1.888.PORKBUN (1.888.767.5286) about code issues at 11575 SW Pacific Hwy', null],
            ['482913 is your Stripe verification code', '482913'],
            ['Your PIN code is 0042.', '0042'],
            ['(503) 406-9064 QWERTYZZ is your Porkbun p… Now', 'QWERTYZZ'],
        ];
        for (const [text, want] of cases) assert.equal(pickCode(text), want, text);
    }],
    ['verdict: rc 1 on a disabled or covered target, a write that does not read back, an error, or no change', async () => {
        assert.equal(verdict({ target: { disabled: true, waits: 'fill Name' } }).rc, 1);
        assert.match(verdict({ target: { covered: true, by: '<div class="toast">' } }).why, /covers/);
        assert.equal(verdict({ verified: { field_matches: false } }).rc, 1);
        assert.equal(verdict({ page: { toast: 'Invalid code, try again' } }).rc, 1);
        assert.equal(verdict({ page: { text_added: ["You've already used this verification link"] } }).rc, 1);
        assert.equal(verdict({ action: 'click', state_changing: true, page: {} }).rc, 1, 'a Save after which nothing happened');
        assert.equal(verdict({ action: 'click', state_changing: true, page: { toast: 'Settings saved' } }).rc, 0);
        assert.equal(verdict({ action: 'click', state_changing: true, popup: { kind: 'alert', text: 'Saved!' } }).rc, 0);
        assert.equal(verdict({ action: 'read' }).rc, 0);
    }],
    ['waitResult: a miss is rc 1 with what the page showed, never ok', async () => {
        const miss = waitResult({ found: false, waitedMs: 2000, title: 'Porkbun', alerts: ['Session expired'], what: '"Verified"' });
        assert.equal(miss.rc, 1);
        assert.match(miss.why, /waited 2 s for "Verified"/);
        assert.deepEqual(miss.alerts, ['Session expired']);
        assert.equal(waitResult({ found: true, waitedMs: 300 }).rc, 0);
    }],
    ['link broker: the newest unused link from the last 3 minutes, matched by words in any order, handed out once', async () => {
        const b = createLinkBroker({ now: () => T });
        const msgs = [
            { id: 'm1', from: 'Stripe <support@stripe.com>', subject: 'Your Stripe verification link', date: T - 10 * 60_000, links: [{ text: 'Verify identity', href: 'https://dashboard.stripe.com/v/OLD' }] },
            { id: 'm2', from: 'Stripe <support@stripe.com>', subject: 'Your Stripe verification link', date: T - 60_000, links: [{ text: 'Unsubscribe', href: 'https://stripe.com/unsub' }, { text: 'Verify identity', href: 'https://www.google.com/url?q=https://dashboard.stripe.com/v/NEW&sa=D' }] },
        ];
        const first = b.pick(msgs, { sender: 'stripe', words: ['identity', 'verify'] });
        assert.equal(first.link, 'https://dashboard.stripe.com/v/NEW', 'the newest, unwrapped from google.com/url');
        assert.equal(b.pick(msgs, { sender: 'stripe', words: ['identity', 'verify'] }), null, 'never the same link twice, and the 10-minute-old one is outside the window');
        assert.equal(b.consumed('https://dashboard.stripe.com/v/NEW'), true);
        const codes = createLinkBroker({ now: () => T });
        const sms = [{ id: 's1', from: 'Porkbun', subject: '', date: T - 5000, text: 'ZLLGJGCO is your Porkbun phone code' }];
        assert.equal(codes.pick(sms, { kind: 'code' }).code, 'ZLLGJGCO');
        assert.equal(codes.pick(sms, { kind: 'code' }), null, 'a code is handed out once');
        assert.equal(unwrap('https://example.com/a'), 'https://example.com/a');
    }],
    ['policy: the owner\'s rules per action', async () => {
        assert.equal(policy({ verb: 'click', site: 'porkbun.com', text: "I'm not a robot" }).cls, 'owner-only');
        assert.equal(policy({ verb: 'write', site: 'gpu.ai', fields: ['Card number', 'CVC'] }).cls, 'owner-only');
        assert.equal(policy({ verb: 'click', site: 'https://openvibe.network/admin/setup', text: "Confirm it's you to change keys" }).cls, 'owner-only');
        assert.equal(policy({ verb: 'write', site: 'dashboard.stripe.com', fields: ['Business email'] }).allowed, false, 'Stripe: nothing but 2FA');
        assert.equal(policy({ verb: 'write', site: 'dashboard.stripe.com', text: 'Update your authenticator app (two-factor)' }).allowed, true);
        assert.equal(policy({ verb: 'click', site: 'discord.com', text: 'Delete account' }).cls, 'irreversible');
        assert.equal(policy({ verb: 'agree', site: 'dash.cloudflare.com', text: 'I agree to the CSAM Scanning Tool terms' }).allowed, false);
        assert.equal(policy({ verb: 'agree', site: 'dash.cloudflare.com', text: 'I agree to the terms', authorised: ['consent'] }).allowed, true);
        assert.equal(policy({ verb: 'write', site: 'porkbun.com', text: 'Apply to all 31 domains' }).cls, 'fan-out');
        assert.equal(policy({ verb: 'read', site: 'porkbun.com', text: 'Account settings' }).cls, 'read');
        assert.equal(policy({ verb: 'write', site: 'porkbun.com', fields: ['Phone'] }).cls, 'write');
    }],
]);
