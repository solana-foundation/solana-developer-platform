# Earn worker health

Worker health summaries report completed scans/passes, active consumers,
interval error counts, maximum queued-action pickup delay and listener state
once a minute per environment. Two-second scheduler wakes emit no success run events. Minute worker summaries
prove completed scans; a wake never proves asynchronous work completed.
Idle observers need no passes; only active stalls and overdue durable work
are actionable.

Merge [sdp-infra #433](https://github.com/solana-foundation/sdp-infra/pull/433)
before [SDP #2973](https://github.com/solana-foundation/solana-developer-platform/pull/2973).
Its worker-health alerts replace the success events omitted by wake-only jobs.

The minute movement job reads one independent database snapshot of execution,
observation, provider polling/delivery, queued polling/delivery and valuation
obligations. It neither claims rows nor changes financial state. Existing due
indexes and the partial missing-valuation index keep finalized history out of
the read. A failed query withholds the whole snapshot. An unreadable timestamp
withholds the affected queue's age and logs `sdp_api_earn_recovery_health_failed`
with `queue` and `unreadable_timestamp_count`. The other queues still report.
RPC count for this telemetry is **0 before, 0 after**.

Recorded queue maturity/deadline controls the useful polling time. Unknown
provider delivery deadlines get a 24-hour investigation budget. Missing finalized
valuation gets one hour. These are elapsed durations.
The companion sdp-infra rules warn on sustained delays, retain recovery and
integrity pages, and require manual resolution for one-shot integrity loss.

Provider settlement holds have their own `provider_hold` queue and persistent
`held_count`, emitted every minute even when no new hold is created. Held rows
are excluded from provider poll and delivery lag. Alert on a positive count,
not only the original mismatch log. Malformed persisted holds fail loudly;
they never reopen automatic reconciliation. Mutable issuer reports remain
retryable; finalized chain contradictions require investigation. Telemetry still
uses one database round trip and no RPC calls per environment per minute.

If the provider answers that it has no such order (404) more than a day after
source finality, the order becomes `unreported`. One such answer is enough, even
after a successful lookup, and the next hourly check corrects it. It logs
`earn_provider_order_unreported` and moves from `provider_delivery` to
`provider_unreported`, with the same persistent `held_count`. SDP can't tell
whether the assets were delivered, so alert on a positive count and ask the
provider. These orders are checked hourly instead of every minute, and
`provider_poll` still reports a late check.

Only a 404 from WisdomTree's order lookup does this today. A 403 or a failed
login is SDP's own access failing, and a Plume 404 means Plume hasn't indexed
the transaction yet, so those orders stay in `provider_delivery`.
