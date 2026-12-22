# Recover a finalized Hastra release

Use this operator tool when a current-redemption release stays `settling`
because its provider event evidence is missing or cannot be decoded, or its
finalized cancellation closed a replacement request with a different amount
from the amount reviewed at preparation. The operator must independently verify
the exact accepted cancellation and retain that evidence in an internal review
or incident ticket.

The command requires the stored operation, build, attempt and signature to
match. Two independent RPC providers must agree on the finalized receipt.
Completion, address cooldown, evidence and both reviewer identities commit in
one audit transaction.

## Verify the release

1. Match organization, project, environment, operation, build and attempt against
   the stored accepted release. Inspect the exact signed cancellation, including
   its owner, provider and request address.
2. Verify that its own signature finalized successfully and the transaction
   released the current redemption. Record the evidence URL, ticket and reason.
   A closed request account alone cannot establish that this release ran.
   For a replacement, record the reviewed amount and the amount in the
   finalized cancellation.
3. Use the approved environment's operator credentials. Normal worker leases and
   retry scheduling still apply; a leased or not-yet-due operation is refused.
   Wait for its next recovery window instead of changing lease rows.

## Run the audited recovery

Use your personal GitHub credential with Actions read access. Set the exact
recovery fields in your shell. Include an evidence link the reviewer can open.

```bash
fields=(
  --organization-id "$org" --project-id "$project" --environment "$environment"
  --operation-id "$operation" --transaction-id "$build" --attempt-id "$attempt"
  --signature "$signature" --reason "$reason" --ticket "$ticket"
  --evidence "$evidence" --attestation verified_current_redemption_release
)
recover=(pnpm --filter @sdp/api --silent earn:redemption-release:recover)
review=$("${recover[@]}" --print-review "${fields[@]}")
gh workflow run approve-earn-redemption-recovery.yml --ref main \
  -f digest="$(jq -r .digest <<< "$review")"
```

Keep the request and its evidence in the internal ticket. A different
`release-production` reviewer verifies the evidence, runs `--print-review`
with the fields from that ticket, and compares the digest with the run title
before approving. Use the successful run's ID within 24 hours. Reruns
require a new dispatch.

```bash
GH_TOKEN="$(gh auth token --hostname github.com)" \
  "${recover[@]}" --approval-run "$run_id" "${fields[@]}"
```

Run with the target database credentials and the on-call channel's
`SLACK_ALERT_WEBHOOK_URL` from Doppler. Each approved invocation must deliver
its alert before touching the database, including a replay. The API image
bundles the same entry as `recover-redemption-release.js`.

Success reports `completed`. A replay reports `replayed: true`. An audit
failure rolls back completion and the address cooldown.

## Check the result

Read the operation and its audit record. The release result is `recovered` with
`settledAmount: null`. It establishes no PRIME return or USDC payout.

The worker matches the amount in the finalized cancellation receipt to the
latest authenticated creation before it. This can differ from the amount
reviewed. If either receipt is unavailable, the original withdrawal can stay
unresolved until the worker retries. Only the matching request ends
`cancelled`. Earlier covered withdrawals end with `REDEMPTION_SUPERSEDED`.
Their historical financial fields stay unchanged. This does not establish
nonexecution or permit an automatic retry of the original withdrawal.
