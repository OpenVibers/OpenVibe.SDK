# openvibe-sdk/operator

The shared rules of an agent that operates a browser for a person: what it may show, how it answers native dialogs,
how it reads a one-time code, when an action counts as failed, how a single-use link is handed out, and which steps are
the owner's. They come from one night of configuring about forty outside accounts on a private desk (2026-12-05, the
agentic automation handbook of 2026-12-06), and every harness uses them so none drifts: OpenVibe.Actor's computer tools,
OpenVibe Link's desk, OpenVibe.Codes runners and the desk tools.

```js
const { mask, dialogAnswer, pickCode, verdict, waitResult, createLinkBroker, policy } = require('openvibe-sdk/operator');

mask('Setup key: JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP').text;   // 'Setup key: [secret: 32 chars]'
dialogAnswer({ kind: 'confirm', text: 'Delete your account permanently?' }); // { answer: 'cancel', … }
pickCode('Or enter this code at https://porkbun.com/verify: QWERTYUIOP'); // 'QWERTYUIOP'
verdict({ action: 'click', state_changing: true, page: {} });      // { rc: 1, why: 'nothing on the page changed after it' }
policy({ verb: 'write', site: 'dashboard.stripe.com', fields: ['Business email'] }); // not allowed: Stripe changes nothing but 2FA
```

## Secrets: `mask(text, { raw })`, `maskDeep(value)`

A page can show what must never reach a model, a log or a screenshot. `mask` hides, in this order:

- setup keys in groups of four set apart by one to three spaces, tabs or no-break spaces, or a line break (`JBSW Y3DP
  EHPK …`; Square printed two spaces), either case; a run in mixed case is a sentence, not a key;
- known provider key shapes (`sk-`, `ghp_`, `github_pat_`, `AKIA`, `AIza`, `re_`, `hbt_`, `ovbk_`, `ags_`, `gpuai_live_`, `xox?-`);
- a setup key in one run: 16 or more base32 characters, either case, with a digit 2-7 (one was printed in lower case);
- any long token (32+ word characters with a letter and a digit);
- recovery codes (`4f8a2-9b1c3`), which need a digit, so `well-known` stays a word;
- then everything `openvibe-sdk/redact` knows (environment assignments, PEM blocks, cards).

A hidden value says only its length: `[secret: 32 chars]`. `raw: true` is the explicit opt-in for a tool that must read
one (it never prints it). `maskDeep` hides every string of an object (an element's line, a receipt's added text, a URL).

## Native dialogs: `dialogAnswer({ kind, text, forced })`

A native dialog froze a page and every tool on it (a `set` took 118 s). The policy: an `alert` is recorded and closed; a
`confirm` is OK unless its words read as destroying or giving away (`DESTRUCTIVE`: delete, remove, revoke, transfer,
permanent, cannot be undone …), which is Cancel until a person or the task says yes (`forced: 'yes'`); a `prompt` is
cancelled.

## One-time codes: `pickCode(text)`

URLs and phone-like runs go first (a picker once typed a company's street number). Then Google's `G-123456`, then
"`X` is your …" (a text preview cut before the word "code"), then near a code word: 4-8 digits, two digit groups
(`9182-7364`, `731 552`), or 6-12 capitals that are not a common word (Porkbun's codes are ten capitals). Else only a
lone 6-8 digit number; else null.

## Receipts and waits: `verdict(receipt)`, `waitResult(wait)`

Every action returns a receipt, and `verdict` gives rc 1 on anything that looks wrong: a disabled target (with what it
waits for), a covered target (by what), a write whose field does not read back, an error in a toast or in the text that
appeared ("already used", "invalid", "expired" …), or a state-changing action after which nothing changed. A wait that
missed is rc 1 with the page title and its alerts, never "ok".

## Single-use links: `createLinkBroker({ now, windowMs })`

`pick(messages, { sender, subject, words, kind })` hands out the newest link (or with `kind: 'code'`, the code) from
messages sent in the last three minutes (`windowMs`; "new" means recent, never "after this command started": a mail can
land before the wait starts). A link matches every word given in any order, else the first verify/confirm link; Gmail's
`google.com/url?q=` wrapper is removed. What is handed out is consumed and never handed out again, so a stale link is
never clicked twice ("You've already used this verification link"). Read mail by id without opening it; open the link in
a new tab of the same browser while the dialog that asked for it stays open.

## The owner's rules: `policy(action)`

`policy({ verb, site, text, fields, count, authorised })` → `{ cls, allowed, owner, why }`:

| Class | What | Allowed |
|---|---|---|
| `owner-only` | a robot check, a card or payment, an ID check, a legal registration, the OpenVibe admin's "Confirm it's you" | never: prepare it and queue it for the owner |
| `irreversible` | deleting an account or a YubiKey entry | never: rename instead |
| `write` on Stripe or PayPal | anything but two-factor settings | never (payments could break) |
| `consent` | agreeing to terms | only with `authorised: ['consent']` for the task, and logged |
| `fan-out` | one form that applies to many things ("Apply to all 31 domains") | yes, after every field is read back and the diff shown |
| `write` · `read` | the rest | yes |
