# Audit ledger operations

SDP's `audit_logs` table is an append-only, SHA-256-linked security ledger. PostgreSQL seals every request and system-worker event at insertion time, serializes concurrent writers, rejects updates, deletes, and production truncation, and exposes a full-chain verifier. Every sealed row also writes an append-only record to `audit_ledger_anchors`. Before PostgreSQL commits a new row, the writer places a pending witness for its sealed head in Redis, then promotes that witness to the committed checkpoint after the database commit. Because that checkpoint is outside PostgreSQL's privilege boundary, even a database superuser who consistently shortens both PostgreSQL tables leaves detectable evidence.

Ordinary required audit writes fail closed. Irreversible issuance operations use two append-only events: a durable intent is required before any provider/on-chain side effect, followed by an outcome. If the outcome write fails after the side effect, the API does not return a misleading retryable failure; the unresolved intent remains durable, emits a structured error, and makes verification fail after a 15-minute reconciliation window.

This implements the application-side controls for threat `SDP-022` and Linear issue `HOO-996`.

## Runtime storage contract

The API and scheduled workers must connect with a PostgreSQL role that is `NOSUPERUSER` and `NOBYPASSRLS`. Row-level security is forced on both ledger tables and only `SELECT` and `INSERT` policies exist. Separate mutation and truncate triggers are a second barrier. The API cannot append a new event if the ledger head differs from the anchored head.

Never use the migration/admin credential as `DATABASE_URL` for an API or worker runtime. A superuser or `BYPASSRLS` role is intentionally reported as unsafe by the verification command.

The API and every worker must use the same durable, non-evicting Redis deployment through `REDIS_URL`. The `cache:` portion of `cache:audit-ledger:checkpoint:v1` is a logical key prefix; the checkpoint is written without a TTL and must not be treated as disposable cache data. Compliant writers hold the same PostgreSQL session advisory lock across the pending Redis compare-and-set, database commit, and checkpoint promotion. The database head must match Redis before insertion. A pending witness makes verification fail closed during the commit-to-promotion interval, preventing deletion of a newly committed PostgreSQL tail from restoring agreement with the previous checkpoint.

If PostgreSQL positively confirms that the writer's transaction rolled back, that same writer restores only its exact pending Redis value with compare-and-set while retaining the session lock; a first-row rollback atomically deletes the exact witness. This permits a safe retry without inferring anything from an empty ledger. If the process exits after the database commit but before promotion, the next serialized writer may finalize the pending witness only when its `next` value and predecessor exactly match the valid, anchored PostgreSQL head. A stale pending witness whose `previous` value matches PostgreSQL remains locked: that state can mean either an unobserved rollback or privileged deletion of a committed tail, and must not be repaired automatically. A missing checkpoint for any non-empty ledger, or a malformed, unexpectedly advanced, or forked checkpoint, likewise fails closed. Do not delete, expire, evict, flush, or manually rewrite this key. Configure the Redis service for HA and a policy that cannot evict non-expiring keys; alert on memory pressure and checkpoint mismatch.

## Verify and anchor

Run with the ordinary API runtime database and Redis secrets:

```sh
pnpm --filter @sdp/api audit:ledger verify
```

The command exits nonzero if the chain/anchor set is invalid, PostgreSQL disagrees with the Redis checkpoint, a critical intent is stale and unresolved, or the connected runtime role can bypass the database controls. Store its JSON output in the deployment/operations log. `headHash` remains suitable for an additional incident or change record before privileged maintenance.

After this migration is applied and before API/worker traffic is enabled, record the migration's exact terminal sequence and SHA-256 head in the protected deployment approval. With writers still stopped, initialize Redis once using those independently approved values:

```sh
pnpm --filter @sdp/api audit:ledger bootstrap \
  --expected-sequence 123 \
  --expected-head-hash 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  --operator security@example.com \
  --reason "initial audit-ledger bootstrap" \
  --ticket SEC-123
```

`bootstrap` requires Redis to be absent, verifies the entire sealed database chain and protected runtime role against the supplied values, initializes Redis with `SET NX`, then appends and anchors its own maintenance event. Ordinary `checkpoint` and runtime writes never recreate a missing checkpoint for a non-empty ledger. Do not reuse bootstrap as recovery; loss of an established Redis checkpoint is a security incident.

