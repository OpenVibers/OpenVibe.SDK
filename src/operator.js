'use strict';
/**
 * openvibe-sdk/operator: the shared rules of an agent that operates a browser for a person (the agentic automation
 * handbook, 2026-12-06, §4.2 the tool contract, §4.7 secrets, §5.4 single-use links, §7.1 the operator kit). They were
 * learnt in one night configuring ~40 outside accounts on a private desk; every harness (OpenVibe.Actor's computer
 * tools, OpenVibe Link's desk, OpenVibe.Codes runners, the desk tools) uses these so none of them drift.
 *
 * - mask(text, { raw }) -> { text, count }: hides what a page can show that must never reach a model or a log: setup
 *   keys (base32, either case, spaced or not), recovery-code lists, provider keys and long tokens, then every shape
 *   openvibe-sdk/redact knows. A hidden value says only its length: `[secret: 32 chars]`. maskDeep(value) does it to
 *   every string of an object.
 * - dialogAnswer({ kind, text, forced }) -> { answer, why }: native alert/confirm/prompt policy. An alert is recorded;
 *   a confirm is OK unless it reads as destroying or giving away (then Cancel, until a person or a task says yes);
 *   a prompt is cancelled. Nothing ever blocks the page.
 * - pickCode(text) -> string | null: the one-time code in a mail or a text, never an address, a phone or a price.
 * - verdict(receipt) -> { rc, why }: rc 1 on anything that looks wrong (a disabled or covered target, a write that does
 *   not read back, an error toast, a state-changing action after which nothing changed).
 * - waitResult({ found, waitedMs, title, alerts }) -> { rc, … }: a wait that missed is a failure with its context,
 *   never "ok".
 * - createLinkBroker({ now, windowMs }) -> { pick, consume, consumed }: hands out the newest unused verification link
 *   (or code) from recent messages, once; a link handed out is never handed out again.
 * - policy(action) -> { cls, allowed, owner, why }: what kind of step this is (read, write, fan-out, irreversible,
 *   consent, owner-only) under the owner's standing rules: never pay or enter a card, never solve a CAPTCHA, an admin
 *   step-up ("Confirm it's you") is the owner's, Stripe and PayPal change nothing but 2FA, accounts are never deleted.
 *
 * Pure functions, no dependencies beyond openvibe-sdk/redact and no Node built-ins: safe on a server and in a browser.
 */
const { redact } = require('./redact');

// ── Secrets ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const hidden = (s) => `[secret: ${s.length} chars]`;
// Order matters: the widest page shapes first, then redact's list for everything else.
const GAP = '(?:[ \\t\\u00a0]{1,3}|[ \\t\\u00a0]*\\n[ \\t\\u00a0]*)';
const SPACED_KEY = new RegExp(`(?<![\\w/.])(?=(?:[A-Za-z2-7]{4}${GAP}){3,15}[A-Za-z2-7]{4}(?!\\w))(?=[\\s\\S]{0,100}[2-7])`
    + `(?:[A-Za-z2-7]{4}${GAP}){3,15}[A-Za-z2-7]{4}(?!\\w)`, 'g');
const PAGE_SECRETS = [
    // spaced setup keys: 4-16 groups of four base32 characters set apart by one to three spaces, tabs or no-break spaces,
    // or by one line break (2026-12-06: Square printed its key with two spaces between groups and a one-space pattern let
    // it through), either case, with a digit 2-7 nearby. A run in mixed case is prose, not a key (see SPACED_KEY in mask).
    SPACED_KEY,
    // known provider key shapes
    /\b(?:gpuai_live_|sk-|ghp_|github_pat_|xox[bap]-|AKIA|AIza|re_|hbt_|ovbk_|ags_)[A-Za-z0-9_-]{8,}/g,
    // a setup key in one run: base32 16+, either case, with a digit 2-7 and a letter (12-05: one was printed in lower case)
    /(?<![A-Za-z0-9])(?=[A-Za-z2-7]*[2-7])(?=[A-Za-z2-7]*[A-Za-z])[A-Za-z2-7]{16,}(?![A-Za-z0-9])/g,
    // any long token: 32+ word characters with a digit and a letter
    /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g,
    // recovery codes: xxxx-xxxx(-xxxx), lower case or digits, with at least one digit ("well-known" is not one)
    /\b(?=[a-z0-9-]*\d)[a-z0-9]{4,5}-[a-z0-9]{4,5}(?:-[a-z0-9]{4,5})?\b/g,
];

