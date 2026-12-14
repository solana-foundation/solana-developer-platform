# Timestamp rollout checklist

Merge **one release at a time**. The parent must be deployed before the next
PR merges. Retarget the next PR to `main` and recheck CI after its parent
lands. A stack of green PRs does not prove that the databases are ready.

1. **#3200.** Deploy `0285` and the native expiry writer after #3199.
   Check that a new request stores matching deadlines in both columns.
2. **#3207.** Deploy the explicit projections. Confirm API, cron and all jobs
   use them in each environment. Drain older revisions. Keep an image with
   explicit projections available for rollback.
3. **#3208.** Apply `0286` through `0302` and verify all 17 migrations.
   Follow the [expansion checks](#deploy-and-backfill-the-279-other-timestamps).
   Stop if the previous image cannot run against the expanded schema.
4. **#3209.** Only merge after the [expiry checks](#required-before-merging-3209)
   pass everywhere. Finish or cancel queued expiry maintenance runs first.
   Apply `0303` and `0304`. Smoke test creation, late settlement and the
   sponsorship cutoff on stage before approving production.
5. **Remove expiry text last.** Keep the mirror through the rollback window.
   Follow the [removal gate](#before-dropping-expiry-text).

Use the [normal release workflow](release-operations.md#schema-compatibility).
Require green stage smoke and an independent reviewer for **Apply pending
migrations to prod**. Check beta's separate deploy even when production is
green. Copy this table into the release record. Fill in the applicable
evidence for every database before advancing.

| Database   | Serving and rollback SHAs | Migration and smoke runs | Expiry check run, pending, mismatched |
| ---------- | ------------------------- | ------------------------ | ------------------------------------- |
| Dev        |                           |                          |                                       |
| Stage      |                           |                          |                                       |
| Beta       |                           |                          |                                       |
| Production |                           |                          |                                       |

## Required before merging #3209

Run the [Payment Request expiry check](../decisions/0014-timestamp-storage.md#backfill-payment-request-expiry)
while the previous workflow still exists. **The general table check excludes
expiry.** The other 279 columns can be backfilled independently.

1. For stage, set `release_sha` to the full serving commit on `/health/ready`.
   Dispatch **Back office operations** on `main` with `target=stage`,
   `action=payment-expiry-check` and that SHA. Leave `timestamp_table` blank.
2. On any mismatch, invalid value or missing report, stop. For pending rows
   with zero mismatches, dispatch `payment-expiry-backfill` with the same
   target and SHA. Repeat for remaining unlocked batches. Run the check
   again and record both zero counts.
3. Repeat with `target=prod` and the production serving SHA. Every dispatch
   requires its own approval. Never rerun an approved production job.
4. Dev and beta have separate databases and no target in this workflow.
   Their environment owners must verify both counts using an approved
   execution of the same serving image. Run `node backoffice-ops.js
   payment-request-expiry check` with the system identity. Use
   `payment-request-expiry backfill` if needed and check again. Hold #3209
   if either environment lacks an approved path or a verified result.

## Before dropping expiry text

- Record that every serving and rollback image uses only `expires_at_ts`,
  including cron and back-office jobs. Confirm the restore point and follow
  the [breaking migration gate](release-operations.md#schema-compatibility).
- Run this read-only check with an approved identity that sees all tenants.
  Require zero in every environment. Reconcile any nonzero sub-millisecond
  digits before merging. The drop discards the original spelling.

```sql
SELECT count(*) AS would_lose_precision
FROM payment_requests
WHERE expires_at COLLATE "C" ~ '[.][0-9]{3}0*[1-9]';
```

- Rehearse `0305` through `0307` on stage. Confirm the native expiry index
  is valid, an unbounded request stays open, an expired request cannot be
  sponsored, and late settlement still runs. Require the previous native
  image to pass these checks against the new schema.
- Production must serve the commit preceding the cleanup. Verify its
  canary and repeat the checks after approval. **Quick rollback cannot
  cross the drop.** Keep incompatible images out of rotation and use a
  forward fix if verification fails.

## Deploy and backfill the 279 other timestamps

1. Verify the serving and rollback images as above. Stop if a previous
   wildcard reader can still run.
2. Deploy shared helper `0286` and module migrations `0287` through `0302`.
   Each module creates its functions, then requests all its table locks
   with `NOWAIT`. A busy table rolls back the module. The runner retries
   four times. Schedule a quiet window if traffic prevents progress.
   The locks cover only metadata changes and commit. Nullable columns have
   no default. Triggers mirror writes, leaving old strings authoritative.
   No table is backfilled by the schema migration.
   Watch lock waits, write latency, error rates and replication lag. Stop
   on a regression. If a migration fails, leave committed mirrors in place,
   fix the failure and resume with the normal migration runner.
3. Smoke test a new write, an update and a retry. Verify payment expiry,
   credential deadlines, Earn reservations, audit verification and the
   recurring payment version check. Use the previous explicit-projection
   image for an application rollback. Do not remove columns on rollback.
4. Run maintenance after the target serves the reviewed release. Start on
   stage with `admin_alert_cursors`. Verify cursor progress is uninterrupted.
   Use [the registry](../../apps/sdp-api/src/db/timestamp-mirrors.ts) from
   that release for the remaining tables. Run one table at a time. Repeat
   on production only after stage passes and the production canary is green.

### Verify and backfill one table

Use **Back office operations** on `main` for stage and production. Set
`release_sha` to the full commit on the target's `/health/ready`. Require zero
Cloud Run retries. The workflow checks the image digest, serving commit and
release evidence. Every production run needs fresh `release-production`
approval, including a retry after partial progress.

```bash
gh workflow run backoffice-mainnet-access.yml --ref main \
  -f target=stage -f action=timestamp-check \
  -f timestamp_table=admin_alert_cursors -f release_sha="$release_sha"
```

- Counts are rows. Read the execution logs if the summary omits them. Missing
  results, timeouts or a nonzero `mismatched` count block cutover. Reconcile
  unreadable, out-of-range or conflicting timestamps with their source.
  Never replace an unknown deadline with the current time or an open end.
- With zero mismatches and positive `pending`, dispatch the same command with
  `action=timestamp-backfill`. It checks the table before and after writes.
  It skips locks and commits up to 50 batches of 500 rows, starting no new
  batch after 60 seconds. A batch that changes any other field rolls back.
- Both actions report failure if rows remain. If only `pending` remains,
  wait for locks to clear and dispatch another backfill. If progress stalls,
  stop and inspect the failing constraint, trigger or query plan. Never
  disable guards to force progress. Require a final check with both counts
  zero before moving readers.
- The workflow cannot target dev or beta. Have the environment owner run
  the reviewed image's `node backoffice-ops.js timestamp-mirrors check TABLE`
  and, if needed, `backfill TABLE` under the approved runtime identity for
  that database. Require the same controls and counts. If there is no
  approved execution path, hold the dependent cutover.

### What remains after a clean check

These mirrors cover 279 columns on 95 tables. Payment Request expiry keeps
its separate check. Preserve the sealed audit ledger, append-only sponsorship
policy history and runner-owned migration metadata. Do not rewrite any of
those three histories through the table job.

A clean check only proves equality at that point. For each group, build native
indexes concurrently, move constraints and dependent views, then test both
old and new writers. Review API keys, invitations, retention and custody
deadlines first. Move Earn, payment and worker claims with their indexes.
Move feed ordering and cursor predicates together. Keep the existing recurring
payment version token byte-exact until a separate version is deployed.
Preserve signed bytes and reconcile precision beyond milliseconds before
dropping a source. Verify plans as the runtime role. Only retire columns in a
later migration-only release once serving and rollback images no longer use
them. Remove the corresponding registry and inventory entries at retirement.
