# Anchorage custody beta validation

Anchorage is a BYOK-only provider on beta and experimental. Stable does not offer
setup or new execution and does not publish its request/response fields or guide.
No Anchorage organization was available during implementation. Local tests cover the
complete SDP HTTP → encrypted credential → PostgreSQL proposal ledger → signed
provider transport → reconciliation path; the Anchorage responses are simulated.
They do not establish live provider compatibility or mainnet settlement.

## Contract and supported behavior

The implementation follows Anchorage's [Custody v2 OpenAPI](https://docs.anchorage.com/knowledge-base/openapi/v2.yaml),
[request signing](https://docs.anchorage.com/knowledge-base/platform/developers/request-signing.md),
[crypto withdrawals](https://docs.anchorage.com/knowledge-base/platform/developers/move-money/withdraw/crypto.md),
and [status tracking](https://docs.anchorage.com/knowledge-base/platform/developers/move-money/operate/track-status.md)
reviewed on 2026-12-06. Consult the current contract before changing the adapter.

| Capability | Anchorage beta |
| --- | --- |
| Existing wallet import | One wallet per connection, verified vault, wallet and address |
| Credentials | Signed Ed25519 requests, encrypted lifecycle, rotation and rollback |
| SOL / canonical USDC payments | Provider-built withdrawals with quorum/risk approval |
| Proposal tracking | Same canonical ledger, CAS transitions, request claims and background worker as Fireblocks |
| Idempotency | Required SDP key, durable payment ID as provider `idempotentId`, no uncertain resubmission |
| Cancellation | Dashboard request and authority-revocation recovery; acknowledgement remains nonterminal |
| Arbitrary transaction/message signing | Unsupported by the published Custody v2 contract |
| Managed accounts / wallet creation | Unsupported; import an existing wallet |
| Policy inspection | Unknown; operator reviews policy in Anchorage |
| Other assets, customer funds, memo destinations | Unsupported in this beta |
| Webhooks | Polling through the existing worker; no new webhook trust boundary |

The credential fingerprint binds the API host, vault, wallet ID and Solana address.
Every money movement re-admits its original principal and wallet at the shared
signing waist. Recovery uses retained credentials without gaining create authority.
A provider result cannot settle a different wallet, asset, address or amount.
Credentials, API access headers and signatures are covered by the shared redactor.

Initial setup makes two provider GETs. A new withdrawal makes one asset-catalogue
GET, a bounded trusted-destination listing, one destination recheck and one POST.
Normal status polling makes one provider GET using the saved transaction ID. These
provider-native paths make **zero Solana RPC requests**, as Fireblocks transfers do.
Each provider exchange is deadline-bound and response-size-bound; redirects and
pagination URLs that change the host, endpoint or original filters are refused.

## Recovery limit

Anchorage does not document an idempotent-ID lookup endpoint or an echoed
`idempotentId` in transaction detail responses. A lost creation response is recovered
only if the exact `SDP <payment ID>` description appears in the wallet-filtered
withdrawal history. The search stops after ten pages. Missing, ambiguous or truncated
history stays unknown indefinitely and cannot turn into proof of nonacceptance.
The operator must inspect Anchorage before replacing such a withdrawal.

An accepted transaction uses its provider ID thereafter. A 404 on that ID also stays
unknown. Cancellation can race settlement; a settled withdrawal after authority
revocation emits the canonical critical alert instead of being hidden as cancelled.

## Automated checks

Use Node 24.22.1 and pnpm 10.16.0 (see the root package manager declaration if it
changes). Docker must be running for API tests; their global setup creates disposable
PostgreSQL and Redis containers.

```sh
pnpm --filter @sdp/custody test
pnpm --filter @sdp/api exec vitest run src/services/payments/anchorage-transfer.test.ts
pnpm --filter @sdp/api test
pnpm --filter sdp-web exec vitest run
pnpm typecheck
pnpm check:module-boundaries
pnpm check:value-movement
pnpm check:migration-compat
pnpm --filter sdp-docs check:prose
pnpm --filter sdp-docs check:links
```

Local verification on 2026-12-06 passed:

| Check | Result |
| --- | --- |
| Full API suite | 9,657 tests; coverage thresholds passed (87.12% statements, 79.41% branches) |
| Anchorage HTTP integration suite, rerun after the final credential-display fix | 16 tests |
| Full dashboard suite | 3,743 tests |
| Custody package | 272 tests |
| Redaction package | 102 tests |
| Workspace typecheck | All 33 tasks |
| Documentation | Build, prose, and experimental/beta/stable link checks |
| Architecture and generated catalog | Module boundaries, value movement, and API playground drift |

The full runs also exposed two existing fixture timing/isolation issues: the Rings
repository test now removes its temporary global allowlist entry, and the Earn
dialog test waits for its asynchronously rendered wallet option. Neither changes
runtime product behavior.

Provider tests cover signature bytes, fixed hosts, approval statuses, debit and fee
normalization, exact mint matching, malformed settlements, correlation recovery,
pagination boundaries and cancellation semantics. The API suite imports real
credential records, verifies encryption and every outbound Ed25519 signature,
checks the submission claim before POST, races identical keys, rejects changed
payloads, loses responses, rejects provider requests, simulates mismatched settlement,
blocks stable, rotates and rolls back keys, and cancels through both the dashboard
route and the background authority-revocation worker.

## Live acceptance still required

1. Obtain an Anchorage staging organization, API access key and registered signing
   key; confirm its Solana network ID, wallet type and supported asset identifiers.
   Sandbox is pinned to `api.anchorage-staging.com`; production to `api.anchorage.com`.
2. Import an existing funded wallet through a beta SDP deployment. Verify the address
   matches Anchorage. Confirm least-privilege key permissions and IP allowlisting.
3. Approve a trusted destination and submit a minimal SOL withdrawal with an explicit
   purpose. Complete the actual mobile quorum and risk flow, then verify the resulting
   transaction independently on the intended Solana network.
4. Repeat with canonical USDC, confirming decimals and the SOL network fee. Exercise
   denial, expiration and cancellation; verify that acknowledgement stays pending.
5. Deliberately lose an accepted response in a staging proxy. Confirm description
   preservation and history pagination. If correlation is unavailable, leave the
   payment pending and reconcile operationally; do not replay the withdrawal POST.
6. Rotate to another API key for the same wallet, recover an in-flight request, roll
   back, then revoke the retired key. Confirm that a different wallet cannot rotate in.
7. With a real production organization and approval, repeat minimal mainnet tests.
   Keep the provider below stable until these results have been reviewed.

No browser login, live Anchorage approval, signing-policy evaluation, or actual
Anchorage-backed on-chain transfer was performed during offline implementation.
