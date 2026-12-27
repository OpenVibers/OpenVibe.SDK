# Handled event receipt retention

A service using `createServiceOutbox` already prunes its sent outbox at the
one-minute-after-start and six-hour timer. That same timer now independently
prunes the standard `idempotency_receipts` inbox. The existing
`pruneAfterMs`/manual `prune()` API still describes sent rows.
`receiptPruneAfterMs` can keep receipts longer, or be `false` to keep them
forever. `pruneReceipts()` is available for an explicit sweep. No cleanup is
scheduled on test or restore-drill starts, no receipt cleanup runs in a drill,
and OpenVibe.Events retains its own receipt policy.

## Why 400 days?

At Events main `da9b033b`, `server/config.js:266` defaults replay retention
to 365 days after receipt. `server/api/subscriptions.js:35–44` allows 20
attempts with 24-hour backoffs (also repeated by `server/worker.js:120`):
at most 19 days of ordinary retry waits after the last replay. Keep 365 +
19 + 16 days of margin = 400 days, covering delivery processing/boundaries too.
The default global eight-attempt schedule is shorter. A service participating
in deliberately extended replay, restored/held archives, or a longer
configured retry policy must set a longer retention or `false`; the
SDK does not discover or change those policies. See the cutoff and
`hold_until` semantics in Events `server/store.js:1032–1081`.
This will not clear receipts merely because they predate a recent deployment;
they have to be past the actual safe retention window.

Each pass fixes one cutoff strictly earlier than the current time minus the
retention. New receipts use the database's clock with a monotonic-anchored
process time as a conservative floor; the deletion cutoff uses the earlier
of those clocks. This keeps an in-process forward or backward wall-clock
jump from expiring a fresh receipt. An explicitly injected inbox clock remains
a deterministic fixture facility. As with the rest of the event retention
policy, the database or a stable process startup clock must accurately
represent time across restarts. Historical receipts stamped with a wrong
clock cannot be retroactively dated; if the clocks/retention are uncertain,
keep receipts indefinitely until corrected.

## Bounded rollout

The index is `idempotency_receipts_processed_at (processed_at)`. New inbox
schemas include it; the SDK's existing owner migration path installs it on
legacy inbox tables if needed, using `CREATE INDEX CONCURRENTLY` on PostgreSQL
and a regular index on embedded PGlite. The owner migration lock prevents two
simultaneous builders, old migration checksums are unchanged, and serving
roles remain DML-only. Events' existing migrations are not changed. If a
build fails or an invalid index remains, cleanup waits rather than scanning
the receipt table every six hours. The owner can repair the invalid index or
add the same concurrent age index using a versioned service migration.

Every delete chooses at most 2,000 expired rows, skips rows locked by a
second cleaner or handler, commits separately, and pauses 100 ms before
the next full batch. No transaction spans the pause. At most 2,500 batches
run in one pass and a shorter result leaves any concurrently locked rows
for the next pass. A stop waits only for the current bounded batch/pause
before closing the database. A fully expired 5,000,000-row table needs
2,500 full delete statements and 2,499 pauses (~250 seconds), plus a later
idle probe (and the small index/clock lookups). Partial or concurrent passes
will continue at a later scheduled sweep.

## Synthetic measurements

`node test/receipt-prune.test.js` runs the embedded boundary, clock, schedule,
owner-index and cleanup cases. With the SDK's local PostgreSQL fixture
environment it also runs a 200,000-receipt test with two true independent
child processes for the concurrent case. No live DB, account, event,
delivery or provider was used.

Observed on isolated native PostgreSQL 18.7 on a shared test computer
(local loopback, normal SQL statements, fsync/synchronous_commit off):
100 full deletes of 2,000 expired receipts and one empty delete, median
12.15 ms, p95 60.02 ms, max 184.51 ms per statement as observed by the
client, and shortest inter-statement pause 99.43 ms. Both independent
cleaners finished without errors, 100,000 rows each, all and only the old
rows removed. The two clocks were deliberately moved backward and forward
and the fresh, boundary and still-deduplicated receipts remained.
These are synthetic test measurements, not a promise about production I/O.
At the 200,000-row measured median, the 2,500 full statements would spend
about 30 seconds in SQL plus ~250 seconds sleeping; use the actual service's
workload to estimate its first sweep.

For an optional filled 5-million-row native PostgreSQL sample:
`node test/receipt-prune.test.js --receipt-benchmark` under the same
disposable fixture environment seeds the corpus in bounded commits, verifies
the query plan selects the age index, measures ten actual first batches,
and stops the sweep without finishing the full 2,500-batch pass.

The actual five-million-row sample on that same PostgreSQL 18.7 instance
selected the `idempotency_receipts_processed_at` index beneath Limit/LockRows
and a nested-loop/Tid Scan for the delete (not a corpus scan). Ten measured
2,000-row statements took 9.79, 8.69, 11.34, 12.24, 16.73, 7.23, 9.36, 9.46,
27.22, and 9.66 ms. Median 9.73 ms, range 7.23–27.22 ms; 20,000 deleted and
4,980,000 left. If that median persisted over all 2,500 statements, SQL
would take about 24 seconds plus the 250 seconds of deliberate pacing.
The first ten batches are measured; the remaining batches and production
latency are explicitly estimates.
