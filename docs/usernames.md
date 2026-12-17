# One Network username, many projections

Use `openvibe-sdk/usernames` from the browser or Node. Network alone decides eligibility
and ownership. Never use availability, previous URLs, display labels or a JWT username to
authorize, transfer or identify data. Use `subject_id` or the existing immutable local account
linked to it. A spelling-only edit sends `username` with the preferred case, not an unrelated
`display_name`. Legacy display metadata is limited to the same ASCII username by the SDK.

```js
const { createUsernameClient, normalizeUsername, profilePath } = require('openvibe-sdk/usernames');
const names = createUsernameClient(core); // Network user session or personal token
const me = await names.status();
const requested = 'River';
const canonical = normalizeUsername(requested, me.policy);
if (!canonical) throw new Error('Invalid spelling');
const change = { subject_id: me.subject_id, identity_version: me.identity_version,
    idempotency_key: crypto.randomUUID(), username: requested };
if (canonical !== me.username) {
    // Show the current policy and consequences first. Only confirm with a human decision.
    if (!await confirmRename(me, requested)) return;
    change.confirm = true;
}
const updated = await names.change(change);
const durableLink = profilePath({ subject_id: updated.subject_id });
```

Read `policy()` anonymously for the permitted bounds. A registered account may have an
older spelling that is no longer available to new users. Call `availability(requested,
{ signal })` after debouncing; ignore stale results. No success there guarantees a write.
The UI can skip availability on no-op and case-only edits. `recover({subject_id,
identity_version, idempotency_key, confirm:true})` takes no target; Network checks its
private history and preserves the original cooldown. Display absolute UTC deadlines in
the user's time zone. Reauthenticate if required, then reread status. Never silently
confirm a different account, version or name. Preserve the exact intent and key on a
retry after a timeout. No key should be shared by two intents.

`resolve(name)` is anonymous, returns only the current resolution or null on HTTP 404,
and never supplies an alias as a login name. Do not positively or negatively cache this
mapping. A previous handle can expire or be reassigned. Persist structured references
at creation by verified subject. Link with `profilePath({subject_id})`; only use
`profilePath({username})` for the current canonical URL, not for historical content.
Do not invent a subject from plain text. For DMs use `chat.dms.createForSubjects(ids)`.
Friend calls accept a valid current username or user subject and now reject malformed
selectors locally instead of sending an invalid encoded path. Old clients must not fall
back to name-based writes when a subject-aware service is not yet deployed.

## Server-only subscribers

`openvibe-sdk/identity` exposes `createUsernameConsumer`. Subscribe a **first-party**
service to `network.username.changed` using Events' ordinary signed delivery. The
service owns its projection and existing lifecycle, not a second username registry.
Use this only if a projection is necessary. Authorization must remain subject-based
during outages. Before enabling, add a nonnegative `identity_version` column (zero
for an uninitialized live projection), ensure a unique/immutable subject index,
and include `consumer.schema()` in a reviewed migration if the existing inbox is
not already installed. The SQL below illustrates the adapter, not a new account table.

```js
const { createUsernameConsumer } = require('openvibe-sdk/identity');
const consumer = createUsernameConsumer({
    db, consumer: 'example.username.v1',
    readForUpdate: (t, id) => t.maybe(
        'SELECT subject_id, identity_version FROM people WHERE subject_id=$1 AND NOT deleted FOR UPDATE', [id]),
    async save(t, s) {
        const n = await t.exec(
            'UPDATE people SET username=$1, display_name=$2, identity_version=$3 WHERE subject_id=$4',
            [s.username, s.display_name, s.identity_version, s.subject_id]);
        await queueRefresh(t, s.subject_id, s.identity_version); // your durable index/cache outbox
        return n;
    },
});
await consumer.deliver(rawBody, headers, subscriptionSecret);
```

Verify the signed, unmodified raw bytes before acknowledging. Respond successfully only
after the promise resolves (including duplicate, stale or missing local row); reject invalid
signatures and let temporary failures retry. Do not log raw bodies, secrets, history or
availability queries. The inbox receipt, version check, update and refresh enqueue share
one transaction. The adapter must exclude deleted rows. Run delayed cache/search work
idempotently by subject and generation; do not overwrite newer rows. Never order by
profile_revision or modify a service's active login mapping in this callback.

Reconcile with `consumer.reconcile(identity, subjectIds)` using a trusted service
`createIdentityClient` on pages of at most 500 distinct registered subjects. Use an index
cursor, not an unbounded history join. Track failures, lag, version discrepancies and
absent rows. Missing/banned subjects are not inserted or treated as deletion instructions.
Existing account lifecycle code must still purge tombstones and seed restorations. A
consumer with only pre-versioned answers must wait for the Network upgrade. Roll out
the new resolver and Chat subject routes before enabling writes. Library publication
alone does not subscribe or migrate any host.
