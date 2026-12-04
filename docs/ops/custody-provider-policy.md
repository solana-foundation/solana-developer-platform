# BYOK provider policy observations (PRO-2364 / SDP-015)

SDP checks policy presence with the worker's
`check-custody-provider-policies` job, which runs once a minute per
project environment, claims up to 25 due wallets, and checks each wallet
hourly. Overlapping workers claim different wallets. An interrupted claim becomes
eligible again after five minutes; a failed audited write rolls back the
observation and the worker retries it. A new or rotated credential is checked
on the next eligible pass. This is advisory: neither setup nor signing is
blocked.

## What the result proves

A Fireblocks wallet is judged per operation: **Transfer** (direct sends), **Program
Call** (sign-only requests behind recurring payments, batches and Earn) and **RAW**.
SDP never sends RAW requests; RAW is judged because a bare `ALLOW` would let SDP's
credential sign arbitrary data alone. A rule with `transactionType: "*"` governs all three. The wallet
stores the worst result; the log line and audit entry carry each operation's own
`status` and `reason` under `operations`.

- **present:** Transfer has a matching rule for the connected vault that limits
  SDP's credential, and no operation has a bare `ALLOW`. A rule limits it when it
  requires approval (`2-TIER`), blocks, or is an `ALLOW` with the limits the policy
  read can show: a designated signer, plus, for Transfer, whitelisted or named
  destinations, or, for RAW and Program Call, a source naming this vault rather
  than any vault. RAW and Program Call rules count only for the vault's Solana
  asset or `*`. Fireblocks blocks a RAW or Program Call request no rule matches,
  so an operation without a rule counts as covered. For Privy, at least one
  `policy_ids` entry on that exact wallet.
  This does not assess rule ordering, initiators, amounts or policy strength, and
  cannot see a Co-Signer callback or what a RAW payload contains.
- **missing:** Transfer has no matching rule, or any matching rule is a bare
  `ALLOW`: no designated signer, or (Transfer) any destination, or (RAW, Program
  Call) any vault. The credential could sign alone, whether that rule stands alone
  or beside a gated one. An empty Privy app or policies attached to other wallets
  do not prove wallet coverage.
- **unknown:** access was denied, the provider or credential store was unavailable,
  the response could not be interpreted, no check has completed, the credential
  changed, or the observation is at least two hours old.

The documented Fireblocks Editor user cannot read policies, so the check calls the
active-policy endpoint in vain: expect `unknown` with `access_denied` for that setup.
A workspace that wants the hourly check to verify on its own can register the
connection with an API user whose role may read the workspace's active policy,
accepting the wider permission on SDP's credential; the check only reads policies,
never edits or publishes them. Do not elevate the signing credential merely to
silence the warning; have an authorized operator inspect the published policy
instead.

Only status, reason, timestamp and the credential identity are stored on each
wallet. The connection read aggregates its active wallets: any missing policy
wins, then unknown, then present. The audit ledger records each changed observation
under `custody_connection`, action `check`, event `custody_provider_policy_checked`,
with the wallet and project IDs; an unchanged hourly repeat refreshes the wallet's
observation without a new ledger row, while the log line stays hourly. An obsolete
claim or credential cannot publish a new observation. Provider policies, response
bodies and secrets are never persisted or logged. The wallet detail API returns only
that wallet's observation, after the usual project and wallet-grant authorization.

Provider reads per batch: previously zero; now one Privy wallet GET per due wallet
(reads run five wallets at a time), or one Fireblocks active-policy GET per
credential shared by its due vaults. If a
vault has only asset-specific transfer rules outside native SOL, the existing
five-minute successful asset-catalogue cache resolves canonical USDC (at most one
additional GET per credential per cache interval). Solana RPC calls remain zero.

## Grafana response

The companion `sdp-infra` rule `sdp-custody-provider-policy-missing` uses the latest
`sdp_api_custody_provider_policy_checked` observation for each wallet within two
hours. It filters **project environment** `production`, separately from deployment
`env=prod`. `policyMissing=1` alerts; the next recorded present or unknown result
is `0`. Unknown means the absence can no longer be confirmed, not that a policy
was fixed. The dashboard continues warning on unknown. A disappeared wallet or
stopped check ages out after two hours; use the worker error/staleness alerts to
investigate an absent checker. Merge the application change before the infra rule.

1. Read `projectId`, `custodyConnectionId`, `custodyWalletId`, `provider`, and
   `reason` in the event. Open that project's connection and wallet detail pages.
2. Ask an authorized operator to inspect the provider's published configuration.
   For Fireblocks, read `operations` in the event to see which operation failed,
   then check its rules for every imported vault: Transfer rules for SOL/USDC,
   initiators, destinations and approvals; RAW and Program Call rules for the
   designated signer, the vault and, where recurring payments rely on it, the
   Co-Signer callback, which the check cannot see. For Privy, inspect the
   policies attached to the specific wallet, including any signer overrides.
3. Configure the intended restrictions in the provider. SDP does not edit them.
   The next hourly observation should report present. Confirm the actual rules
   separately; a bare `ALLOW` rule is reported as missing.
4. For unknown, check API permissions and provider availability. A 403, timeout,
   rate limit or malformed response must never be treated as proof of absence.
5. Confirm the new ledger observation and Grafana state. If checks stop, inspect
   `check-custody-provider-policies` cron runs and audit-ledger health. The worker
   reports a failed run when persistence fails.

The ticket's customer-feedback follow-up remains a product task: ask the first
customers about custody-policy requirements. No customer outreach is automated.

Provider references: [Fireblocks active policy](https://developers.fireblocks.com/reference/getactivepolicylegacy),
[source selectors](https://developers.fireblocks.com/reference/configure-transaction-authorization-policy),
and [Privy wallet policy IDs](https://docs.privy.io/api-reference/wallets/get).
