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

## Stage 2. Migrate and retire the read-time conversion

- Review each batch for malformed values, exact-match update guards, pagination
  cursors, and hash inputs. Reconcile malformed values before cutting readers
  over. Preserve original audit ledger strings and query their parsed instant
  through the expression index or a typed projection.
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

Allowlist already mirrors `created_at` to `created_at_instant`. Backfill missing
instants and verify them against `sdp_parse_timestamp(created_at)` before
cutting readers over. Payment Request expiry is the next candidate. Its hot
and lapsed queries can use an indexed native instant once the explicit
projections have shipped.

Use the [legacy column inventory](../../apps/sdp-api/src/db/migrations/legacy-timestamp-columns.txt)
to track remaining work. Remove an entry when its legacy column is retired.
The catalog test rejects new text timestamp columns and stale inventory entries.
