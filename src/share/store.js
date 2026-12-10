'use strict';
const { randomUUID } = require('node:crypto');
const { newEventId } = require('../core/ids');
const { inspectEnvelope, inspectEnvelopePrefix } = require('../locker/server');
const { jwkThumbprint } = require('../locker/keys');
const v = require('./validation');
const { migrateShares } = require('./schema');
const WEEK = 7 * 24 * 60 * 60 * 1000;
const PEOPLE_TTL = 60 * 1000;
const key = ref => [ref.service, ref.kind, ref.id];
const where = 'service=$1 AND kind=$2 AND resource_id=$3';
const iso = value => new Date(value).toISOString();
const personKey = subject => `${subject.type}:${subject.id}`;
const unknownPerson = subject => ({ subject, username: null, display_name: null, avatar_url: null });
const slotKey = slot => (slot && slot.recipient_key) || null;
const transferShape = row => ({ id: row.id, from: row.from_subject, to: row.to_subject, keep_access: row.keep_access,
    requested_at: iso(row.requested_at), expires_at: iso(row.expires_at), state: row.state });
const memberShape = row => ({ subject: row.subject, role: row.role, ...(row.expires_at ? { expires_at: iso(row.expires_at) } : {}),
    added_by: row.added_by, added_at: iso(row.added_at), ...(row.key_slot ? { key_slot: row.key_slot } : {}) });
/** A public key we can name by its thumbprint: an EC P-256 JWK with both coordinates. */
const usableKey = jwk => !!jwk && jwk.kty === 'EC' && jwk.crv === 'P-256'
    && typeof jwk.x === 'string' && typeof jwk.y === 'string';

