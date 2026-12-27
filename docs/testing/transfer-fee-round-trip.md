# Verified invariant: a Token-2022 fee quote always delivers exactly `net`

**Module:** `apps/sdp-api/src/services/payments/transfer-fee-core.ts` (isolated pure math)
**Toolchain:** [LemmaScript](https://www.npmjs.com/package/lemmascript) 0.6.25, Dafny backend
**Proof artifacts:** `transfer-fee-core.dfy` (proof additions, source of truth) and
`transfer-fee-core.dfy.gen` (generated merge base) next to the module

## The invariant

For every fee schedule with `0 <= transferFeeBasisPoints <= 10_000` and `maximumFee >= 0` (the
range Token-2022's `SetTransferFee` enforces on chain) and every `net >= 0` (base units are
unsigned):

1. **Round-trip (the money guarantee).** The gross amount that delivers `net` —
   `gross = calculatePreFeeAmount(schedule, net)` — satisfies
   `calculateTransferFee(schedule, gross) === gross - net`. A quoted payment makes the recipient's
   balance rise by exactly the requested amount: the mint's withheld fee is never more or less
   than the markup the quote charged the payer.
2. **The payer never overpays the fee.** `0 <= calculateTransferFee(schedule, amount) <= amount`:
   the mint withholds at most the transfer itself.
3. **The fee cap is respected.** `calculateTransferFee(schedule, amount) <= schedule.maximumFee`.
4. **The quote is sane.** `calculatePreFeeAmount(schedule, net) >= net`: the payer sends at least
   what the recipient receives.

Property 1 is what `quoteTransferFeeFor` in `./transfer-fee.ts` used to enforce only at runtime
by throwing `internalError` when `gross - fee !== net`. That guard is now a tripwire for future
edits: for in-range schedules it is provably dead. It remains in place, and the `BAD_REQUEST`
guard for gross amounts outside a u64 is unchanged (it is a range policy, not part of the
theorem).

## What is proven, and what is only tested

**Proven** (Dafny, all 12 obligations, no `assume`): the four properties above, as contracts
(`requires`/`ensures`) on the two pure functions in `transfer-fee-core.ts`, verified against
Dafny's mechanically generated encoding of those exact TypeScript bodies — including the
ceiling-division interaction between `calculate_pre_fee_amount`'s inverse formula and
`calculate_fee`'s round-up-under-cap, which is where an inverse can silently go wrong.

**Not proven, only tested** (and intentionally left out of scope):

- `transferFeeForEpoch` and the `quoteTransferFee` orchestration (RPC, caching, epoch reads) —
  impure boundaries around the verified core.
- The u64 range guard (`gross > MAX_TOKEN_BASE_UNITS`), a policy throw.
- That the on-chain `TransferFee` program state always satisfies the `requires` (a trusted
  assumption about Solana's `SetTransferFee` validation, mirrored by the runtime guard). In
  particular the proof takes `transferFeeBasisPoints` integral: that is the toolchain's integer
  model of the `number` field and Solana's `u16` on chain. A fractional runtime `number` never
  reaches the arithmetic — `BigInt(...)` throws before either function computes — so the money
  path is safe there too, but that throw is outside the theorem.
- The existing example tests in `transfer-fee.test.ts` / `transfer-fees.test.ts` continue to run
  against the moved code through `./transfer-fee`'s re-export.

## Re-running the verification

```sh
npm install -g lemmascript@latest   # toolchain; needs a Dafny >= 4.x on PATH
lsc check --backend=dafny apps/sdp-api/src/services/payments/transfer-fee-core.ts
```

`LemmaScript-files.txt` at the repo root lists the same file (with its timeout), so a bare
`lsc check` verifies it too, and CI can batch the list.

## Toolchain rules this tree follows

- The TypeScript is the source of truth. `lsc regen --backend=dafny transfer-fee-core.ts`
  regenerates `transfer-fee-core.dfy.gen` and three-way-merges the proof additions into
  `transfer-fee-core.dfy`. Never delete the `.dfy` — that drops all proof work.
- `transfer-fee-core.dfy` differs from `transfer-fee-core.dfy.gen` **additions-only** (lemma
  definitions, hint calls, and the filled `calculatePreFeeAmount_ensures` lemma body). Never edit
  generated content, and never regenerate by hand.
- No `//@ assume`: every obligation above is discharged by proof. Code outside the supported
  subset stays out of this module entirely (it is dependency-free and pure), so no
  `//@ extern`/`//@ havoc` escapes are needed.