Verify:

- after every deployment and migration;
- daily from a monitored job;
- immediately before and after backup restore, import, or database maintenance;
- during every audit-integrity alert investigation.

## Privileged maintenance evidence

Record who performed the operation and why, then capture the resulting head hash:

```sh
pnpm --filter @sdp/api audit:ledger checkpoint \
  --operator security@example.com \
  --reason "pre-restore checkpoint" \
  --ticket SEC-123
```

Run a checkpoint both before and after maintenance. The checkpoint itself is an immutable ledger entry and advances the independent Redis head. Do not disable the security triggers in production. If emergency recovery requires privileged mutation, preserve the pre-change database snapshot and both verifier reports, then treat the event as a security incident.

## Retention and recovery

The current enforced retention policy is indefinite. Age alone never authorizes deletion: the database rejects mutation of old entries exactly as it rejects new ones. Capacity relief must use a reviewed archive design that preserves the complete ordered rows, verifier inputs, and externally anchored head hash before any future retention migration is approved.

On a verification failure:

1. Stop value-moving and compliance-changing operations.
2. Preserve a database snapshot and the verifier output.
3. Compare the PostgreSQL head, Redis checkpoint, and last operations-record head hash.
4. Identify the first invalid sequence reported by the command.
5. Restore only from a known-good snapshot under an incident record.
6. Re-run verification, append a post-recovery checkpoint, and rotate any database credential capable of bypassing row security.

If Redis contains a pending witness after a failed commit or promotion, preserve it with the database snapshot and verifier output. A writer automatically finalizes only an exact pending `next` match to the valid committed head; every other pending state requires comparing both `previous` and `next` with the transaction outcome and independently retained operations record before approved recovery. If Redis is missing—even when PostgreSQL contains only sequence one—the state is ambiguous and requires the incident procedure above. Never rewind or reseed a checkpoint from PostgreSQL alone.

For unresolved issuance intents reported in `unresolvedCriticalIntents`, first reconcile the target transaction from the intent's nested `target` metadata against the issuance transaction record and Solana signature state. Append the missing outcome only after the result is proven. Do not repeat an irreversible operation merely because its outcome record is missing.

Do not repair hashes in place. Recomputing them would destroy the evidence this control exists to preserve.

### Earn withdrawal acceptance

The withdrawal queue commits before its audit intent. **Never resubmit a
withdrawal to repair an audit record.** Acceptance alone proves neither
broadcast nor settlement.