function mask(text, { raw = false } = {}) {
    if (typeof text !== 'string' || raw) return { text, count: 0 };
    let count = 0;
    let out = text;
    for (const rx of PAGE_SECRETS) {
        out = out.replace(rx, (m) => {
            // a key is one case; "Make sure that your" next to a code is a sentence
            if (rx === SPACED_KEY && /[a-z]/.test(m) && /[A-Z]/.test(m)) return m;
            count++;
            return hidden(m);
        });
    }
    const r = redact(out);
    return { text: r.text, count: count + r.count };
}

function maskDeep(value, opts = {}, seen = new WeakSet()) {
    if (typeof value === 'string') return mask(value, opts).text;
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value)) return value;
    seen.add(value);
    if (Array.isArray(value)) return value.map((v) => maskDeep(v, opts, seen));
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = maskDeep(v, opts, seen);
    return out;
}

// ── Native dialogs ───────────────────────────────────────────────────────────────────────────────────────────────────

const DESTRUCTIVE = /delet|remov|cancel|clos(e|ing) (your |this )?account|disabl|revok|transfer|unlock|permanent|cannot be undone|irreversib|lose (all|your)|destroy|wipe|erase/i;

function dialogAnswer({ kind, text = '', forced } = {}) {
    const msg = String(text || '');
    if (kind === 'alert') return { answer: 'ok', why: 'an alert is recorded and closed' };
    if (kind === 'prompt') return { answer: 'cancel', why: 'a prompt is never answered by guess' };
    if (forced === 'yes') return { answer: 'ok', why: 'told to accept this one' };
    if (forced === 'no') return { answer: 'cancel', why: 'told to refuse this one' };
    if (DESTRUCTIVE.test(msg)) return { answer: 'cancel', why: 'it reads as destroying or giving something away: accept only when told to' };
    return { answer: 'ok', why: 'a plain confirmation' };
}

// ── One-time codes ───────────────────────────────────────────────────────────────────────────────────────────────────

const STOP = new Set(['HTTPS', 'HTTP', 'UTC', 'GMT', 'ICANN', 'WHOIS', 'LLC', 'USA', 'PST', 'PDT', 'EST', 'EDT', 'URL', 'API', 'OTP', 'PIN',
    'CODE', 'VERIFY', 'EMAIL', 'ACCOUNT', 'IMPORTANT', 'SUPPORT', 'PORKBUN', 'STRIPE', 'PAYPAL', 'GOOGLE', 'NOTE']);
