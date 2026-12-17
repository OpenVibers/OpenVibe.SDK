'use strict';
/** Server-only adapter for services that already maintain denormalized registered-user rows.
 * No username-to-owner map here. Bind to the service's existing subject column, never a handle.
 */
const { createPgInbox } = require('./outbox');
const { parseDelivery } = require('./events');
const { normalizeUsername } = require('./usernames');

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const KINDS = new Set(['rename', 'capitalization', 'recovery', 'protection', 'reservation_expired']);
function snapshot(subject_id, p) {
    if (typeof subject_id !== 'string' || !USER.test(subject_id) ||
        !p.username || normalizeUsername(p.username) !== p.username || normalizeUsername(p.display_name) !== p.username ||
        !Number.isSafeInteger(p.identity_version) || p.identity_version < 1) {
        throw new TypeError('invalid Network username snapshot');
    }
    const { username, display_name, identity_version } = p;
    return { subject_id, username, display_name, identity_version };
}
function fromEvent(event) {
    const p = event.payload;
    if (event.source !== 'network' || event.event_type !== 'network.username.changed' ||
        event.version !== 1 || event.visibility !== 'internal' ||
        typeof event.event_id !== 'string' || !/^evt_[0-9A-HJKMNP-TV-Z]{26}$/.test(event.event_id) ||
        !p || Object.keys(p).length !== 5 || !KINDS.has(p.kind) || event.subject?.type !== 'user' ||
        event.subject.id !== p.subject_id || event.subject.revision !== p.identity_version) {
        throw new TypeError('invalid Network username event');
    }
    return snapshot(p.subject_id, p);
}

/**
 * readForUpdate(t, subjectId) must lock the LIVE projection row (FOR UPDATE). A missing row
 * is not an invitation to create a user. save(t, snapshot) returns the updated row count;
 * persist index/cache outbox work with t, not an external side effect before commit.
 */
function createUsernameConsumer({ db, consumer, readForUpdate, save, inboxTable } = {}) {
    if (typeof consumer !== 'string' || !consumer.trim() || typeof readForUpdate !== 'function' || typeof save !== 'function') {
        throw new TypeError('consumer, readForUpdate and save are required');
    }
    const inbox = createPgInbox(db, { table: inboxTable });
    async function apply(t, incoming) {
        const current = await readForUpdate(t, incoming.subject_id);
        if (current === null) return 'absent';
        if (!current || current.subject_id !== incoming.subject_id || !Number.isSafeInteger(current.identity_version) ||
            current.identity_version < 0) throw new TypeError('invalid locked identity row');
        if (current.identity_version >= incoming.identity_version) return 'stale';
        if (await save(t, incoming) !== 1) throw new Error('expected exactly one identity projection update');
        return 'applied';
    }
    return {
        schema: () => inbox.schema(),
        async deliver(raw, headers, secret) {
            if (typeof secret !== 'string' || !secret) throw new TypeError('missing Events delivery secret');
            const delivery = parseDelivery(raw, headers, secret, { requireV2: true });
            if (!delivery) throw new TypeError('unverified Events delivery');
            const incoming = fromEvent(delivery.event);
            const receipt = await inbox.once(consumer, delivery.event.event_id, t => apply(t, incoming));
            return receipt.duplicate ? 'duplicate' : receipt.result;
        },
        /** Feed one bounded page from an authenticated internal IdentityClient. A missing subject
         * is not proof of deletion; the existing lifecycle handler owns tombstones/restoration. */
        async reconcile(identity, subjectIds) {
            if (!Array.isArray(subjectIds) || subjectIds.length > 500 ||
                !subjectIds.every(id => typeof id === 'string' && USER.test(id))) throw new TypeError('expected at most 500 user subject IDs');
            const ids = [...new Set(subjectIds)];
            const rows = await identity.resolveBatch({ subjectIds: ids });
            const result = {};
            for (const id of ids) {
                const p = rows[id];
                if (p === null || p?.banned) { result[id] = 'absent'; continue; }
                if (p?.subject?.type !== 'user' || p.subject.id !== id) throw new TypeError('Network subject mismatch');
                const incoming = snapshot(id, p);
                result[id] = await db.tx(t => apply(t, incoming));
            }
            return result;
        },
    };
}

module.exports = { createUsernameConsumer };