function createShares({ db, network, events, notify, onOwnerChange, onAudienceChange, onReseal, resolveReseal, onResealReference, now = Date.now, nameLimit = 30, nameWindowMs = 60000 } = {}) {
    if (!db || !db.tx || !network || !network.json || !events || !events.publish || typeof notify !== 'function') {
        throw new TypeError('createShares requires db, network.json, events.publish and notify');
    }
    if (!Number.isInteger(nameLimit) || nameLimit < 1 || !Number.isInteger(nameWindowMs) || nameWindowMs < 1) throw new TypeError('Invalid name rate limit');
    const timestamp = () => iso(now());
    const peopleCache = new Map();
    const keyCache = new Map();
    async function row(t, ref) { const s = await t.maybe(`SELECT * FROM shares WHERE ${where} FOR UPDATE`, key(ref)); if (!s) v.hidden(); return s; }
    async function log(t, ref, actor, action, details = {}) {
        await t.exec('INSERT INTO share_log(id,service,kind,resource_id,actor,action,details,occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [randomUUID(), ...key(ref), actor, action, details, timestamp()]);
    }
    async function queue(t, channel, body) {
        const id = randomUUID();
        await t.exec('INSERT INTO share_deliveries(id,channel,body,created_at) VALUES ($1,$2,$3,$4)', [id, channel, { ...body, delivery_id: id }, timestamp()]);
    }
    async function event(t, ref, s, actor, type, subject, extra = {}) {
        // Build an allow-listed payload; never spread a resource or HTTP body into an event.
        const payload = { ref, actor, owner_subject: s.owner_subject, audience: s.audience, subject, occurred_at: timestamp(), ...extra };
        await queue(t, 'event', { event_id: newEventId(now()), event_type: type, version: 1, timestamp: timestamp(), source: ref.service, actor, subject: { type: ref.kind, id: ref.id }, payload });
    }
    async function notice(t, ref, kind, recipient, actor, extra = {}) {
        // Never tell somebody about their own action.
        if (v.equal(recipient, actor)) return;
        await queue(t, 'notify', { kind, to: recipient, actor, ref, ...extra });
    }
    async function permitted(t, ref, s, viewer, audit) {
        const a = v.actor(viewer);
        if (v.equal(a, s.owner_subject)) return { actor: a, staff: false };
        if (viewer.staff === true) { if (audit) await log(t, ref, a, 'staff.manage'); return { actor: a, staff: true }; }
        v.hidden();
    }
    async function owner(t, ref, s, viewer) { return permitted(t, ref, s, viewer, true); }
    async function members(t, ref) {
        return t.many(`SELECT * FROM share_members WHERE ${where} AND (expires_at IS NULL OR expires_at>$4) ORDER BY added_at,subject`, [...key(ref), timestamp()]);
    }
    async function pending(t, ref) { return t.maybe(`SELECT * FROM share_transfers WHERE ${where} AND state='pending' AND expires_at>$4`, [...key(ref), timestamp()]); }
    async function snapshot(t, ref, s) {
        const tr = await pending(t, ref);
        return { ref, owner_subject: s.owner_subject, audience: s.audience, lock: s.lock || 'none', members: (await members(t, ref)).map(memberShape), ...(tr ? { transfer: transferShape(tr) } : {}) };
    }
    async function bump(t, ref) { await t.exec(`UPDATE shares SET revision=revision+1 WHERE ${where}`, key(ref)); }
    async function access(t, ref, s, viewer, edit) {
        const a = viewer?.subject ? v.subject(viewer.subject) : null;
        if (v.equal(a, s.owner_subject)) return true;
        if (a && viewer.staff === true) { await log(t, ref, a, edit ? 'staff.edit' : 'staff.view'); return true; }
        if (!edit && ['public', 'link'].includes(s.audience)) return true;
        if (!a) return false;
        if (!edit) { const tr = await pending(t, ref); if (tr && v.equal(tr.to_subject, a)) return true; }
        if (s.audience !== 'people') return false;
        const m = await t.maybe(`SELECT role FROM share_members WHERE ${where} AND subject=$4 AND (expires_at IS NULL OR expires_at>$5)`, [...key(ref), a, timestamp()]);
        return !!m && (!edit || m.role === 'editor');
    }
    async function check(viewer, input, edit) {
        const ref = v.ref(input);
        // A plain snapshot: a page view must never queue behind somebody else's ACL write.
        return db.tx(async t => {
            const s = await t.maybe(`SELECT * FROM shares WHERE ${where}`, key(ref));
            return s ? access(t, ref, s, viewer, edit) : false;
        });
    }
    async function authorize(viewer, ref) { return db.tx(async t => permitted(t, ref, await row(t, ref), viewer, false)); }
    /** Network projections for these subjects, cached for a minute. Unknown, banned and deleted are null. */
    async function projections(subjects) {
        const at = now(), out = new Map(), missing = [];
        for (const s of subjects) {
            const k = personKey(s), hit = peopleCache.get(k);
            if (hit && at - hit.at < PEOPLE_TTL) out.set(k, hit.person);
            else if (!missing.some(m => personKey(m) === k)) missing.push(s);
        }
        for (let i = 0; i < missing.length; i += 500) {
            const chunk = missing.slice(i, i + 500);
            const res = await network.json({ service: 'network', audience: 'openvibe.network', path: '/internal/identity/resolve-batch',
                method: 'POST', json: { subject_ids: chunk.map(s => s.id) } });
            const results = (res && res.results) || {};
            for (const s of chunk) { const p = results[s.id] || null; peopleCache.set(personKey(s), { at, person: p }); out.set(personKey(s), p); }
        }
        return out;
    }
    function personShape(subject, p) {
        if (!p || p.banned || p.deleted || !p.subject || p.subject.type !== 'user' || p.subject.id !== subject.id || typeof p.username !== 'string') return unknownPerson(subject);
        return { subject, username: p.username, display_name: p.display_name || p.username, avatar_url: p.avatar_url || null };
    }
    async function peopleOf(subjects) {
        const uniq = [];
        for (const s of subjects) if (!uniq.some(u => v.equal(u, s))) uniq.push(s);
        if (!uniq.length) return new Map();
        const found = await projections(uniq);
        return new Map(uniq.map(s => [personKey(s), personShape(s, found.get(personKey(s)))]));
    }
    /** One name lookup, sharing the per-caller budget with resolve(). null means no active person by that exact name. */
    async function lookupName(viewer, target) {
        if (db.inTransaction()) throw new TypeError('Resolve sharing names outside an ambient transaction');
        const name = v.name(target), caller = v.actor(viewer);
        // Persistent and atomic across processes; denied and unknown lookups consume the same budget.
        const start = Math.floor(now() / nameWindowMs) * nameWindowMs;
        const count = await db.one(`INSERT INTO share_name_limits(caller,window_start,attempts) VALUES ($1,$2,1)
            ON CONFLICT(caller) DO UPDATE SET window_start=$2,
            attempts=CASE WHEN share_name_limits.window_start=$2 THEN share_name_limits.attempts+1 ELSE 1 END RETURNING attempts`, [caller, start]);
        if (count.attempts > nameLimit) v.fail(429, 'share.rate_limited', 'Too many name checks');
        let found;
        try { found = await network.json({ service: 'network', audience: 'openvibe.network', path: '/internal/identity/resolve', query: { username: name } }); }
        catch (err) { if (err.status !== 404) throw err; }
        if (!found || found.banned || found.deleted || typeof found.username !== 'string' || found.username.toLowerCase() !== name.toLowerCase()) return null;
        try { const subject = v.subject(found.subject); return subject.type === 'user' ? { ...found, subject } : null; } catch { return null; }
    }
    async function resolve(viewer, target) {
        if (typeof target !== 'string') {
            const subject = v.subject(target);
            if (subject.type !== 'user') v.fail(400, 'share.not_person', 'Not an OpenVibe account');
            const person = (await peopleOf([subject])).get(personKey(subject));
            if (!person || !person.username) v.fail(400, 'share.name_not_found', 'No OpenVibe account is that subject');
            return subject;
        }
        const found = await lookupName(viewer, target);
        if (!found) v.fail(400, 'share.name_not_found', `No OpenVibe account is called @${v.name(target)}`);
        return found.subject;
    }
    async function lookup(viewer, name) {
        const found = await lookupName(viewer, name);
        if (!found) return { person: null };
        return { person: { subject: found.subject, username: found.username, display_name: found.display_name || found.username, avatar_url: found.avatar_url || null } };
    }
    /**
     * A person's current public keys from Network's key directory (GET /api/v1/people/:subject/keys),
     * cached for a minute. null means the person has no locker yet. The thumbprint is what a slot
     * names, so it is the thing a member's slot is checked against.
     */
    async function directoryKeys(subject) {
        const at = now(), hit = keyCache.get(subject.id);
        if (hit && at - hit.at < PEOPLE_TTL) return hit.keys;
        let keys = null;
        try {
            const found = await network.json({ service: 'network', audience: 'openvibe.network',
                path: `/api/v1/people/${encodeURIComponent(subject.id)}/keys` });
            if (found && usableKey(found.ecdh) && typeof found.fingerprint === 'string') {
                keys = { ecdh: found.ecdh, fingerprint: found.fingerprint, thumbprint: await jwkThumbprint(found.ecdh) };
            }
        } catch (err) { if (err.status !== 404) throw err; }
        keyCache.set(subject.id, { at, keys });
        return keys;
    }
    /** Everyone's current keys, one lookup each and never inside a transaction. */
    async function currentKeys(subjects) {
        const unique = [];
        for (const s of subjects) if (!unique.some(u => v.equal(u, s))) unique.push(s);
        const found = await Promise.all(unique.map(directoryKeys));
        return new Map(unique.map((s, i) => [personKey(s), found[i]]));
    }
    /** A slot is for this person only if it names them and the key Network has for them now. */
    async function checkSlot(subject, slot) {
        if (!v.equal(slot.subject, subject)) v.invalid();
        const keys = await directoryKeys(subject);
        if (!keys) v.fail(409, 'share.no_key', 'That person has no locker key yet; they make one the first time they open a locked item');
        if (keys.thumbprint !== slot.recipient_key) {
            v.fail(409, 'share.key_changed', 'That person\'s key changed; wrap the content key for their new key');
        }
        return slot;
    }
    /** The lock kind of a registered item, read before name and key resolution so that check runs outside a transaction. */
    async function storedLock(ref) {
        const s = await db.maybe(`SELECT lock FROM shares WHERE ${where}`, key(ref));
        if (!s) v.hidden();
        return s.lock;
    }
    /** A re-sealed envelope: base64 in, bytes out, and it must be a people-locked envelope we can read. */
    function sealed(base64) {
        const bytes = v.envelope(base64);
        const read = inspectEnvelope(bytes);
        if (!read.valid || read.lock !== 'people') v.fail(400, 'share.reseal_invalid', 'A re-seal is a valid people-locked envelope');
        return bytes;
    }
    async function preparedEnvelope(ref, viewer, reference) {
        if (typeof reference !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(reference)) v.invalid();
        if (typeof resolveReseal !== 'function' || typeof onResealReference !== 'function') v.fail(409, 'share.reseal_unavailable', 'This service cannot attach a staged envelope');
        // This hook is trusted service code. It binds a stored, complete upload to this resource and actor.
        const stored = await resolveReseal(ref, viewer, reference);
        if (!stored || !(stored.prefix instanceof Uint8Array) || stored.prefix.length > 65544) v.fail(400, 'share.reseal_invalid', 'The staged header is invalid');
        const info = inspectEnvelopePrefix(stored.prefix, stored.byteLength);
        if (!info.valid || info.lock !== 'people') v.fail(400, 'share.reseal_invalid', 'The staged upload is not a complete people-locked envelope');
        return { prepared: true, reference, info, length: stored.byteLength };
    }
    /** Stores a re-seal through the service's hook, inside the transaction and before the member goes. */
    async function reseal(t, ref, s, bytes, actor, gone) {
        if (s.lock !== 'people') v.fail(400, 'share.reseal_invalid', 'Only a people-locked item is re-sealed');
        if (bytes.prepared ? typeof onResealReference !== 'function' : typeof onReseal !== 'function') v.fail(409, 'share.reseal_unavailable', 'This service cannot store a re-sealed envelope');
        const read = bytes.prepared ? bytes.info : inspectEnvelope(bytes);
        // Every seal writes a new nonce base, and a re-seal wraps a new content key. The nonce base the
        // envelope already stored is the one to beat: the same value is that envelope sent again, and the
        // member who is leaving could still open what is served next.
        if (gone.length && s.reseal_nonce_base && read.header.nonce_base === s.reseal_nonce_base) {
            v.fail(400, 'share.reseal_not_fresh', 'That is the envelope already stored; seal the content again with a new key');
        }
        // A wrap is randomised every time, so a slot that is byte for byte the stored one means the old
        // key, still wrapped for the same person, came back.
        if (gone.length) {
            const people = new Map(read.header.slots.people.map(slot => [personKey(slot.subject), slot]));
            const staying = await t.many(`SELECT subject, key_slot FROM share_members WHERE ${where} AND key_slot IS NOT NULL`, key(ref));
            for (const m of staying) {
                if (gone.some(g => v.equal(g.subject, m.subject))) continue;
                const slot = people.get(personKey(m.subject));
                if (slot && slot.salt === m.key_slot.salt && slot.nonce === m.key_slot.nonce && slot.wrapped_key === m.key_slot.wrapped_key) {
                    v.fail(400, 'share.reseal_not_fresh', 'The re-sealed envelope still wraps the old content key for a member who stays');
                }
            }
        }
        // The point of a re-seal is that the person leaving cannot open what they fetch next: their slot
        // has to be gone from the envelope, not only from the member table.
        const recipients = new Set(read.header.slots.people.map(slot => slot.recipient_key));
        for (const m of gone) {
            const left = slotKey(m.key_slot);
            if (left && recipients.has(left)) v.fail(400, 'share.reseal_invalid', 'The re-sealed envelope still holds the slot of the member who is leaving');
        }
        if (bytes.prepared) await onResealReference(ref, bytes.reference, t);
        else await onReseal(ref, bytes, t);
        await t.exec(`UPDATE shares SET reseal_nonce_base=$4 WHERE ${where}`, [...key(ref), read.header.nonce_base]);
        s.reseal_nonce_base = read.header.nonce_base;
        await log(t, ref, actor, 'lock.resealed', { removed: gone.map(m => m.subject), bytes: bytes.length });
    }
    async function inputs(viewer, list, lock = 'none') {
        if (!Array.isArray(list) || list.length > 100) v.invalid();
        const parsed = list.map(item => {
            if (typeof item === 'string') item = { name: item, role: 'viewer' };
            v.object(item, ['name', 'subject', 'role', 'expires_at', 'key_slot']);
            if (Object.hasOwn(item, 'name') === Object.hasOwn(item, 'subject') || !['viewer', 'editor'].includes(item.role)) v.invalid();
            return { item, expires_at: v.expiry(item.expires_at, now()), key_slot: item.key_slot === undefined ? null : v.keySlot(item.key_slot) };
        });
        // Canonical subjects are people too: verify them in one Network batch, never trust the object alone.
        const subjects = parsed.filter(x => Object.hasOwn(x.item, 'subject')).map(x => v.subject(x.item.subject));
        for (const s of subjects) if (s.type !== 'user') v.fail(400, 'share.not_person', 'Not an OpenVibe account');
        const people = subjects.length ? await peopleOf(subjects) : new Map();
        const out = new Map();
        for (const { item, expires_at, key_slot } of parsed) {
            let subject;
            if (Object.hasOwn(item, 'name')) subject = await resolve(viewer, item.name);
            else {
                subject = v.subject(item.subject);
                const person = people.get(personKey(subject));
                if (!person || !person.username) v.fail(400, 'share.name_not_found', 'No OpenVibe account is that subject');
            }
            // Last entry wins after resolution, so the client's add('@name') can update an existing subject.
            out.set(JSON.stringify(subject), { subject, role: item.role, expires_at, key_slot });
        }
        const resolved = [...out.values()];
        // A people-locked item is only shared with a key slot each: the server can check it, never make it.
        if (lock === 'people') {
            for (const m of resolved) if (!m.key_slot) v.fail(400, 'share.slot_required', 'A people-locked item needs a key slot for every member');
            await Promise.all(resolved.map(m => checkSlot(m.subject, m.key_slot)));
        } else for (const m of resolved) if (m.key_slot) v.fail(400, 'share.key_slot_unexpected', 'Only a people-locked item carries key slots');
        return resolved;
    }
    async function revoke(t, ref, s, actor, m, reason) {
        await t.exec(`DELETE FROM share_members WHERE ${where} AND subject=$4`, [...key(ref), m.subject]);
        await log(t, ref, actor, 'member.removed', { subject: m.subject, reason });
        await event(t, ref, s, actor, 'share.revoked', m.subject, { reason: reason === 'expired' ? 'member_expired' : 'member_removed' });
    }
    async function expire(t, ref, s) {
        const actor = { type: 'service', id: ref.service };
        const old = await t.many(`SELECT * FROM share_members WHERE ${where} AND expires_at<=$4`, [...key(ref), timestamp()]);
        for (const m of old) await revoke(t, ref, s, actor, m, 'expired');
        const tr = await t.maybe(`UPDATE share_transfers SET state='expired' WHERE ${where} AND state='pending' AND expires_at<=$4 RETURNING *`, [...key(ref), timestamp()]);
        if (tr) {
            await log(t, ref, actor, 'transfer.expired', { transfer_id: tr.id, from: tr.from_subject, to: tr.to_subject });
            await event(t, ref, s, actor, 'share.revoked', tr.to_subject, { reason: 'transfer_expired', transfer_id: tr.id });
            await notice(t, ref, 'share.transfer.answered', tr.from_subject, actor, { transfer_id: tr.id, state: 'expired' });
        }
        if (old.length || tr) await bump(t, ref);
    }
    async function changeAudience(t, ref, s, actor, audience) {
        if (s.audience === audience) return;
        const before = s.audience;
        await t.exec(`UPDATE shares SET audience=$4 WHERE ${where}`, [...key(ref), audience]); s.audience = audience;
        if (onAudienceChange) await onAudienceChange(ref, audience, t);
        await log(t, ref, actor, 'audience.changed', { from: before, to: audience });
        // The owner-targeted metadata event lets Network invalidate its audience projection.
        await event(t, ref, s, actor, ['public', 'link', 'people'].includes(audience) ? 'share.granted' : 'share.revoked', s.owner_subject, { reason: 'audience_changed' });
    }
    async function grant(t, ref, s, actor, m, notify) {
        if (v.equal(m.subject, s.owner_subject)) v.invalid();
        if (m.expires_at && Date.parse(m.expires_at) <= now()) v.invalid();
        const existing = await t.maybe(`SELECT * FROM share_members WHERE ${where} AND subject=$4`, [...key(ref), m.subject]);
        // A new slot for the same person is a change even when the role and the expiry are not.
        const slot = m.key_slot || null;
        if (existing && existing.role === m.role && (existing.expires_at ? iso(existing.expires_at) : null) === m.expires_at
            && slotKey(existing.key_slot) === slotKey(slot)) return;
        await t.exec(`INSERT INTO share_members(service,kind,resource_id,subject,role,expires_at,added_by,added_at,key_slot) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            ON CONFLICT(service,kind,resource_id,subject) DO UPDATE SET role=$5,expires_at=$6,added_by=$7,added_at=$8,key_slot=$9`, [...key(ref), m.subject, m.role, m.expires_at, actor, timestamp(), slot]);
        await t.exec(`UPDATE share_access_requests SET state='granted' WHERE ${where} AND subject=$4 AND state='pending'`, [...key(ref), m.subject]);
        await log(t, ref, actor, 'member.added', { subject: m.subject, role: m.role, ...(slot ? { recipient_key: slot.recipient_key } : {}) });
        await event(t, ref, s, actor, 'share.granted', m.subject, { reason: 'member_added', role: m.role, ...(m.expires_at ? { expires_at: m.expires_at } : {}) });
        // Only a person who was not a member before hears about it; a role or expiry change does not.
        if (!existing && notify) await notice(t, ref, 'share.added', m.subject, actor);
    }
    async function mutate(viewer, input, fn) {
        const ref = v.ref(input);
        return db.tx(async t => {
            const s = await row(t, ref), { actor, staff } = await owner(t, ref, s, viewer);
            await expire(t, ref, s);
            const result = await fn(t, ref, s, actor, staff);
            await bump(t, ref);
            return result;
        });
    }
    async function update(viewer, input, body, { ifMatch } = {}) {
        const ref = v.ref(input); v.object(body, ['audience', 'members', 'notify', 'lock', 'envelope', 'envelope_ref']);
        if (!Object.keys(body).length) v.invalid();
        if (body.audience !== undefined) v.audience(body.audience);
        if (body.notify !== undefined && typeof body.notify !== 'boolean') v.invalid();
        if (body.lock !== undefined) v.lock(body.lock);
        await authorize(viewer, ref);
        // How an item is sealed is set when it is created; a save may echo it, never change it.
        const lock = await storedLock(ref);
        if (body.lock !== undefined && body.lock !== lock) v.fail(409, 'share.lock_fixed', 'How an item is sealed is set when it is created');
        if (body.audience === 'public' && lock !== 'none') v.fail(400, 'share.lock_public', 'A locked item cannot be public');
        const list = body.members === undefined ? undefined : await inputs(viewer, body.members, lock);
        if (body.envelope !== undefined && body.envelope_ref !== undefined) v.invalid();
        const resealed = body.envelope_ref !== undefined ? await preparedEnvelope(ref, viewer, body.envelope_ref)
            : body.envelope === undefined ? null : sealed(body.envelope);
        const notify = body.notify !== false;
        return mutate(viewer, ref, async (t, ref, s, actor, staff) => {
            // The revision this ETag names. nginx's gzip and Cloudflare hand clients W/"7" for the "7" sent, and a client
            // that sends back what it was given means that same revision (12-10: every save behind gzip was a 412).
            if (ifMatch !== undefined && String(ifMatch).trim().replace(/^W\//, '') !== `"${s.revision}"`) v.fail(412, 'share.changed', 'Sharing changed; reload and try again');
            const have = await members(t, ref);
            if (staff) {
                // Staff narrow access only: private and removals. No widening, additions or role raises.
                if (body.audience !== undefined && body.audience !== 'private') v.hidden();
                if (list) {
                    for (const m of list) {
                        const cur = have.find(x => v.equal(x.subject, m.subject));
                        if (!cur || cur.role !== m.role || (cur.expires_at ? iso(cur.expires_at) : null) !== m.expires_at) v.hidden();
                    }
                }
            }
            if (body.audience !== undefined) await changeAudience(t, ref, s, actor, body.audience);
            const gone = list ? have.filter(m => !list.some(x => v.equal(x.subject, m.subject))) : [];
            // Somebody leaving a people-locked item: the content is re-sealed for those who stay, and the
            // service stores it before the member row goes. The envelope is checked before the hook, so the
            // service never receives bytes it cannot check.
            if (gone.length && s.lock === 'people' && !resealed) {
                v.fail(400, 'share.reseal_required', 'Removing somebody from a people-locked item needs the content re-sealed for those who stay');
            }
            if (resealed) await reseal(t, ref, s, resealed, actor, gone);
            if (list) {
                for (const m of gone) await revoke(t, ref, s, actor, m, 'removed');
                for (const m of list) await grant(t, ref, s, actor, m, notify);
            }
            return snapshot(t, ref, s);
        });
    }
    async function addMembers(viewer, input, list) {
        const ref = v.ref(input);
        // Staff may not add: refuse before touching the name budget or Network.
        if ((await authorize(viewer, ref)).staff) v.hidden();
        if (!Array.isArray(list)) v.invalid();
        const normalized = list.map(item => {
            if (item && typeof item === 'object' && Object.hasOwn(item, 'type')) return { subject: v.subject(item), role: 'viewer' };
            return item;
        });
        const resolved = await inputs(viewer, normalized, await storedLock(ref));
        return mutate(viewer, ref, async (t, ref, s, a, staff) => {
            if (staff) v.hidden();
            const have = await members(t, ref);
            if (new Set([...have, ...resolved].map(m => JSON.stringify(m.subject))).size > 100) v.invalid();
            for (const m of resolved) await grant(t, ref, s, a, m, true);
            return snapshot(t, ref, s);
        });
    }
    async function removeMember(viewer, ref, input, { envelope } = {}) {
        const subject = v.subject(input);
        const resealed = envelope === undefined ? null : sealed(envelope);
        return mutate(viewer, ref, async (t, ref, s, a) => {
            const m = await t.maybe(`SELECT * FROM share_members WHERE ${where} AND subject=$4`, [...key(ref), subject]);
            if (m) {
                if (s.lock === 'people' && !resealed) v.fail(400, 'share.reseal_required', 'Removing somebody from a people-locked item needs the content re-sealed for those who stay');
                if (resealed) await reseal(t, ref, s, resealed, a, [m]);
                await revoke(t, ref, s, a, m, 'removed');
            }
            return snapshot(t, ref, s);
        });
    }
    async function register(input, { owner_subject, audience = 'private', lock = 'none' }) {
        const ref = v.ref(input), a = v.subject(owner_subject); v.audience(audience); v.lock(lock);
        if (lock !== 'none' && audience === 'public') v.fail(400, 'share.lock_public', 'A locked item cannot be public');
        return db.tx(async t => {
            const made = await t.exec('INSERT INTO shares(service,kind,resource_id,owner_subject,audience,lock) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING', [...key(ref), a, audience, lock]);
            const s = await row(t, ref);
            if (!v.equal(s.owner_subject, a) || s.audience !== audience || s.lock !== lock) v.fail(409, 'share.exists', 'Sharing already registered');
            if (made) await log(t, ref, a, 'registered', { audience, lock });
            return snapshot(t, ref, s);
        });
    }
    /** The GET body: people, not bare subjects, plus the caller's own role and pending access requests. */
    async function present(viewer, ref, share) {
        const requests = await db.many(`SELECT * FROM share_access_requests WHERE ${where} AND state='pending' ORDER BY requested_at,id`, key(ref));
        const subjects = [share.owner_subject, ...(share.members || []).map(m => m.subject), ...(share.transfer ? [share.transfer.to] : []), ...requests.map(r => r.subject)];
        let people;
        try { people = await peopleOf(subjects); }
        catch { people = new Map(subjects.map(s => [personKey(s), unknownPerson(s)])); }
        const person = subject => people.get(personKey(subject)) || unknownPerson(subject);
        // The owner of a people-locked item sees each member's current fingerprint and whether the slot
        // is still for the key that person has now, so the sheet can warn before it wraps again. A read
        // that cannot reach the key directory says nothing rather than claiming every key changed.
        let keys = null;
        if (share.lock === 'people' && v.equal(viewer.subject, share.owner_subject) && (share.members || []).length) {
            try { keys = await currentKeys(share.members.map(m => m.subject)); }
            catch { keys = null; }
        }
        const member = m => {
            if (!keys) return { ...m, ...person(m.subject) };
            const found = keys.get(personKey(m.subject));
            return { ...m, ...person(m.subject), key_fingerprint: found ? found.fingerprint : null,
                fingerprint_changed: !found || found.thumbprint !== slotKey(m.key_slot) };
        };
        return { ...share,
            owner: person(share.owner_subject),
            members: (share.members || []).map(member),
            ...(share.transfer ? { transfer: { ...share.transfer, to: person(share.transfer.to) } } : {}),
            you: { subject: v.actor(viewer), role: v.equal(viewer.subject, share.owner_subject) ? 'owner' : 'staff' },
            requests: requests.map(r => ({ id: r.id, ...person(r.subject), requested_at: iso(r.requested_at) })) };
    }
    async function getWithRevision(viewer, input) {
        const ref = v.ref(input);
        const { value, etag } = await db.tx(async t => { const s = await row(t, ref); await owner(t, ref, s, viewer); return { value: await snapshot(t, ref, s), etag: `"${s.revision}"` }; });
        return { value: await present(viewer, ref, value), etag };
    }
    async function requestAccess(viewer, input) {
        const ref = v.ref(input), a = v.actor(viewer);
        return db.tx(async t => {
            const s = await row(t, ref);
            if (s.audience !== 'people') v.hidden();
            if (await access(t, ref, s, viewer, false)) v.fail(409, 'share.already_allowed', 'Access already allowed');
            const existing = await t.maybe(`SELECT * FROM share_access_requests WHERE ${where} AND subject=$4 AND state='pending'`, [...key(ref), a]);
            const request = existing || await t.one(`INSERT INTO share_access_requests VALUES ($1,$2,$3,$4,$5,$6,'pending') RETURNING *`, [randomUUID(), ...key(ref), a, timestamp()]);
            if (!existing) {
                await log(t, ref, a, 'access.requested');
                await notice(t, ref, 'share.access_requested', s.owner_subject, a, { request_id: request.id });
            }
            return { id: request.id, subject: request.subject, requested_at: iso(request.requested_at), state: request.state };
        });
    }
    async function dismiss(viewer, input, requestId) {
        const ref = v.ref(input); v.uuid(requestId);
        return mutate(viewer, ref, async (t, ref, s, actor) => {
            // Dismissing a request is the owner's call, not a staff moderation action.
            if (!v.equal(actor, s.owner_subject)) v.hidden();
            const request = await t.maybe(`SELECT * FROM share_access_requests WHERE ${where} AND id=$4`, [...key(ref), requestId]);
            if (!request || request.state !== 'pending') v.hidden();
            await t.exec(`UPDATE share_access_requests SET state='dismissed' WHERE id=$1`, [request.id]);
            await log(t, ref, actor, 'access.dismissed', { request_id: request.id, subject: request.subject });
            return snapshot(t, ref, s);
        });
    }
    async function transfer(viewer, input, { to, keep_access = false, key_slot } = {}) {
        const ref = v.ref(input); if (typeof keep_access !== 'boolean') v.invalid();
        const slot = key_slot === undefined ? null : v.keySlot(key_slot);
        await authorize(viewer, ref);
        const lock = await storedLock(ref);
        let target = to;
        if (to && typeof to === 'object' && !Object.hasOwn(to, 'type')) {
            if (Object.hasOwn(to, 'subject') === Object.hasOwn(to, 'name')) v.invalid();
            target = Object.hasOwn(to, 'subject') ? to.subject : to.name;
        }
        const recipient = await resolve(viewer, target);
        // The new owner must be able to open it: their slot comes with the offer, checked against their key now.
        if (lock === 'people') {
            if (!slot) v.fail(400, 'share.slot_required', 'A transfer of a people-locked item needs the recipient\'s key slot');
            await checkSlot(recipient, slot);
        } else if (slot) v.fail(400, 'share.key_slot_unexpected', 'Only a people-locked item carries key slots');
        return mutate(viewer, ref, async (t, ref, s, a) => {
            // Staff may moderate, but cannot give somebody else's ownership away.
            if (!v.equal(a, s.owner_subject)) v.hidden();
            if (v.equal(recipient, s.owner_subject)) v.invalid();
            if (await pending(t, ref)) v.fail(409, 'share.transfer_pending', 'A transfer is already pending');
            const tr = await t.one(`INSERT INTO share_transfers(id,service,kind,resource_id,from_subject,to_subject,keep_access,requested_at,expires_at,state,key_slot) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10) RETURNING *`,
                [randomUUID(), ...key(ref), s.owner_subject, recipient, keep_access, timestamp(), iso(now() + WEEK), slot]);
            const result = transferShape(tr);
            await log(t, ref, a, 'transfer.requested', { transfer_id: tr.id, from: tr.from_subject, to: recipient, keep_access });
            await event(t, ref, s, a, 'share.transfer.requested', recipient, { transfer: result });
            await notice(t, ref, 'share.transfer.requested', recipient, a, { transfer_id: tr.id });
            return result;
        });
    }
    async function answer(viewer, input, transferId, action) {
        const ref = v.ref(input), a = v.actor(viewer); v.uuid(transferId);
        return db.tx(async t => {
            const s = await row(t, ref);
            const tr = await t.maybe(`SELECT * FROM share_transfers WHERE ${where} AND id=$4`, [...key(ref), transferId]);
            if (!tr || (action === 'cancelled' ? !v.equal(a, s.owner_subject) : !v.equal(a, tr.to_subject))) v.hidden();
            if (tr.state !== 'pending' || Date.parse(tr.expires_at) <= now() || !v.equal(s.owner_subject, tr.from_subject)) {
                v.fail(409, 'share.transfer_inactive', 'Transfer is no longer pending');
            }
            await expire(t, ref, s);
            await t.exec('UPDATE share_transfers SET state=$2 WHERE id=$1', [tr.id, action]); tr.state = action;
            if (action === 'accepted') {
                if (tr.keep_access) {
                    const remaining = (await members(t, ref)).filter(m => !v.equal(m.subject, a) && !v.equal(m.subject, tr.from_subject));
                    if (remaining.length >= 100) v.fail(409, 'share.member_limit', 'Remove a member before retaining the former owner');
                }
                const from = s.owner_subject;
                await t.exec(`DELETE FROM share_members WHERE ${where} AND subject IN ($4,$5)`, [...key(ref), from, a]);
                await t.exec(`UPDATE shares SET owner_subject=$4 WHERE ${where}`, [...key(ref), a]); s.owner_subject = a;
                if (onOwnerChange) await onOwnerChange(ref, from, a, t);
                await log(t, ref, a, 'ownership.outgoing', { transfer_id: tr.id, from, to: a });
                await log(t, ref, a, 'ownership.incoming', { transfer_id: tr.id, from, to: a });
                if (tr.keep_access) {
                    if (s.audience === 'private') await changeAudience(t, ref, s, a, 'people');
                    // A people-locked item leaves the former owner without a slot until the new owner wraps
                    // for them: the fresh content key is not theirs to hold.
                    await grant(t, ref, s, a, { subject: from, role: 'viewer', expires_at: null }, true);
                } else await event(t, ref, s, a, 'share.revoked', from, { reason: 'ownership_changed', transfer_id: tr.id });
            }
            await log(t, ref, a, `transfer.${action}`, { transfer_id: tr.id, from: tr.from_subject, to: tr.to_subject });
            const result = transferShape(tr);
            if (action === 'cancelled') await event(t, ref, s, a, 'share.revoked', tr.to_subject, { reason: 'transfer_cancelled', transfer_id: tr.id });
            else await event(t, ref, s, a, `share.transfer.${action}`, tr.to_subject, { transfer: result });
            // The owner hears an answer (including expiry); the recipient hears a cancellation. Never both.
            await notice(t, ref, 'share.transfer.answered', action === 'cancelled' ? tr.to_subject : tr.from_subject, a, { transfer_id: tr.id, state: action });
            await bump(t, ref);
            return result;
        });
    }
    async function expireMembers({ limit = 100 } = {}) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) v.invalid();
        const refs = await db.many(`SELECT service,kind,resource_id AS id FROM share_members WHERE expires_at<=$1
            UNION SELECT service,kind,resource_id AS id FROM share_transfers WHERE state='pending' AND expires_at<=$1 LIMIT $2`, [timestamp(), limit]);
        for (const ref of refs) await db.tx(async t => { const s = await row(t, ref); await expire(t, ref, s); });
        return refs.length;
    }
    async function sharedWithMe(viewer, { service, limit = 50, cursor } = {}) {
        const a = v.actor(viewer);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) v.invalid();
        let after = ['', '', ''];
        if (cursor) {
            try { after = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { v.invalid(); }
            if (!Array.isArray(after) || after.length !== 3 || after.some(x => typeof x !== 'string' || x.length > 200)) v.invalid();
        }
        // One SQL snapshot: no membership checked in one state and returned in another.
        const rows = await db.many(`SELECT s.*,m.role,m.added_at,tr.id AS transfer_id,tr.from_subject,tr.to_subject,tr.keep_access,tr.requested_at,tr.expires_at,tr.state
            FROM shares s LEFT JOIN share_members m ON m.service=s.service AND m.kind=s.kind AND m.resource_id=s.resource_id
                AND m.subject=$1 AND (m.expires_at IS NULL OR m.expires_at>$2)
            LEFT JOIN share_transfers tr ON tr.service=s.service AND tr.kind=s.kind AND tr.resource_id=s.resource_id
                AND tr.to_subject=$1 AND tr.state='pending' AND tr.expires_at>$2
            WHERE s.owner_subject<>$1 AND ($3::text IS NULL OR s.service=$3)
                AND ((s.audience='people' AND m.subject IS NOT NULL) OR tr.id IS NOT NULL)
                AND (s.service,s.kind,s.resource_id)>($4,$5,$6)
            ORDER BY s.service,s.kind,s.resource_id LIMIT $7`, [a, timestamp(), service || null, ...after, limit + 1]);
        const page = rows.slice(0, limit);
        return { items: page.map(s => ({ ref: { service: s.service, kind: s.kind, id: s.resource_id }, owner_subject: s.owner_subject,
            audience: s.audience, role: s.audience === 'people' && s.role ? s.role : 'viewer', shared_at: iso(s.added_at || s.requested_at),
            ...(s.transfer_id ? { transfer: transferShape({ ...s, id: s.transfer_id }) } : {}) })),
        next_cursor: rows.length > limit ? Buffer.from(JSON.stringify([page.at(-1).service, page.at(-1).kind, page.at(-1).resource_id])).toString('base64url') : null };
    }
    async function flush({ limit = 100 } = {}) {
        if (db.inTransaction()) throw new TypeError('Flush sharing deliveries outside an ambient transaction');
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) v.invalid();
        let sent = 0;
        for (; sent < limit; sent++) {
            const delivered = await db.tx(async t => {
                const d = await t.maybe('SELECT * FROM share_deliveries WHERE delivered_at IS NULL ORDER BY sequence LIMIT 1 FOR UPDATE');
                if (!d) return false;
                const { delivery_id, ...body } = d.body;
                if (d.channel === 'event') await events.publish(body);
                else await notify({ ...body, delivery_id });
                await t.exec('UPDATE share_deliveries SET delivered_at=$2 WHERE id=$1', [d.id, timestamp()]);
                return true;
            }, { retries: 0 });
            if (!delivered) break;
        }
        return sent;
    }
    const api = { register, migrate: () => migrateShares(db), canView: (viewer, ref) => check(viewer, ref, false), canEdit: (viewer, ref) => check(viewer, ref, true),
        get: async (viewer, ref) => (await getWithRevision(viewer, ref)).value, getWithRevision, present, lookup, update,
        setAudience: (viewer, ref, audience) => update(viewer, ref, { audience }), addMembers, removeMember, requestAccess, dismiss, transfer,
        accept: (viewer, ref, id) => answer(viewer, ref, id, 'accepted'), decline: (viewer, ref, id) => answer(viewer, ref, id, 'declined'),
        cancel: (viewer, ref, id) => answer(viewer, ref, id, 'cancelled'), expireMembers, sharedWithMe, flush };
    api.router = options => require('./router').router(api, options);
    return api;
}
module.exports = { createShares };