const CODE_WORD = /\b(?:code|passcode|one-time|otp|pin|verification|security)\b/gi;
const TOKEN = () => /(?<![A-Za-z0-9$.,/#-])(\d{3,4}[ -]\d{3,4}|[A-Z0-9]{4,12})(?![A-Za-z0-9%-]|[.,]\d)/g;
const isDigits = (s) => /^\d+$/.test(s);
const isUpperWord = (s) => /[A-Z]/.test(s) && s === s.toUpperCase();

/**
 * The one-time code in a mail or a text (12-05: Porkbun's is 10 capital letters after a long URL; a digits-only picker
 * typed the company's street number). URLs and phone-like runs go first; then Google's G-123456; then "X is your …";
 * then near a code word: 4-8 digits, two digit groups (9182-7364, 731 552), or 6-12 capitals that are not a common word;
 * else only a lone 6-8 digit number.
 */
function pickCode(text) {
    let t = String(text || '').replace(/https?:\/\/\S+/g, ' ');
    t = t.replace(/\b\d[\d.()-]*\.[A-Z]{3,}\b|\(\d[\d. -]{8,}\)|\b\d{1,2}[.-]\d{3}[.-]\d{3}[.-]\d{4}\b/g, ' ');
    const g = /\bG-(\d{6})\b/.exec(t);
    if (g) return g[1];
    const y = /(?<![A-Za-z0-9])([A-Z0-9]{4,12}|\d{3}[ -]\d{3})\s+is\s+your\b/.exec(t);
    if (y) {
        const tok = y[1].replace(/[ -]/g, '');
        if ((isDigits(tok) && tok.length >= 4) || (tok.length >= 6 && !STOP.has(tok) && /[A-Za-z]/.test(tok))) return tok;
    }
    const ok = (tok) => {
        const flat = tok.replace(/[ -]/g, '');
        if (isDigits(flat)) return flat.length >= 4 && flat.length <= 8 && (flat.length >= 6 || tok === flat) ? flat : null;
        return flat.length >= 6 && isUpperWord(flat) && !STOP.has(flat) && /[A-Za-z]/.test(flat) ? flat : null;
    };
    for (const m of t.matchAll(CODE_WORD)) {
        const end = m.index + m[0].length;
        const after = t.slice(end, end + 160);
        for (const x of after.matchAll(TOKEN())) {
            const v = ok(x[1]);
            const gap = after.slice(0, x.index);
            // a 4-5 digit code sits right after the word: "code: 4417", "code is 0042" (never "code issues at 11575")
            if (v && (!isDigits(v) || v.length >= 6 || /^\W*(?:is|was)?\W*$/i.test(gap))) return v;
        }
        const before = [...t.slice(Math.max(0, m.index - 40), m.index).matchAll(TOKEN())].map((x) => ok(x[1])).filter((v) => v && isDigits(v) && v.length >= 6);
        if (before.length) return before[before.length - 1];
    }
    const lone = /(?<![\d.,$#/-])(\d{6,8})(?![\d.,%])/.exec(t);
    return lone ? lone[1] : null;
}

// ── Receipts and waits ───────────────────────────────────────────────────────────────────────────────────────────────

const ERROR_LIKE = /\b(error|failed|invalid|incorrect|wrong|expired|try again|not allowed|denied|couldn.t|could not|unable to|already used)\b/i;

/**
 * The verdict on one action's receipt (§4.2): rc 1 on anything that looks wrong, with the reason. A receipt is
 * { action, state_changing, target: { disabled, covered, by }, page: { url_changed, dialog_opened, toast, text_added,
 * text_removed, error_like }, popup, verified: { field_matches } }.
 */
function verdict(r = {}) {
    const target = r.target || {};
    const page = r.page || {};
    if (target.disabled) return { rc: 1, why: 'the target is disabled' + (target.waits ? `: ${target.waits}` : '') };
    if (target.covered) return { rc: 1, why: 'something covers the target' + (target.by ? `: ${String(target.by).slice(0, 80)}` : '') };
    if (r.verified && r.verified.field_matches === false) return { rc: 1, why: 'the field does not hold what was written' };
    const said = [page.toast, ...(page.text_added || [])].filter(Boolean).join(' · ');
    if (page.error_like || ERROR_LIKE.test(said)) return { rc: 1, why: 'the page answered with an error: ' + said.slice(0, 120) };
    const changed = page.url_changed || page.dialog_opened || page.toast || (page.text_added || []).length || (page.text_removed || []).length || r.popup;
    if (r.state_changing && !changed) return { rc: 1, why: 'nothing on the page changed after it' };
    return { rc: 0, why: '' };
}

function waitResult({ found, waitedMs = 0, title = '', alerts = [], what = '' } = {}) {
    if (found) return { rc: 0, found: true, ms: waitedMs };
    return { rc: 1, found: false, ms: waitedMs, why: `waited ${Math.round(waitedMs / 100) / 10} s${what ? ' for ' + what : ''}: not there`, title, alerts: alerts.slice(0, 3) };
}

// ── Verification links ───────────────────────────────────────────────────────────────────────────────────────────────

const VERIFY_WORDS = /verif|confirm|activate|validate|approve|sign[ -]?in|log[ -]?in|magic/i;

/** Gmail wraps links in google.com/url?q=…: the real one. */
function unwrap(href) {
    try {
        const u = new URL(href);
        if (/(^|\.)google\.com$/.test(u.hostname) && u.pathname === '/url') return u.searchParams.get('q') || u.searchParams.get('url') || href;
    } catch { /* not a URL */ }
    return href;
}

/**
 * The newest unused verification link or code from recent messages (§5.4): a message counts when it was sent in the
 * window (3 minutes by default: "new" means recent, never "after this command started"), from the sender, with the
 * subject; its link matches every word given, in any order, else the first verify/confirm link. What is handed out is
 * consumed: it is never handed out again, so a stale link can never be clicked twice.
 * messages: [{ id, from, subject, date (ms), text, links: [{ text, href }] }].
 */
function createLinkBroker({ now = () => Date.now(), windowMs = 3 * 60 * 1000 } = {}) {
    const used = new Set();
    function pick(messages, { since = null, sender = '', subject = '', words = [], kind = 'link' } = {}) {
        const from = since != null ? since : now() - windowMs;
        const recent = (messages || [])
            .filter((m) => m && Number(m.date) >= from)
            .filter((m) => !sender || String(m.from || '').toLowerCase().includes(sender.toLowerCase()))
            .filter((m) => !subject || String(m.subject || '').toLowerCase().includes(subject.toLowerCase()))
            .sort((a, b) => Number(b.date) - Number(a.date));
        const want = (Array.isArray(words) ? words : String(words).split(/\s+/)).filter(Boolean).map((w) => w.toLowerCase());
        for (const m of recent) {
            if (kind === 'code') {
                const code = pickCode(`${m.subject || ''}\n${m.text || ''}`);
                const key = `code:${m.id}:${code}`;
                if (code && !used.has(key)) { used.add(key); return { message: m.id, code }; }
                continue;
            }
            const links = (m.links || []).map((l) => ({ text: String(l.text || ''), href: unwrap(String(l.href || '')) })).filter((l) => /^https:\/\//.test(l.href));
            const hit = want.length
                ? links.find((l) => want.every((w) => (l.text + ' ' + l.href).toLowerCase().includes(w)))
                : links.find((l) => VERIFY_WORDS.test(l.text) || VERIFY_WORDS.test(l.href));
            if (hit && !used.has(hit.href)) { used.add(hit.href); return { message: m.id, link: hit.href, text: hit.text }; }
        }
        return null;
    }
    return { pick, consume: (v) => used.add(String(v)), consumed: (v) => used.has(String(v)) };
}

// ── The owner's rules, per action ────────────────────────────────────────────────────────────────────────────────────

const OWNER_ONLY = [
    [/captcha|i.?m not a robot|are you human|verify you are human|press and hold/i, 'a robot check is the owner\'s click'],
    [/card number|cvc|cvv|expiry date|payment method|add funds|deposit|top ?up|buy now|place order|pay \$?\d/i, 'paying and cards are the owner\'s'],
    [/upload (your )?(id|passport|driver)|identity verification|selfie|government id|ssn|tax id/i, 'an ID or identity check is the owner\'s'],
    [/cybertipline|ncmec registration|dmca (designated )?agent|legal registration/i, 'a legal registration is the owner\'s'],
];
const MONEY_SITES = /(^|\.)(stripe\.com|paypal\.com)$/i;
const TWO_FA = /two[ -]?factor|2fa|authenticator|security key|passkey|backup code|recovery code|one[ -]?time/i;

/**
 * policy({ verb: 'read'|'write'|'click'|'agree', site, text, fields, count }) -> { cls, allowed, owner, why }.
 * cls: read · write · fan-out (applies to many things at once: re-read every field, show a diff first) · irreversible
 * (never) · consent (agreeing to terms: only with a standing authorisation for the task) · owner-only (prepare it,
 * queue it for the owner, never attempt it).
 */
function policy({ verb = 'read', site = '', text = '', fields = [], count = 1, authorised = [] } = {}) {
    const words = `${text} ${(fields || []).join(' ')}`;
    for (const [rx, why] of OWNER_ONLY) if (rx.test(words)) return { cls: 'owner-only', allowed: false, owner: true, why };
    if (/admin/i.test(site) && /openvibe\.network/i.test(site) && /confirm it.?s you|sign in again|fresh sign-?in/i.test(words)) {
        return { cls: 'owner-only', allowed: false, owner: true, why: 'the admin step-up is the owner\'s: prepare the row and queue it' };
    }
    if (verb === 'read') return { cls: 'read', allowed: true, owner: false, why: '' };
    if (/delete (my |your |this )?account|close (my |your |this )?account|remove (the |this )?(yubikey|security key)/i.test(words)) {
        return { cls: 'irreversible', allowed: false, owner: true, why: 'accounts and YubiKey entries are never deleted: rename instead' };
    }
    let host = '';
    try { host = new URL(/^https?:/.test(site) ? site : `https://${site}`).hostname; } catch { host = String(site); }
    if (MONEY_SITES.test(host) && verb !== 'read' && !TWO_FA.test(words)) {
        return { cls: 'write', allowed: false, owner: true, why: 'Stripe and PayPal change nothing but 2FA (payments could break)' };
    }
    if (verb === 'agree' || /i agree|accept (the )?terms|terms of service/i.test(words)) {
        const ok = authorised.includes('consent');
        return { cls: 'consent', allowed: ok, owner: !ok, why: ok ? 'agreed under the task\'s standing authorisation: log it' : 'agreeing to terms needs a standing authorisation for this task' };
    }
    if (count > 1 || /apply to all|all (\d+ )?domains|bulk|every (domain|item)/i.test(words)) {
        return { cls: 'fan-out', allowed: true, owner: false, why: 're-read every field and show the diff before it is sent' };
    }
    return { cls: 'write', allowed: true, owner: false, why: '' };
}

module.exports = { mask, maskDeep, dialogAnswer, DESTRUCTIVE, pickCode, verdict, waitResult, ERROR_LIKE, createLinkBroker, unwrap, policy };
