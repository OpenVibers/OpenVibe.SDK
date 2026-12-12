'use strict';
/**
 * openvibe-sdk/confirmations: one-time confirmations on the person's OpenVibe account (OpenVibe.Network, 12-12; the
 * browser side is openvibe-shared's ov-gate.js). "Are you 18 or older?", "Flashing lights ahead", or a kind of your
 * own ('quest.rules'): asked once, kept on the account, so one answer counts on every site and device.
 *
 *   person   GET    /api/v1/me/confirmations           every kind confirmed: { confirmations: { <kind>: { confirmed_at, version } } }
 *            PUT    /api/v1/me/confirmations/:kind     confirm one (18+ is the account's own flag; not for anonymous accounts)
 *            DELETE /api/v1/me/confirmations/:kind     withdraw it
 *
 * A kind is lower-case letters, digits and dashes, optionally one dot part (quest.rules). The person's own token.
 * Browser-safe.
 *
 *   const c = createConfirmationsClient(client);
 *   if (!(await c.has('flashing'))) { … ask … ; await c.confirm('flashing', { site: 'openvibe.video' }); }
 */
const KIND_RE = /^[a-z][a-z0-9-]{1,31}(\.[a-z0-9-]{1,40})?$/;
function kindOf(kind) {
    const k = String(kind == null ? '' : kind).trim().toLowerCase();
    if (!KIND_RE.test(k)) throw new TypeError('confirmations: a kind is lower-case letters, digits and dashes, optionally one dot part (quest.rules)');
    return encodeURIComponent(k);
}

function createConfirmationsClient(client, { baseUrl } = {}) {
    const call = (opts) => client.json({ service: 'network', baseUrl, audience: 'openvibe.network', ...opts });
    const api = {
        /** Every kind the person confirmed: { <kind>: { confirmed_at, version } }. */
        list: async () => ((await call({ path: '/api/v1/me/confirmations' })) || {}).confirmations || {},
        /** Whether the person confirmed this kind (at least this version). */
        has: async (kind, { version = 1 } = {}) => {
            const k = decodeURIComponent(kindOf(kind));
            const c = (await api.list())[k];
            return !!(c && (Number(c.version) || 1) >= version);
        },
        /** Record a confirmation: { kind, confirmed: true, confirmed_at }. site: where it was asked; version: of the question. */
        confirm: (kind, { site, version } = {}) => call({ method: 'PUT', path: `/api/v1/me/confirmations/${kindOf(kind)}`,
            json: { confirm: true, ...(site ? { site: String(site) } : {}), ...(version ? { version: Number(version) } : {}) } }),
        /** Withdraw it: { kind, confirmed: false }. */
        withdraw: (kind) => call({ method: 'DELETE', path: `/api/v1/me/confirmations/${kindOf(kind)}` }),
    };
    return api;
}

module.exports = { createConfirmationsClient, KIND_RE };
