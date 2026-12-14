# ADR 0014: Canonical timestamp storage and rollout

- **Status** Proposed rollout
- **Date** 2026-12-09
- **Related** [DES-16](https://linear.app/solana-fndn/issue/DES-16/standardize-timestamp-handling-across-the-sdp-platform)

## Decision

New PostgreSQL instants use `timestamptz`. The API emits RFC 3339 UTC with
milliseconds and requires explicit offsets on instant inputs. The dashboard
formats dates in the viewer's locale and time zone. Browser storage and Redis
use explicit Unix-millisecond fields for application timestamps. The
[timestamp rules](../contributing/code-standards.md#timestamps) cover dates,
protocol units, and values that must retain their original encoding.

## Stage 1. Prepare compatible readers and writers

Canonicalize new writes to legacy text columns. Deploy explicit `SELECT` and
`RETURNING` projections before adding typed columns. Keep comparisons correct
for mixed historical values through the rollout. The previous API and cron
revisions may still be serving when migrations run.

The previous Payment Requests API accepts `2027-01-02T03:04:05Z` and writes it
without milliseconds. A format `CHECK ... NOT VALID` still applies to new
writes and would reject that value. Wait for old writers to retire before
enforcing the format. Helius Rings could enforce fixed-width UTC text at
creation because its table started empty.

### Release checklist

1. Let the stage pipeline apply `0267_timestamp_helpers.sql` and deploy API
   and cron. Rehearse the previous revisions against the migrated schema.
   Check that an offset-bearing Payment Request expiry returns UTC with
   milliseconds, that existing requests expire at the right instant, and that
   audit verification still passes on existing rows. In the new dashboard,
   check local time display and retry a test transfer and payout to confirm
   each reuses its original request.
2. Before approving production, reconcile transfers, payouts, and Earn requests
   with unknown outcomes against existing records. Ask staff to close old
   dashboard tabs and pause new dashboard money movement until cutover is
   verified. The dashboard starts with fresh retry keys and payout references,
   so resolve the old dashboard's outstanding attempts first.
3. Use **Apply pending migrations to prod** after the stage smoke passes.
   Verify API and cron run the approved SHA and the production canary passes
   before the dashboard promotes that SHA. Confirm the dashboard promotion,
   then reopen it before resuming dashboard money movement. The
   [release workflow](../ops/release-operations.md#deployment-model) owns
   promotion and the dashboard gate.
4. If a gate fails, keep dashboard money movement paused and follow the
   [rollback runbook](../ops/release-operations.md#production-rollback).
   Migration `0267` supports the previous API and cron. If the new dashboard
   already served traffic, reconcile any uncertain attempts before resuming
   money movement on either version.

## Stage 2. Migrate and retire the read-time conversion

Start a separate rollout only once the canonical writers serve everywhere.
Verify this for the API, cron, and any jobs that write a target column. Keep
the previous revision usable until the agreed rollback window closes.

- Review each batch for malformed values, exact-match update guards, pagination
  cursors, and hash inputs. Reconcile malformed values before cutting readers
  over. Preserve original audit ledger strings and page by ledger sequence.
  Use a typed projection when an audit query needs to compare instants.
- Prefer a native column when the existing text can be retired. Mirror writes
  from both revisions, backfill in bounded batches, verify instant equality,
  and build the supporting index concurrently. Switch readers to the native
  column once the backfill is complete.
- Where a column needs to remain text for an interim release, canonicalize
  verified mutable values to `YYYY-MM-DDTHH:MM:SS.sssZ` in a separate
  migration-only change. Add the format check as `NOT VALID` after old writers
  retire. Validate it before replacing parsed comparisons with text comparisons.
- Remove old columns only after both serving and rollback revisions can run
  without them. Verify conversions under UTC and a non-UTC zone and check
  critical query plans as the runtime role. See
  [Schema compatibility](../ops/release-operations.md#schema-compatibility).

## Migration order

Start with Payment Request expiry. Its hot and lapsed queries can use an
indexed native instant once the explicit projections have shipped. Add typed
columns when their readers are ready to move over.

### Prepare for additional native columns

Deploy the explicit row projections to API, cron and back-office jobs in every
target before adding more timestamp columns. Confirm both the serving revision
and the rollback candidate use these projections. Drain older revisions and
running jobs first. A prepared wildcard query can fail on its next execution
after an additive migration changes its result type. Keep projections explicit
when extending a repository.

### Backfill Payment Request expiry

**Complete these steps before merging the native-only reader release.** That
release removes the expiry commands from the workflow on `main`. The table
maintenance command for `payment_requests` excludes expiry.

1. Deploy the explicit Payment Request projections from `0267`'s release to
   the API and cron before merging `0268`. The serving release becomes the
   rollback target for the `0268` deployment. An older prepared wildcard
   query can fail when the new column appears, so keep rollback targets on
   versions with the explicit projections after applying `0268`.
2. Deploy `0268` and `0269` through the usual migration approval workflow.
   `0268` adds `expires_at_ts` and mirrors new or edited expiries. `0269`
   indexes rows that still need backfilling. Record the full SHA the API now
   serves in the environment you want to backfill.
3. In **Back office operations** on `main`, run `payment-expiry-check` on
   `stage` with that `release_sha`. Reconcile malformed values or mismatches
   before continuing. Then run `payment-expiry-backfill`. The job commits up
   to 50 batches of 500 rows per run and stops taking more batches after one
   minute. If `pending` remains, rerun once any busy rows are free. The job
   resumes from rows still missing their typed expiry. If the Actions summary
   omits the counts, check the back-office job's execution logs.
4. Once stage reports `pending: 0` and `mismatched: 0`, repeat using the
   production release SHA and `target=prod`. Both production actions require
   **release-production** approval. To continue a partial production backfill,
   dispatch a fresh run for approval. Keep the text fallback until the
   backfill passes in each target and the typed indexes are ready.

Set `release_sha` to the full serving commit before dispatching. The target
back-office job must have zero Cloud Run task retries.

```bash
gh workflow run backoffice-mainnet-access.yml --ref main \
  -f target=stage -f action=payment-expiry-check -f release_sha="$release_sha"
```

### Read Payment Request expiry from the typed column

Migration `0270` builds an index for awaiting and expired requests. The API,
sponsorship checks, and reconciliation lanes prefer `expires_at_ts`. An
environment with pending historical rows can still read their legacy UTC expiry.
Unreadable legacy values cannot authorize payment.

### Create Payment Requests with the typed expiry

Deploy `0285` before the new API revision. New creates write `expires_at_ts`
and the trigger derives the UTC text in `expires_at` for rollback. Earlier
revisions can still create requests using `expires_at`, and backfill writes
preserve the original text.

The create transaction verifies the expiry in both columns before committing.
An outdated trigger or a mirror mismatch aborts the transaction, so a request
with an expiry cannot be stored without one.

### Cut over Payment Request expiry

1. While the previous release still serves, run `payment-expiry-check`
   against each database. Record the serving SHA, execution ID and zero
   `pending` and `mismatched` counts. Dev and beta require a separate approved
   execution of the same image's `node backoffice-ops.js payment-request-expiry
   check` command, with the same controls as stage. If needed, use its
   `backfill` action first. Stop if any target lacks proof, has unreadable
   values or has no approved way to run the check.
2. Finish all maintenance runs before merging. Deploy `0390` and `0391` with
   the native readers. The first migration checks every expiry before adding
   the parity constraint. The second verifies both write paths and validates
   existing rows before enabling the native read functions. If either fails,
   keep the previous image serving and reconcile the offending data. Do not
   bypass the constraint or treat a missing mirror as an unlimited deadline.
3. On stage, create requests with an offset and with no expiry. Confirm the
   offset returns UTC milliseconds. Confirm sponsorship is refused at expiry,
   late settlement still runs, and the previous API can read both requests.
   Verify the lapsed and late settlement plans under the runtime role.
   Follow normal promotion and independent migration approval for production.
   The text mirror still supports the previous revision during this release.

### Retire Payment Request expiry text

**Hold the breaking migration until the rollback window has closed.**
Confirm every serving and rollback API, cron and job image uses only
`expires_at_ts`. Drain old workers and queued maintenance executions. Verify
the native index is valid. Confirm backup and restore readiness. Rehearse on
stage with the native-only image, including a previous revision restart.
Follow the [breaking migration gate](../ops/release-operations.md#schema-compatibility)
for each deployment. Production must serve the commit preceding the cleanup.

Migrations `0392` and `0393` require exact millisecond equality and reject
nonzero sub-millisecond digits. Stop for reconciliation if any check fails.
`0394` verifies dependencies and drops the mirror, three legacy indexes and
text column. Original spelling, including offsets, disappears. Recheck
expiry, sponsorship and late settlement. **Quick rollback cannot cross the
drop.** Use a forward fix and keep incompatible images out of rotation.

### Other legacy columns

API keys, invitations, Earn leases and reservations, Fireblocks CSR and
proposal deadlines, and provider credential retention still store legacy text.
Their writers use the canonical UTC format and their decisions compare parsed
instants. Convert each table through the same add, mirror, backfill, and read
cutover sequence.

Use the [legacy column inventory](../../apps/sdp-api/src/db/migrations/legacy-timestamp-columns.txt)
to track remaining work. Remove an entry when its legacy column is retired.
The catalog test rejects new text timestamp columns and stale inventory entries.

## Roll out the remaining mutable timestamp mirrors

**Keep these releases separate.** A merge can start a deploy while the
previous release still serves. Record the serving and rollback SHAs, smoke
result and verification counts for each database in the release record.
Check dev, stage, beta and production independently. Beta has its own data.

1. Deploy the explicit projections. Confirm API, cron and any running jobs
   use them in each environment. Keep a rollback image with those projections.
   Stop here if a previous wildcard reader can still run.
2. Deploy `0286` through `0381`. Each table gets its own short transaction.
   Nullable columns have no default. Triggers mirror writes, leaving old
   strings authoritative. No table is backfilled by the schema migration.
   Watch lock waits, write latency, error rates and replication lag. Stop
   on a regression. If a migration fails, leave committed mirrors in place,
   fix the failure and resume with the normal migration runner.
3. Smoke test a new write, an update and a retry. Verify payment expiry,
   credential deadlines, Earn reservations, audit verification and the
   recurring payment version check. Use the previous explicit-projection
   image for an application rollback. Do not remove columns on rollback.
4. Run maintenance after the target serves the reviewed release. Start on
   stage with `admin_alert_cursors` and check its positions did not move.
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