- On [`operation_acceptance_audit_failed`](https://github.com/solana-foundation/sdp-infra/blob/main/docs/runbooks/earn-vault-sweep.md#ledger-write-failed),
  match `organizationId`, `operationId` and `actionId` to the stored attempt.
  Check its project, environment, principal and `execution_requested_at`.
  If `audit_intent_id` is null, the ledger verifier has no linked intent to
  flag. Preserve the attempt ID and request evidence for manual reconciliation.
- If an intent exists, check for the `earn_operation` submit outcome with
  that `auditIntentId` before any repair. A failed lookup can also trigger
  the first alert. A failed outcome write emits
  [`audit_critical_outcome_persistence_failed`](https://github.com/solana-foundation/sdp-infra/blob/main/kora/alert-rules/sdp-audit-integrity-gap.json).
  Verify the accepted action and actor before appending any correction.

Both rules are configured to page in production. Escalate unresolved gaps
to Security. An alert window expiring does not confirm repair.

### BYOK management attempts

Rotation candidate submission and its subsequent validation/cutover are separate audited attempts. Installation completion, rotation completion, and rollback persist their intent after authorization and admission, before reading secrets or contacting the Provider. Failed intent persistence prevents that attempt's effects. Failed outcome persistence preserves a confirmed result and emits `audit_critical_outcome_persistence_failed`; a later step in a compound command still requires its own admission. Status reads and terminal replays require no new audit intent. A pending retry that actually checks credentials records a new attempt.

Intent event metadata lives under `metadata.target.metadata`; outcomes link back through `auditIntentId`. Failure codes are allowlisted. Rotation and rollback carry the authorized source/destination Credential IDs and Connection/Project IDs; an attempted cutover is not evidence of a committed move. Never include credential payloads, tokens, or raw Provider errors in this metadata.

Authorized domain refusals of Credential or Connection deactivation use action `blocked_deactivation` and events `provider_credential_deactivation_blocked` / `custody_connection_deactivation_blocked`. If that audit write fails, the original refusal and unchanged state remain, and `audit_deactivation_refusal_persistence_failed` identifies the target and safe reason. This accepts a potentially missing permanent refusal record; the operational signal is not its replacement. Verify delivery of these signals and the ledger verifier in the deployment before enabling BYOK.

### Credential lifecycle intents after an unknown COMMIT

For credential rotation, rollback, and cancellation, HTTP `200` reports the observed state, not who committed the transition. If the transaction callback completed but COMMIT confirmation failed, and the intended state is visible, the request leaves its durable intent unresolved instead of recording an attributed success. An ordinary replay that did not apply the transition closes its intent as before. The verifier reports unresolved critical intents after 15 minutes.

Candidate submission also retains an unresolved intent when creation cannot be reconciled. Installation completion uses `sdp_api_credential_installation_audit_unresolved` when result persistence is uncertain, including a rejected Credential whose failure-state commit may have succeeded. Reconcile these attempts against their exact Credential/Connection and transaction evidence; do not assume either a successful transition or a rollback from a failed HTTP response.

1. Find the `sdp_api_credential_lifecycle_audit_unresolved` warning with `reason: commit_outcome_unknown`. Locate the intent using `organization_id` and `audit_intent_id`; correlate `request_id`, `project_id`, `operation`, and `provider_credential_id` with its nested `target`. For rollback, the credential ID identifies the restored version.
2. Compare request logs, database transaction evidence, and other audit outcomes for the same transition. The current credential status alone cannot prove which request committed it.
3. Preserve the evidence in the incident record. Append an outcome only after both the transaction result and its attribution are proven; otherwise leave the intent unresolved and escalate to the security/on-call team.
4. Do not repeat a credential transition just to close its audit intent. Do not rewrite append-only audit rows or PostgreSQL/Redis checkpoints.

### Wallet creation and explicit custody defaults

Additional Connection wallet creation records its initiating request before calling the Provider. This includes wallet API calls, API-key provisioning, and first-use DVP settlement-wallet provisioning. The intent names the planned SDP wallet ID; a successful `custody_wallet_created` outcome identifies the persisted wallet and the actual previous/new Connection default. Filter by `auditPhase: outcome`, `status: success`, and `result: created` when looking for confirmed creations: the intent's nested target is only an attempt.

A wallet creation outcome does not mean the subsequent API key or DVP trade succeeded. Those steps can fail after wallet creation; the created wallet remains. A DVP provisioning race can also leave a created wallet unused. Check `dvp_settlement_wallets` before treating a created wallet as the assigned settlement authority.

For a `custody_wallet_orphan_risk` event, correlate its `auditIntentId` with the ledger intent, then inspect Provider and local wallet records. An unknown Provider response or persistence result leaves the intent unresolved. Additional wallet creation is not idempotent: do not repeat it to repair the audit record.

Explicit default selections use the same intent/outcome rule. If outcome persistence fails after a confirmed change, the successful response is preserved and `audit_critical_outcome_persistence_failed` identifies the unresolved intent. An unchanged default closes the attempt without claiming a second transition. A `custody_default_wallet_audit_unresolved` event means persistence was not confirmed; the current pointer alone cannot prove which request changed it. Preserve request/transaction evidence and append an outcome only after both the result and attribution are proven.

An explicit provider switch can initialize or reuse a Config before its final selection. Its technical `provider_initialization_completed` event uses `commandAuditIntentId` and `configId` to identify that confirmed substep, without claiming which concurrent request created or reactivated the Config. The final selection outcome includes the actual selection steps, including any default change made by initialization. Inspect `custody_switch_initialization_audit_failed` for a missing substep record and `custody_default_selection_outcome_unknown` for an unconfirmed command result. An initialized Config does not prove that the whole switch completed.
