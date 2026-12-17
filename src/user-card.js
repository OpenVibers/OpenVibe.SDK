'use strict';
const { displayUsername, normalizeUsername } = require('./usernames');
/** One public Network aggregate. Hidden/unavailable fields stay absent; no credentials are needed. */
function createUserCardClient(client, { baseUrl } = {}) {
    if (!client || typeof client.json !== 'function') throw new TypeError('createUserCardClient: pass an SDK core client');
    return {
        get(username, { signal } = {}) {
            if (!normalizeUsername(username)) throw new TypeError('invalid username');
            return client.json({ service: 'network', audience: 'openvibe.network', baseUrl,
                path: `/api/v1/people/${encodeURIComponent(username)}/card`, signal, auth: false, credentials: 'omit' }).then(card =>
                card && card.display_name !== undefined ? { ...card, display_name: displayUsername(card.username, card.display_name) } : card);
        },
    };
}
module.exports = { createUserCardClient };
