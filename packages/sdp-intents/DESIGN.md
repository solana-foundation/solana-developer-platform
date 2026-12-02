# Intents

Status: draft, working prototype. Owner: Noah Prince. Approvers: to be named.

Template: Foundation "Design Document Template", with SDLC §2, §3.1, §11, §13, and §15. Section 9
lists the gates for production.

## 1. Summary

Intents fix a set of security and convenience problems, in SDP and across Solana.

1. **A transaction proves its message.** A signer reads one message for each transaction, such as
   `transfer 100 of <mint> from A to B`. `verify_intent` and Lighthouse assertions in the same
   transaction prove it (4.6).
2. **A protocol ABI change does not break SDP.** The instruction logic is in a builder onchain,
   ideally in the target program (4.2).
3. **Interfaces cover many protocols.** An interface such as `vault.deposit` names inputs, outputs,
   and postconditions. Each protocol ships its own implementation (4.1).
4. **SDP is not a kingmaker.** Anyone can publish an implementation. Each interface's approve
   authority keeps the vetted list that UIs show (4.10).
5. **No SDK for each protocol.** One planner builds every implementation from registry data,
   which AI agents can search with no `getProgramAccounts` (4.4, 4.10).
6. **A compromised SDP cannot return a malicious transaction.** By default, the chain rebuilds the
   instructions and asserts each postcondition (4.6).
7. **One request for any operation.** The caller sends an intent, keeps one `progress` value, and
   follows `next`, for one transaction, several, or a privacy ring (4.19).

**How it works.** An interface declares an operation. An implementation says how one protocol does
it, with one recipe. An intent names both, with inputs. `prepare` returns a flow of steps, each one
transaction whose message the signer verifies from the transaction and the registry.

## 2. Problem

1. Each SDP module builds transactions its own way. Each Earn provider repeats the checks
   `assertPlanTargetsCluster`, `sponsoredPrograms`, and `requireAcceptedPlan`.
2. An approver sees bytes or a simulation. No checked statement says what the transaction does.
3. Real operations need logic: Token-2022 extensions, reserve walks, and withdrawal legs. A
   template language for them becomes a programming language, so the static language stays small,
   and builders do the rest.

## 3. Requirements

| ID | Requirement | Section |
| :-- | :-- | :-- |
| R1 | An interface declares inputs, outputs, a display, and postconditions, and no program or account. | 4.1 |
| R2 | An implementation has `applies` checks, a message template, postconditions, a cluster, and one recipe. | 4.1, 4.2 |
| R3 | An intent names an interface, an implementation, inputs, and options. A plan request names the payers, the fee, and the cluster. | 4.1 |
| R4 | A static recipe has no conditions or loops. | 4.2 |
| R5 | A builder returns instructions and outputs, or a refusal, and only a hash onchain. Its accounts are readonly. | 4.2 |
| R6 | A remote endpoint returns instructions, or a transaction that the provider signed. | 4.16 |
| R7 | Every plan meets the postconditions and payer rules, which the chain asserts. | 4.5 |
| R8 | A plan reads every value-bearing account live, with the fewest RPC calls. | 4.4 |
| R9 | A wallet program can run static and program recipes, and static flows. | 4.7 |
| R10 | Each document has one canonical zero-copy binary form, within fixed limits. | 4.9 |
| R11 | A spec change leaves published documents and messages valid. | 4.8 |
| R12 | A registry program holds the documents, their versions, and approvals. | 4.10 |
| R13 | By default, each transaction proves onchain what the implementation builds. | 4.6 |
| R14 | `prepare` returns `{ progress, next }`, with a v1 transaction or the instructions alone. | 4.1, 4.19 |
| R15 | The definitions live in this repository as JSON. A CLI lints and applies them. | 4.13 |
| R16 | A playground explores the registry and plans intents. | 4.14 |
| R17 | The owner can find and recover each stopping point of a flow. The last `progress` continues it. | 4.19 |

## 4. Design

### 4.1 Model

The examples are one chain for a PYUSD transfer. "…" shortens addresses and bytes.

**Intent.**

```json
{
  "spec": "sdp-intents@1.0",
  "kind": "intent",
  "interface": "solana.org/token.transfer@^1",
  "implementation": "solana.org/token2022.transfer@^1",
  "inputs": { "from": "7xKX…", "to": "9aBc…", "mint": "2b1kV6…", "amount": "100000000", "memo": null }
}
```

An intent states the operation only. It always pins its implementation, because a public transfer
can promise the recipient's balance and a private one cannot. `options` can turn off either onchain
check, `assertions` or `verifyIntent`, which are on by default. No option waives approval (4.10):
the service writes the intent, so a waiver in it would let the service choose to skip the check.

**Plan request.**

```json
{
  "spec": "sdp-intents@1.0",
  "kind": "plan",
  "payers": { "fee": "KoRa…" },
  "cluster": "mainnet",
  "options": { "priorityFeeLamports": "5000", "output": "transaction", "landing": "auto", "tipLamports": "10000" },
  "intents": [{ "interface": "…", "implementation": "…", "inputs": { … } }]
}
```

1. `payers.rent` defaults to `fee`.
2. `cluster` is `mainnet`, `devnet`, `testnet`, or a genesis hash. Each implementation must be for it.
3. `output` is `transaction`, the default, or `instructions`. With `instructions`, `prepare` reads
   no blockhash. The caller compiles a legacy, v0, or v1 transaction, keeps each segment whole and
   in order, keeps the payers, and sets the compute budget. `prepare` refuses `instructions` for a
   provider's signed transaction (4.16).
4. `landing` (`auto`, `bundle`, or `inOrder`) says how steps signed together reach the chain
   (4.19). `tipLamports` caps a Jito bundle's tip. Without it, `prepare` never bundles.

**Interface.**

```json
{
  "spec": "sdp-intents@1.0",
  "kind": "interface",
  "id": "solana.org/token.transfer",
  "version": "1.0.0",
  "inputs": [
    { "name": "from", "type": "address", "signer": true },
    { "name": "to", "type": "address" },
    { "name": "mint", "type": "mint" },
    { "name": "amount", "type": "u64", "display": { "amount": { "mint": "{inputs.mint}" } } },
    { "name": "memo", "type": "string", "optional": true }
  ],
  "outputs": [],
  "display": "Send {inputs.amount} {inputs.mint} to {inputs.to}",
  "postConditions": [
    { "outflow": { "from": "{inputs.from}", "mint": "{inputs.mint}", "max": "{inputs.amount}" },
      "message": "{inputs.from} sends at most {inputs.amount} of {inputs.mint}" },
    { "noOtherOutflows": { "from": "{inputs.from}" }, "message": "nothing else leaves {inputs.from}" }
  ]
}
```

Interface postconditions bound every implementation. Inputs have value types and no encoding. A
postcondition on an output, such as a vault's share mint, trusts the recipe (4.3).

**Implementation, builder.**

```json
{
  "spec": "sdp-intents@1.0",
  "kind": "implementation",
  "id": "solana.org/token2022.transfer",
  "version": "1.0.0",
  "cluster": "mainnet",
  "implements": "solana.org/token.transfer@^1",
  "applies": [{ "account": "{inputs.mint}", "owner": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" }],
  "message": "transfer {inputs.amount} of {inputs.mint} from {inputs.from} to {inputs.to}",
  "recipe": {
    "kind": "program",
    "program": "2gMFoKF3p5eB2m72ccjncZH8e5agVYbHBH8A29zDMdBm",
    "accounts": [
      { "name": "mint", "address": "{inputs.mint}" },
      { "name": "from", "address": "{inputs.from}" },
      { "name": "to", "address": "{inputs.to}" },
      { "name": "source", "address": { "ata": { "owner": "{inputs.from}", "mint": "{inputs.mint}", "tokenProgram": "TokenzQd…" } } },
      { "name": "destination", "address": { "ata": { "owner": "{inputs.to}", "mint": "{inputs.mint}", "tokenProgram": "TokenzQd…" } } }
    ],
    "data": [
      { "value": "bd1c9adb8ca2623c", "encoding": "hex" },
      { "value": "{inputs.amount}", "encoding": "u64le" },
      { "value": "{inputs.memo}", "encoding": "borsh" },
      { "value": "{builder.bumps}", "encoding": "borsh" }
    ]
  },
  "postConditions": [
    { "invokesOnly": ["TokenzQd…", "ATokenGP…", "MemoSq4g…"], "message": "only Token-2022, ATA, and Memo instructions run" }
  ]
}
```

1. `message` is the template that the signer reads. A builder returns no message.
2. The implementation derives the ATAs, so the builder gets every account in its first round.
3. An implementation adds postconditions to the interface's, and cannot remove one.
4. An implementation id names the operation, not the recipe. One builder program can serve several.
5. `"outputs": { "shareMint": "shareMint" }` binds an output that the builder returns to an account,
   as a static or remote recipe does. The service then knows the output before the build.

**Landed outputs.** An interface can declare `landedOutputs`: values that an intent reports after
its transaction lands, such as the shares that a deposit minted. Spec 1.3 adds them. The
implementation states each event's borsh layout in `events`, and binds each landed output in
`landed`.

```json
"events": {
  "WithdrawResultEvent": {
    "program": "KvauGMspG5k6rtzrqqn7WNn3oZdyKqLKwK2XWQ8FLjd",
    "fields": [["sharesToBurn", "u64"], ["availableToSendToUser", "u64"],
               ["investedToDisinvestCtokens", "u64"], ["investedLiquidityToSendToUser", "u64"]]
  }
},
"landed": {
  "sharesBurned": { "event": "WithdrawResultEvent", "field": "sharesToBurn", "sum": true },
  "assetsPaid": { "event": "WithdrawResultEvent", "field": ["availableToSendToUser", "investedLiquidityToSendToUser"], "sum": true }
}
```

| Binding | Value |
| :-- | :-- |
| `{ "event", "field" }` | The field of the one matching event. Several matches leave the output absent. |
| `{ "event", "field", "sum": true }` | The sum over every matching event, such as one `withdraw` for each reserve |
| `{ "event", "count": true }` | How many events match |
| `{ "delta": { "owner", "mint", "direction"? } }` | How much the owner's balance of the mint grew, or shrank, from the transaction's token balances. For a program that emits nothing. |

1. A field type is an integer, `bool`, `address`, `string`, `bytes`, or `{ "array": [t, n] }`,
   `{ "option": t }`, `{ "vec": t }`, `{ "struct": [ … ] }`. A path such as `amounts.shares` steps
   into structs only. A list of paths adds up. The discriminator is Anchor's,
   `sha256("event:<Name>")[..8]`, unless the event states its own.
2. An event counts only when its layout's program emitted it: a `Program data:` log line while the
   invocation stack shows that program, or an `emit_cpi` inner instruction from the program to
   itself whose first account is its event authority. RPC truncates logs at 10 KB, and never inner
   instructions. A body that does not fit its layout whole fails.
3. Events count by the intent's span of instructions, so each intent of a packed transaction reads
   its own. A balance change reads the whole transaction, so it is absent when the transaction
   holds other intents.
4. A landed output is an accounting value that nothing onchain checks. Lint refuses it in a
   postcondition, an `applies` hint, or a plan's message. A missing event leaves it absent with a
   reason (`unbound`, `noEvent`, `several`, `truncated`, `noBalance`, `opposite`, `shared`), never
   zero. Under truncated logs, a log-line event, or no event, leaves every event binding
   `truncated`, because a second event can be missing. Two events that match are `several`.

`POST /v1/landed` takes `{ signature, plan }` and returns each intent's outputs and absences, or
`notFoundYet` while the RPC does not hold the transaction. `continue` reads each step's transaction
once when it lands, keeps the result in `progress`, and returns it as `landed`.

**Implementation, static.** An SPL Token transfer needs no builder:

```json
"recipe": {
  "kind": "static",
  "accounts": [
    { "name": "rentPayer", "address": "{payers.rent}", "writable": true, "signer": true },
    { "name": "from", "address": "{inputs.from}", "signer": true },
    { "name": "to", "address": "{inputs.to}" },
    { "name": "mint", "address": "{inputs.mint}" },
    { "name": "systemProgram", "address": "11111111111111111111111111111111" },
    { "name": "tokenProgram", "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
    { "name": "source", "writable": true, "address": { "ata": { "owner": "{inputs.from}", "mint": "{inputs.mint}", "tokenProgram": "{accounts.tokenProgram}" } } },
    { "name": "destination", "writable": true, "address": { "ata": { "owner": "{inputs.to}", "mint": "{inputs.mint}", "tokenProgram": "{accounts.tokenProgram}" } } }
  ],
  "instructions": [
    { "program": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      "accounts": ["rentPayer", "destination", "to", "mint", "systemProgram", "tokenProgram"],
      "data": [{ "value": "01", "encoding": "hex" }] },
    { "program": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      "accounts": ["source", "mint", "destination", "from"],
      "data": [
        { "value": "0c", "encoding": "hex" },
        { "value": "{inputs.amount}", "encoding": "u64le" },
        { "read": { "account": "{accounts.mint}", "owner": "Tokenkeg…", "offset": "44", "length": "1" } }
      ] }
  ]
}
```

**Response.** Every call to `POST /v1/intents` and `continue` returns the same shape (4.19):

```json
{ "progress": { "…": "a JSON object that the caller stores and sends back" },
  "steps": [{ "name": "1", "state": "current" }],
  "next": { "kind": "sign", "land": "inOrder", "then": "done", "steps": [{ "signs": "transaction", "message": "…", "transaction": { "…": "…" } }] },
  "rpcCalls": { "getMultipleAccounts": 1, "simulateTransaction": 0, "getLatestBlockhash": 1 } }
```

`steps` gives each step's state: `done`, `current`, `pending`, or `stopped`. A `sign` whose `then`
is `done` ends the request once its transactions land. `rpcCalls` counts the RPC requests of this
call.

**The loop.** `continue` is `POST /v1/intents/continue`.

| `next.kind` | The caller | Then calls |
| :-- | :-- | :-- |
| `build` | Builds `spend`, a shielded statement, with its own wallet or custody (4.17) | `continue` with `{ progress, built }` |
| `sign` | For each step: renders `message` from the transaction with its own verifier (4.6), shows it, signs what `signs` names, and sends as `land` says | Nothing when `then` is `done`. Otherwise `continue` with `{ progress, signatures: [<one entry for each step, in order>] }` |
| `send` | Sends `transactions` as `land` says. Not built: only the digest and message rails use it. | `continue` with `{ progress }` |
| `wait` | Shows `message`, and waits until `until` holds or until `checkAfter` | `continue` with `{ progress }` |
| `done` | Shows `message`, and drops `progress` | Nothing |

```ts
let answer = await post("/v1/intents", request);

while (answer.next.kind !== "done") {
  await store.save(answer.progress);             // before the caller acts on next
  const { progress, next } = answer;

  if (next.kind === "build") {
    const built = await wallet.build(next.spend);                 // the caller's own wallet or custody
    answer = await post("/v1/intents/continue", { progress, built });
  } else if (next.kind === "sign") {
    for (const step of next.steps) await verifier.check(step);   // over the signer's own RPC
    const signed = await wallet.signAll(next.steps);              // one approval for all steps
    await land(signed.transactions, next.land);                   // the caller's RPC, or a Jito bundle
    if (next.then === "done") break;
    answer = await post("/v1/intents/continue", { progress, signatures: signed.signatures });
  } else if (next.kind === "send") {
    await land(next.transactions, next.land);
    answer = await post("/v1/intents/continue", { progress });
  } else {
    await sleepUntil(next.checkAfter);
    answer = await post("/v1/intents/continue", { progress });
  }
}
```

| A step's `signs` | The signer signs | Its entry in `signatures` |
| :-- | :-- | :-- |
| `transaction` | `transaction` | Optional. It lets the service find the transaction sooner. |
| `digest` | A ring spend's 32-byte digest, on the anonymous rail (4.17). Not built. | The signature, which the proof needs. The next answer is a `send` of the proved spend. |
| `message` | The message itself, for a wallet of 4.7. Not built. | The signature. The next answer is a `send` of the wallet's approval, then a `wait` for its threshold. |

The service holds no key, sends nothing, and calls no wallet. The caller sends through its wallet,
its own RPC, Jito, or a fee payer service such as Kora. A call that fails changes nothing, and the
caller sends the same `progress` again.

**Sign.** A `sign` holds every step that the caller can sign now. This document calls a step's
content a plan.

```json
{
  "kind": "sign",
  "land": "inOrder",
  "steps": [{
    "signs": "transaction",
    "message": "solana.org/token2022.transfer@1.0.0\n\ntransfer 100 of 2b1kV6… from 7xKX… to 9aBc…\n\nChecked: guarantees, instructions\nRent: up to 0.00203928 SOL\nFee: 0.000015 SOL\nNetwork: Mainnet",
    "intents": [{ "display": "Send 100 PYUSD to 9aBc…", "digests": { "…": "…" }, "builder": { "program": "2gMF…" }, "verify": 0, "span": { "start": 2, "end": 4 } }],
    "signers": [{ "address": "KoRa…", "role": "payer:fee" }, { "address": "7xKX…", "role": "input:from" }],
    "priorityFeeLamports": "5000",
    "instructions": [{ "programAddress": "…", "accounts": [{ "address": "…", "role": 1 }], "data": "…" }],
    "computeBudget": { "unitLimit": "61000", "loadedAccountsDataSizeLimit": "131072", "heapSize": "32768" },
    "transaction": { "version": 1, "messageBytes": "gQIA…", "lastValidBlockHeight": "289104452", "presigned": [] },
    "simulation": { "unitsConsumed": "62646", "unitsByInstruction": ["28851", "…"] }
  }]
}
```

1. `message` is what the signer reads and the transaction proves. Blank lines separate sections.
   The first line names the implementation and exact version, without a field prefix.
   Each implementation belongs to one interface, so the text omits the interface.
   The organization name comes from its registry account. The outcome follows the implementation line.
   Each intent retains its own implementation line when a transaction contains several intents.
   `Checked:` lists guarantees before instructions. An external builder permits program checks instead of instruction reconstruction.
   `Builder:` names an external builder. `Rent:` states a nonzero rent cap.
   `Fee:` states the total transaction fee, including the signature fees and priority fee.
   `Network:` names the network, such as `Mainnet`, or its genesis hash when unknown.
   Relay approvals use `Relay: <amount> to <recipient>` for the exact reimbursement.
   A Bunker authorization adds its nonce and validity window after the network.

   A flow adds its `Step:`, `Steps:`, or `Recovery after step:` position after the intent blocks.
   The `Flow:` field names its implementation. The outcome, approval count, and recovery instructions follow on separate lines.
   Template text and input values cannot contain line breaks. Only the canonical renderer adds them.
2. Each `verify_intent` still enforces its transaction expiry.
   The planner reads Clock and adds `validForSeconds`, which defaults to 60.
   Ordinary transaction messages omit a separate text authorization window.
   Bunker messages name their `Valid from:` and `Expires:` times because the owner signs reusable text.
3. An id, `organization/name@version`, names one document (4.10, rule 6), so the message holds no
   digest and no guarantees.
4. A Ledger signs an offchain message of at most 1,212 bytes, and a wallet of 4.7 signs the
   message, so `prepare` refuses a longer one. Multiple long intents can exceed the limit.
   Long implementation IDs and outcome text share the same message limit.
5. `instructions` is the `EarnVaultInstruction` shape: base58 addresses, numeric `AccountRole`
   values, and base64 data. `transaction.messageBytes` is Solana's wire form.
6. `verify` is the position of the intent's `verify_intent`, and `span` the positions of its built
   instructions (4.6).
7. `prepare` compiles a v1 transaction (SIMD-0385), with the compute unit limit and the loaded data
   size from the simulation. A provider's transaction keeps its own version.
8. A `digest` step holds `digest` in place of `transaction`, and a `message` step holds neither.
   `land` is `inOrder`, or `bundle` with `tipLamports`.

### 4.2 Recipes and the builder ABI

| Kind | Form | Use |
| :-- | :-- | :-- |
| `program` | A builder instruction, simulated | The preferred kind |
| `static` | Accounts and instructions as data | A program with no builder, for an operation unlikely to change |
| `remote` | An HTTP endpoint (4.16) | Offchain search, such as a swap route, or a provider that must sign |
| `shielded` | The statement of a spend in a named privacy protocol (4.17) | A private transfer |
| `flow` | Steps, each an intent of another interface (4.19) | An operation of more than one transaction |
| `read` | Each output as bytes of an account (4.20) | A point read, such as a token balance |

SDP builders and static implementations stand in until a protocol ships its own builder, and SDP
then deprecates them (4.10).

**Selection.** A UI picks the implementation for an intent with `applies`: at most 4 hints, which
all must hold. `prepare` and `verify_intent` enforce each hint.

| Hint | Form |
| :-- | :-- |
| Owner | `{ "account": "{inputs.mint}", "owner": "…" }` |
| Owner and discriminator | The owner, and data that starts with `"discriminator"`, at most 8 bytes |
| Input present | `{ "value": "{inputs.memo}", "present": false }` |
| Input equals | `{ "value": "{inputs.mint}", "equals": "11111111111111111111111111111111" }` |

`implementationsFor` returns each approved implementation with a status: `applies`,
`doesNotApply` (a hint fails), `invalidInputs`, or `unknown`. An implementation refuses an optional
input that it does not read.

**Values.** A string that is exactly one reference names a value: `"{inputs.memo}"`,
`"{outputs.shareMint}"`, `"{payers.rent}"`, `"{accounts.vault}"`, or `"{builder.bumps}"`. Any other
string is a literal, and `{{` and `}}` are literal braces.

| Address source | Form |
| :-- | :-- |
| Value | `"{inputs.to}"`, `"{payers.rent}"` |
| Static | A base58 literal |
| PDA | `{ "pda": { "program": "…", "seeds": [ segments ] } }` |
| ATA | `{ "ata": { "owner": "…", "mint": "…", "tokenProgram": "…" } }` |
| Has one | `{ "hasOne": { "account": "{accounts.vault}", "owner": "…", "offset": "8" } }`: 32 bytes of an earlier account that `owner` owns |

| Segment | Form |
| :-- | :-- |
| Literal | `{ "value": "02000000", "encoding": "hex" }` |
| Reference | `{ "value": "{inputs.amount}", "encoding": "u64le" }` |
| Account bytes | `{ "read": { "account": "…", "owner": "…", "offset": "44", "length": "1" } }`, at most 32 bytes |

Encodings are `u8` to `u128le`, `i8` to `i128le`, `bool`, `address`, `utf8`, `borsh`, and `hex`.
`utf8` writes no length. `borsh` takes every type, and is the only encoding for an optional value.
`hex` is for literals only. A discriminator is a literal. The compiler rejects an encoding too small
for the type.

**Limit of the static language.** It has no conditions, loops, variable-length lists, or extension
checks. A reused discriminator with a new meaning passes the simulation, within the postconditions.

**Builder instruction.** The ABI is the `no_std` crate `sdp-intents-spec`. `sdp-intents-builder`,
over pinocchio, writes the results. SDP builders use Anchor v2, which reads arguments as borsh.

1. Accounts: the implementation's accounts, then those of earlier `MoreAccounts` rounds.
   `MoreAccounts` is only for data that the static language cannot read, such as a TLV extension.
2. Every account is readonly, and none is a payer. A built instruction names the rent payer with
   `PAYER_RENT_PLACEHOLDER`, only in a funder slot. No instruction names the fee payer. In hashed
   mode the rent payer follows as the last account, and the library writes its address in place of
   the placeholder.
3. Data: the implementation's segments. `{builder.bumps}` passes the builder's bumps as a borsh `Vec<u8>`.

| Mode | When | Result |
| :-- | :-- | :-- |
| Staged | Stack height 1: only a simulation sends it | The full result in a scratch account, with a `ResultPointerV1` in return data |
| Hashed | Under CPI from `verify_intent` or a wallet | A `HashedReadyV1` in return data: the SHA-256 of the instruction section with the rent payer's address, then the outputs |

The simulation first creates the scratch account, 10,240 bytes that the builder owns, with no key
and no rent.

**Builder library.** One handler serves both modes:

```rust
pub fn build_transfer_v1(ctx: &mut Context<BuildTransferV1>, amount: u64, memo: Option<String>, bumps: &[u8]) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildTransferV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;
    let Some(hook_accounts) = build.require_accounts(&hook_addresses)? else {
        return Ok(build.finish()?);
    };
    let destination = build.create_associated_token_account_idempotent(to, mint, &TOKEN_2022)?;
    build.transfer_checked(&TransferChecked { destination: &destination, /* … */ })?;
    Ok(build.finish()?)
}
```

1. `require_accounts` returns `None` when the caller did not pass the accounts, and `finish` then
   writes `MoreAccounts`. In hashed mode a missing account is an error.
2. `refuse(code, message)` writes `Refused` in staged mode and fails in hashed mode.
3. `program_address` and `associated_token_address` search for the canonical bump in staged mode,
   and `Ready` returns the bumps in order. In hashed mode each takes the next stated bump, with the
   canonical check of 4.6. A missing, non-canonical, or left-over bump fails the builder. The search
   is in the `offchain` module, which does not compile for Solana.
4. A funder slot is the payer of a library create (`create_account_funded_by_payer`, its seeded
   form, and the ATA creates), or a slot that a reviewed program states (`payer::PayerProgram`,
   sealed: Squads v4, ORE Stake, and the registry). `payer_for::<P>()` names the rent payer for
   `P`. `Build::instruction` fails with `PayerOutsideFunderSlot` for the placeholder in any other
   slot, or in a role other than a writable signer. A System create funds the rent-exempt minimum
   of its space, from the rent sysvar.
5. `account::slot` and `token::token_slot` read an account as `Uninitialized`, `Initialized`, or
   `Foreign`. An account that the System program owns with no data is `Uninitialized`, whatever its
   lamports: anyone can send lamports to an address, and an ATA, Anchor, or steel create allocates
   and assigns over them. A builder never asks an account's lamports whether it exists. A System
   create still refuses an address that holds lamports.

**Result layout.** Every type is alignment-1 pod, read in place.

```rust
pub const RESULT_READY: u8 = 1;
pub const RESULT_MORE_ACCOUNTS: u8 = 2;
pub const RESULT_REFUSED: u8 = 3;
pub const RESULT_HASHED_READY: u8 = 4;
pub const PAYER_RENT_PLACEHOLDER: [u8; 32] = *b"sdp-intents/payer/rent\0\0\0\0\0\0\0\0\0\0";

#[repr(C)] pub struct ResultPointerV1 { pub kind: u8, pub account_index: u8, pub offset: PodU32, pub len: PodU32 }
#[repr(C)] pub struct ReadyHeaderV1 { pub num_instructions: u8, pub num_signers: u8, pub outputs_len: PodU16, pub num_bumps: u8 }
#[repr(C)] pub struct InstructionHeaderV1 { pub program: [u8; 32], pub num_accounts: u8, pub data_len: PodU16 }
#[repr(C)] pub struct AccountMetaV1 { pub address: [u8; 32], pub role: u8 }
#[repr(C)] pub struct HashedReadyV1 { pub kind: u8, pub instructions_hash: [u8; 32], pub num_instructions: u8, pub num_signers: u8, pub outputs_len: PodU16 }
```

| Result | Bytes |
| :-- | :-- |
| `Ready` | Header, the outputs in borsh, 32 bytes for each signer, one byte for each bump, then the instruction section: for each instruction, its header, its `AccountMetaV1` entries, and its data |
| `MoreAccounts` | A count, then 32 bytes for each address. At most 4 rounds and 64 accounts. |
| `Refused` | Code length, message length, the code, and the message |

Return data holds 1,024 bytes, so the signers and outputs of `HashedReadyV1` fit in 987. A changed
call is a new instruction, such as `build_deposit_v2`.

### 4.3 Trust

| Recipe | Trusted as |
| :-- | :-- |
| Static | Data in the registry |
| Program | Code, with its upgrade authority |
| Remote | An operator (4.16) |
| Shielded | The spender's client, which builds and proves the spend, within the pool and the assertions (4.17) |
| Flow | Each step as its own recipe. A program or remote flow also trusts its builder or endpoint to pick useful steps (4.19). |
| Read | As its kind (4.20) |

The postconditions and the payer rules (4.5) bound the instructions of every recipe. Outputs and
refusals trust the recipe, except an output that the implementation binds to an account. The
planner and `verify_intent` refuse a build that returns another address for it. The message comes
from the implementation, and the display from the interface.

**No pins.** Trust in an implementation includes its builder's upgrade authority, and a pin would
stop `prepare` at each upgrade. A customer that requires fixed code accepts only builders with no
upgrade authority. The plan records each builder.

### 4.4 Simulation and RPC

The planner runs `prepare` with no IO, and returns each fetch, simulation, and remote call for its
caller to answer. The client answers over RPC. The service answers from an account cache, and
simulates in LiteSVM over it, or with `simulateTransaction` under `--simulate-on-rpc`. LiteSVM runs
every feature, so a feature that the cluster has not activated can change a result.

**Plans.** The planner plans one step of a flow at a time (4.19), and each intent of a step in
order, as one segment. Each simulation runs the earlier segments first. A segment simulates with a
placeholder rent cap, and the planner then writes the measured cap, the only byte that differs from
the landed transaction. The last simulation sets the budget.

**Projected state.** A ring spend can run in one program instruction with the intents after it. Its
proof binds them, so it cannot run first in a simulation (4.17). The planner then starts each
simulation from the state that the spend's public legs leave: each withdrawal adds its amount to the
leg account's token account or lamports, and each deposit subtracts it. The planner derives nothing
from the intents that follow. Only the service's simulator can set that state. `check_intent`
rebuilds each intent against the real state, so a wrong projection fails the transaction.

**RPC.** Every read goes through the cache. Concurrent reads of one account share one fetch, which
a task of the cache runs, so a request that goes away never leaves it half done. The cache never
stores a failure, and it dates each account from when its read was sent.

1. At start, and then every 30 seconds, the service lists the registry. It follows the
   organizations and indexes, and the programs and fixed accounts that the approved
   implementations name, with their program data. It pins each version account, which never
   changes while it exists. The list routes read that listing through the cache, so no request
   calls `getProgramAccounts`. `/health` answers `ok` once the first listing is read.
2. The planner's first fetch asks for what the recipe needs, every account that it resolved, and
   the clock, which the service does not follow.
3. Each further `hasOne` level, and each builder round, adds one call.

| Flow | `getMultipleAccounts` | Simulations |
| :-- | :-- | :-- |
| SPL Token transfer | 1 | 1 |
| USDC and SOL transfers in one plan | 2 | 2 |
| Kamino deposit | 2 | 3 |

`simulation.unitsByInstruction` gives each instruction's compute units from the final simulation's
logs, or `null` for a builtin program.

**Bounds.** A request cannot add to the state that outlives it, and cannot spend more than its route
allows. Only the start-up read holds the cache's `Follower`, so a request handler cannot follow,
pin, or list an account.

| What | Bound |
| :-- | :-- |
| RPC calls | Each route has a budget: 200 for a plan, a step, a verify, or `matches`, 60 for a read, and 20 for a lookup. A call past it fails before it reaches the RPC, with `422 rpcBudget`. |
| Requests at once | 64. Past it the router answers `503 busy` at once, and after 90 seconds `504 timeout`. |
| Cached accounts | 256 MiB, least recently read first. The followed and pinned accounts stay. |
| Followed accounts | One websocket for all. 4,096 accounts from the start-up read, which refuses more, and the 64 programs that simulations ran most recently. |
| LiteSVM | A new one after 512 MiB of written accounts. |
| History | An event search reads 2 pages and 20 transactions. A witness search reads 2 pages. |
| Remote answers | 2 MiB (4.16). |
| Private bunker (4.17) | 2 chain reads at once, each at most 10 pages and 200 new transactions of a history that the service keeps, and 4 circuit files streamed at once. |

### 4.5 Signers, payers, and verification

| Signer | Declared in |
| :-- | :-- |
| `input:<name>` | An interface input with `"signer": true` |
| `payer:fee`, `payer:rent` | The plan request |
| `builder` | A builder's `Ready` result: a new account that the service signs for |
| `provider` | A provider's signed transaction (4.16) |

`verify` simulates the final transaction and checks:

1. Each postcondition of the interface and the implementation.
2. `noOtherOutflows`: no balance of a signer input goes down except as a postcondition allows.
3. No owner, delegate, or close authority of a signer input's token accounts changes, with no
   postcondition needed. `delegates` and `noDelegate` (4.15) are the only exceptions.
4. The fee payer loses at most the fee, a bundle's tip, the rent cap, and the SOL that an outflow
   postcondition lets it send.
5. No instruction names a payer or a signer input, except as the fee payer, as the funder of a new
   account or an ATA create, or where the interface requires that signer.

Rules 4 and 5 and `invokesOnly` replace Kora's sponsorship checks and Earn's `sponsoredPrograms`.
An implementation's cluster replaces `assertPlanTargetsCluster`.

**Assertions.** Lighthouse (`L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95`, immutable) checks the
postconditions onchain. The planner and `verify_intent` build its instructions with
`sdp-intents-lighthouse`.

1. The guarded accounts are those that a built instruction names writable, the fee payer, and
   those that the span names readonly and another instruction makes writable. A transaction makes
   an account writable in every instruction, so the span can write those too.
2. Before the built instructions, `MemoryWrite` copies each bounded value: lamports, a token
   amount, bytes 32 to 165 of a token account (owner, delegate, and close authority), or the
   authority fields of a mint, a stake account, a nonce account, or a program's data account whose
   authority is a signer input (rule 3).
3. After them, `AssertAccountDelta` fails unless each value moved within its bound. A new ATA gets
   `AssertTokenAccount` on its amount. A System account that exists and signs in the span gets
   `AssertAccountInfoMulti` on its owner and its data length, so the span cannot assign it to
   another program or allocate it with the key's signature. `MemoryClose` returns memory's rent.
4. No built instruction calls Lighthouse or names the memory account, which holds the snapshots.
5. The rent cap is the rent-exempt minimum of each account that the simulation shows as new, and
   no more than the rent payer loses in the simulation, less its fee. Another signer, such as an
   owner that a program charges, can fund a new account. The cap is in `verify_intent`'s data and
   in the message.

Lighthouse cannot sum several accounts, so a token flow is bounded on one account of its owner.

**Rendering.** The message is restricted ASCII on one line (4.1, note 4). It names a token by mint
address, because anyone can name a token "USDC", unless the signer's own book labels it. It renders
an amount in decimal units. The display can use token symbols.

**Names.** An implementation can name addresses that it derives, so that the message prints a label
in place of a base58 address. Each entry of `names` is an address, a `pda` or an
`{accounts.<name>}`, and a label template that names only inputs:

```json
"names": [{ "address": { "pda": { "program": "SQDS4…", "seeds": ["multisig", "{inputs.multisig}", "vault", 0] } },
            "label": "the multisig's vault 0" }]
```

Each renderer, the registry included, derives each address itself and prints the label for an
`address` value that equals it, so a label comes from the approved document. The outer message's
names also apply to each nested message.

**Labels.** A signer's book names addresses that no recipe derives, such as `USDC` or `Treasury`. A
label that another party can change is an attack on the signed text: a swap's publisher could
relabel a worthless mint `USDC`. So the two uses stay apart:

1. A user's book is the only source of labels in a message. Its labels apply to every message that
   the signer reads, nested ones included, ahead of the implementation's names. So a member's vote
   reads `transfer 1 SOL from treasury to Bob`, where `treasury` replaces "the multisig's vault 0".
2. An organization's list only suggests values to UIs. An interface names one in `suggestions`, and
   an input names a kind of entry in `labelKind`, such as `"labelKind": "vault"`. No message prints a
   list's labels.

A book and a list are the registry's `LabelsV1` account, at `"labels"`, the owner, and the SHA-256 of
the name. A user's book has the empty name. A book holds each address once and each label once. A
label is at most 30 printable ASCII characters without `|`, `{`, or `}`, so it is shorter than any
address. A kind is lowercase letters, digits, and `.`.

`solana.org/labels.add` writes a book. Its inputs are the owner and three arrays of one length: the
addresses, the labels, and the kinds. The addresses are an array, so its message prints each one in
full: `label [EPjF…Dt1v (in full), …] as [USDC, …]`. Copying a list into a book is a snapshot, so
the list's later edits never reach the book.

A plan request names the signer's book in `labels`. The planner and a signer's verifier render with
every entry of the book, and an entry whose address the text never prints changes nothing. Each entry
whose label the text holds becomes a hint, the entry's index. `check_intent_digest` takes the book and
the hints and builds the same names, so it renders the same text. A label that appears by chance
costs a hint and changes no text. The book costs its
address twice, as an account and in the data, and each label 2 bytes. A label of 4 characters in
place of an address saves about 40 bytes of the text.

### 4.6 Verification in the transaction

Each intent is one segment:

```
[verify_intent] [MemoryWrite × S] [built × N] [assertion × M] [MemoryClose]
```

`verify_intent` is an instruction of the registry program, top-level, before its span.

- Accounts, all readonly: the instructions sysvar, the payers, both indexes, both version
  accounts, the implementation's accounts, a builder's extra accounts, and the guarded accounts. A
  flow step adds the flow's implementation version as the last account.
- Data: the intent, the builder's roles, the outputs, the implementation's bumps, and the builder's
  bumps, each a borsh `Vec<u8>`. Then the layout: the rent cap, the counts of guarded accounts,
  snapshots, built instructions, and checks, and the expiry. Then a flow step's context, as a
  borsh `Vec<u8>`: its position and the flow's intent, with each input that the step does not
  show blanked (4.19).

`verify_intent` refuses an output or a count that differs from what it derives, any call after the
expiry, and a step that is not its flow's. It checks:

1. The registry owns both indexes and both version accounts, and they name the intent's documents.
   The version is approved, and so is a flow step's flow. The `applies` hints hold.
2. Each account of the implementation resolves to the account at its place.
3. Static recipe: it builds the instructions once and compares each with its place in the span,
   byte for byte.
4. Program recipe: it calls the builder in hashed mode with the rent payer, serializes the span as
   it is, and compares the hash. Nothing maps back, so an owner can also pay the rent. Each output
   that the implementation binds must be the address of its account.
5. Remote recipe: it checks the assertions and each built program against `invokesOnly` (4.16).
6. It builds the Lighthouse instructions from the postconditions and the guarded accounts as they
   are at that point, and compares each with its place.
7. Each account's signer flag in the sysvar is the one of the union of its roles in the span. A
   signature that another instruction raises fails, because the span could use the key's authority
   and no postcondition of the intent bounds it. A raised write makes the account guarded (rule 1
   of the assertions).
8. Each intent output's witness builds the instructions that the output hashes (4.7).
9. A step of a flow: the intent names the flow implementation, the outer intent's SHA-256, and the
   step. `verify_intent` gets the outer intent and checks its hash. With `check_step_binding` in
   `spec`, it checks that the flow names this step's interface and implementation at that
   position, and that each step input equals what the flow binds from its own inputs, payers, or
   literals. The signer's verifier runs the same check. A value that a static recipe binds from an
   earlier step's output is derived again, and a value that a builder returned is taken as the step
   states it. That binding is not built (10).

A span that runs past the transaction fails, and so does a span that holds a registry instruction
that checks intents (4.10). A state change between `prepare` and landing fails the transaction.

**Bumps.** Only the canonical bump is supported, and the plan states the bump of each PDA and ATA.
`verify_intent` derives each address with one SHA-256, and checks that the hash is off the curve and
that the hash of each higher bump is on it, about one extra pair. Any other bump fails the plan, and
the signer's verifier refuses it (`NonCanonicalBump`). A search costs 1,500 compute units for each
bump that it tries.

**Cost.** `verify_intent` reads the registry's documents without the checks of `parse`, which
`publish` already ran. It builds the implementation's instructions once, and each expected
Lighthouse instruction on the stack. For an SPL Token transfer it costs about 32,600 compute
units. The whole transaction to a receiver with an ATA costs about 62,300: Lighthouse uses 20,100,
and the idempotent ATA create and the transfer use 9,000.

**Signer.** A signer renders the message, the flow part included, from the transaction and the
registry, never from the service. The planner's `verify_transaction` does it with no IO,
`Client::verify_message` over RPC for any transaction version, and `@sdp/intents-verifier` in
WebAssembly against the signer's own RPC. A legacy or v0 fee is the unit price times the limit,
rounded up. Each instruction outside every span shows as unverified.

**Limits.**

1. Without `verifyIntent`, an intent has no onchain form, and the signer trusts the service for the
   instructions. Without `assertions`, the postconditions hold only in the simulation.
2. Outputs trust the builder.
3. A step of a program or remote flow proves its own intent. Its flow part proves only which flow
   picked it (4.19).

### 4.7 Onchain execution

A multisig wallet with a PDA vault can run static and program recipes, and static flows. Its signers
approve the message once, in place of a transaction. `execute` verifies the supplied instructions, signs with the vault, and checks the postconditions. A compromised SDP API can
then propose, and cannot move more than the postconditions allow. clear-msig
(`github.com/ChewingGlass/clear-msig`) is prior art.

For a static flow, the wallet stores the approved outer intent, and anyone calls `execute_step` to
run the next step (4.19) with no further approval. A remote recipe, a program or remote flow, and a
flow with a private balance condition have no onchain form. A builder upgrade between approval and
execution changes what runs, within the postconditions. The wallet must not enable CPI Guard,
because a PDA signs only by CPI.

**`check_intent`.** `verify_intent` reads only top-level instructions. A program that signs an
intent's instructions for a PDA, such as the ring program of 4.17, calls `check_intent` with the
built instructions as data, each account an index into its own accounts, and the other arguments of
`verify_intent`. It checks static and program recipes. Lighthouse refuses to run under CPI, so the
caller reads each guarded account, runs the instructions, and passes what it read to
`check_intent_after`, which evaluates the same guards. A built signer must be a payer, a signer
input, or an account that the builder creates.

**Bunker.** A bunker (`programs/bunker`) is the simplest such wallet. Its one owner signs text in
place of transactions, and a wallet such as Solflare shows the text as it signs. The vault, a PDA
with no data, holds the funds, and anyone sends and pays.

```
[bunker.execute_compact { invocation, issued_at, signature }]
[bunker.execute_compact_with_fee { amount, invocation, issued_at, signature }]
```

1. The bunker expands the compact invocation. It reads the document IDs from the supplied registry version accounts.
2. The registry's `authorize_intent` checks the recipe, approvals, outputs, witnesses, and instructions with the existing `check_intent` checks.
   It renders the canonical intent text and verifies the owner's Ed25519 signature with `brine-ed25519`.
   The bunker supplies the owner from its state and the reconstructed rent, relay fee, and bunker suffix.
   The registry verifies the concatenated text directly. It returns no text and needs no return account.
   A message can exceed the 1,024-byte CPI return-data limit.
3. The suffix names `Network: <cluster>`, then a blank line.
   `Nonce:`, `Valid from:`, and `Expires:` follow on separate lines.
   The bunker reads the nonce from its state. The nonce increases after authorization, so the text runs once.
4. Clock must be at or after the signed start and strictly before expiry. The duration must not exceed the wallet policy.
   The default maximum is 300 seconds. The owner can set another positive duration, including 86,400 seconds.
   The policy bounds the declared validity window. It cannot prove when the owner created the signature.
   Public bunker messages no longer require SlotHashes. A 24-hour message can execute after the old slot window ends.
5. The bunker runs the supplied inner instructions as the vault, then calls `check_intent_after`.
   The registry still verifies these instructions. Builders need no new return format or return account.
   The vault can pay account rent within the signed cap. A signed fee can reimburse a relay.
6. The text uses the vault's book or no book. A changed label changes the canonical text and invalidates the signature.

**Compact invocation.** The transaction omits the full signing text and the two 70-byte document IDs.
It also omits the portable intent header. Expansion restores the canonical version 1.0 header with no extensions.
The approval indexes remain readonly accounts. The interface index approves the implementation, and the implementation index approves its version.
The two version accounts remain the source of the published schema and recipe.

Public-key inputs, including address arrays, become readonly accounts unless the instruction already requires another role.
The encoder substitutes matching public-key bytes with account references throughout the invocation.
Relay mint and recipient keys come directly from the payment accounts. They do not appear again as fee arguments.
The transaction stores each unique account key once. Repeated account positions still require their account-index bytes.
Opaque instruction data remains unchanged after expansion.

The `sdp-intents-bunker-wire` format starts with a version byte of 1 and a little-endian expanded length of two bytes.
Tags 0 through 127 introduce one through 128 literal bytes. Tags 128 through 254 reference accounts 0 through 126.
Tag 255 introduces a full one-byte account index. The account table is the remaining check accounts, in order.
The expanded payload starts with a two-byte intent-tail length, then the intent tail and the remaining `CheckArgs` fields.
Expansion restores the registry discriminator, portable header, and IDs before the existing registry parser reads the check.
The decoder rejects unsupported versions, missing account references, length mismatches, and checks larger than 8,192 bytes.
The chunk reader borrows the encoded bytes and account keys. Bounded expansion materializes the existing registry CPI format.
Compaction and proposal-history decoding add no RPC requests. Proposal discovery reads the stated input from the compact payload.

Local fork samples retain the same account counts and readable signing messages:

| Operation and relay fee | Previous transaction | Compact transaction | Previous bunker data | Compact bunker data |
| :-- | --: | --: | --: | --: |
| SOL transfer, SOL fee | 1,550 bytes | 766 bytes | 986 bytes | 202 bytes |
| USDC transfer, SOL fee | 1,773 bytes | 954 bytes | 1,042 bytes | 223 bytes |
| SOL transfer, USDC fee | 1,738 bytes | 897 bytes | 1,043 bytes | 202 bytes |

The relay tests also execute a signing message longer than 1,024 bytes and check address-array references.
They reject changed text, input accounts, fee terms, rent caps, unsupported formats, and replays.
An insufficient fee balance rolls back the action. Existing Squads tests cover stated intents, witness discovery, and changed labels.

Compact execution is the only public bunker execution path. The duplicate `execute` and `execute_with_fee` instructions are removed.
Private ring instructions retain their existing format and SlotHashes policy. They use the separate shared private wallet.

`sdp-intents-inner-intent` holds rules 5 and 6 for every program that runs an intent as its PDA.
`InnerIntent::as_pda` takes the PDA's seeds, a `SignedTextPolicy`, and a `RentPolicy`.
It refuses the PDA as a fee payer and any book that the policy does not allow.
`ExternalOnly` also refuses the PDA as a rent payer. The private ring retains this policy.
The bunker uses `SignedByOwner`. Its signed text binds ` | rent up to <amount> SOL from <vault>`.
Vault-funded rent requires onchain guarantees. The bunker reconstructs the clause from the actual check arguments.
`check_intent_after` enforces that cap. The request defaults the rent payer to the vault unless another payer is explicit.
Only a registry check makes a `CheckedIntent`, and only
a `CheckedIntent` runs. The bunker allows the vault's book (`PdaBook`). The ring program of 4.17
allows no book (`NoLabels`), because anyone can write the buffer's book through `execute`.

An SPL transfer costs about 121,500 compute units, of which rendering is about 37,000. The
signature check adds about 33,600 for a 360-byte text, and grows with the text, because the
program hashes SHA-512 itself: mainnet has no `sol_sha512` syscall yet. The text's cluster is a
build feature, as the registry's is. Public inputs and execution-time chain state determine the canonical text.

A bunker request identifies the spending vault, without its owner's key:

```json
{
  "spec": "sdp-intents@1.0",
  "kind": "plan",
  "wallet": { "address": "<vault address>", "type": "bunker" },
  "execution": { "type": "relay", "relay": "local-kora" },
  "intents": [{ "interface": "…", "implementation": "…", "inputs": {} }]
}
```

`type` selects the wallet resolver. It grants no authority.
The service reads `WalletLookupV1` at seeds `["wallet", vault]`, owned by the bunker program.
The lookup stores version 1, the owner, the canonical bump, a four-byte maximum message age, and two zero reserved bytes.
Its data takes 40 bytes after the eight-byte discriminator.
`register_wallet` creates the lookup with account constraints that bind the bunker state, owner, and canonical vault.
Anyone can fund registration. Registration cannot change the authority or move vault funds.
The service derives the vault and bunker state from the stored owner and checks their relationship.
It validates the bunker state's program owner, discriminator, and stored authority.
Only this resolver constructs the authority used for signing. Client progress never supplies a trusted authority.

Setup uses `POST /v1/wallets` with `{ type: "bunker", owner, execution }`.
It creates the bunker state if absent and registers the lookup. Existing valid registration returns without a transaction.
Without relay execution, setup takes `payers.fee` and returns an unsigned transaction.
The owner's key is required for setup only. Normal operation requests identify the vault.

`POST /v1/intents` returns a `sign` step with `signs: "text"` and the resolved authority address.
The owner signs the text and sends its signature to `continue`.
With relay execution, the service builds, validates, signs through Kora, and submits the transaction itself.
It records the submission and advances the flow. The response includes `transactions: [{ step, signature }]`.
The client receives a result, a wait, or the next operation's authorization. It receives no relay dispatch hint.
Without `execution`, the service returns the transaction for `payers.fee` to sign and submit.
That transaction has `checkedBy: "bunker"` as display metadata. The fee payer checks the transaction's relay shape itself.
Progress uses version 2. Version 1 progress and the former `signer: { bunker: owner }` request are rejected.

**Wallet message lifetime.** `WalletLookupV1` stores `max_message_age_seconds` in four former reserved bytes.
A stored zero means 300 seconds. Existing 48-byte accounts need no migration or additional rent.
The service defaults `options.validForSeconds` to this policy. A caller can request a shorter duration.
The service refuses a longer request. The program checks the signed duration against live policy at execution.
The fixed fourth execution account is the canonical wallet lookup, replacing SlotHashes. No additional account is required.
An absent canonical lookup uses the five-minute default for direct SDK calls.

`configure` takes the new maximum, start time, expiry, and owner signature. It writes only the user's lookup and nonce.
The text names the full vault address, new duration, cluster, nonce, and validity window.
The current policy bounds the settings authorization. The program increments the nonce when the setting changes.
This invalidates all pending messages, including pending settings changes. Replays cannot restore a previous policy.
A zero setting, future start, expired authorization, wrong signer, or changed duration fails without a state change.

`POST /v1/wallets/{vault}/settings` prepares and submits a change with two explicit request kinds:

```json
{ "kind": "prepare", "maxMessageAgeSeconds": 86400, "execution": { "type": "relay", "relay": "local-kora" } }
```

The response has `kind: "sign"`, `text`, and `authorization`. The owner signs `text` and submits:

```json
{ "kind": "submit", "authorization": "<returned authorization object>", "signature": "<base58 signature>" }
```

The final response has `kind: "done"`, `signature`, and `transaction`.
Relay execution submits through local Kora. Kora sponsors this small wallet maintenance transaction, as it sponsors setup.
The gateway admits only the canonical signed configuration. The onchain program still verifies the owner's signature.
Wallet execution uses `payers.fee` instead and returns a transaction for that payer to submit.
Metadata includes `maxMessageAgeSeconds`. The playground wallet menu offers presets and a custom duration in seconds.
The page reconstructs the settings text before signing and checks its vault, duration, and validity window.

**Optional relay fee.** `execute_compact_with_fee` adds an exact payment from the vault to a relay.
Its signed text adds ` | paying transaction fee of <amount> SOL to relay <address>` before the bunker suffix.
A token fee instead names `<amount> base units of token <mint>`. The full mint and recipient addresses are signed.
The instruction runs the checked intent, then pays the fee. Either both succeed or neither changes state.
`execute_compact` runs without a relay fee.

SOL payments use a System transfer signed by the vault PDA. Token payments use `TransferChecked`.
The source must belong to the vault; the destination must belong to the signed recipient.
The program checks the token accounts after the intent's CPI and measures the payment's received amount.
The destination must receive the exact amount. Transfer-fee tokens and hooks needing extra accounts are unsupported.
The fee is separate from the intent's postconditions and rent allowance.
The vault can pay account rent, but cannot pay the network fee.

The local playground can use Kora through `--bunker-kora`, with a fixed fee amount and mint.
Kora's built-in paid path checks SPL payments. This gateway instead admits one `execute_compact_with_fee` with its exact quote.
It also permits an `open` for that same bunker. Kora uses free pricing and checks its own policies and simulation.
The gateway verifies Kora's signature and unchanged message, then submits through the service's RPC.
The owner signs only text. The quote defaults to 5,000 lamports.
The vault pays operation account rent. Kora funds the initial bunker state and wallet lookup accounts.
The vault needs SOL for rent even when the relay fee uses a token.
If a submitted transaction fails, Kora can still pay its network fee. The vault's reimbursement rolls back.
The pinned Kora build needs `kora-prefund.patch` to reconstruct Anchor's `CreateAccountAllowPrefund` CPI.
The patch preserves the original instruction bytes and account order. Its test covers funded and prefunded account creation.

The gateway reads Kora's signer once at startup.
Wallet resolution adds two live account reads per start or continuation: the lookup, then the bunker state.
The state read also supplies the nonce. Text planning reads Clock once and does not fetch bunker state again. The lookup read also supplies the expiry policy.
Wallet metadata reads the state and lookup in one batch. Setup also reads both in one batch.
An existing registration adds no blockhash read or submission.
A confirmed setup adds one uncached batch read that verifies registration and replaces cached absence.
A confirmed relay submission refreshes its writable accounts in batches before the service advances the flow.
A delayed older read cannot replace a later read from the same slot.
If that refresh fails after confirmation, `confirmedRead` includes the confirmed signature in its error details.
The transaction already landed. The client must retain that receipt instead of starting the operation again.
SOL fee planning adds no account read. Token fee planning adds one live mint read to select the token program.
Each submission adds one Kora `signTransaction` call before the existing RPC submission and confirmation.
Kora's internal RPC work depends on the transaction and its policy.

**Relay threat model.** This is a Critical change under SDLC §2 because it adds onchain fund movement.
The owner-to-planner boundary carries untrusted text and instructions.
The program binds the signature to the fee terms, rent payer, rent cap, and intent.
The wallet hint and progress cross an untrusted client boundary. Neither can supply the signing authority.
The resolver checks canonical addresses, program ownership, account versions, and the stored authority against chain state.
The gateway-to-Kora boundary carries an unsigned transaction. The gateway accepts only its configured payer and exact quote.
Wallet setup uses a separate admission path that requires the exact canonical registration message.
Setup cannot transfer user funds. An abusive local client can spend relay funds on new wallet registrations.
A compromised planner can propose misleading fees, but cannot change a signed fee or bypass the registry check.
A compromised gateway can spend the local relay's funds within Kora's policies. It cannot debit a bunker without signed authorization.
Signed text and transactions are public. Generated local keys and API keys stay in the ignored local test directory.
The PoC does not change the private bunker path. Production use requires the Critical change's security review.

| Dependency | Fails | Lies or goes stale | Disappears |
| :-- | :-- | :-- | :-- |
| Planner and registry | Planning or execution fails atomically | The program checks the signed text against registry output | No new execution |
| Kora | The gateway returns an error | Changed messages or invalid signatures fail; a stale payer needs a restart | No new submission |
| Local RPC | Planning, simulation or confirmation fails | The onchain program still checks authorization; local balances are test data | No new submission or confirmation |
| Token program | The whole execution fails | Only the two known token programs may pay; the program checks the exact credit | No token fee payment |

The service checks the owner's signature before it builds the transaction. The text's nonce and
validity window come from chain state when the step plans. `check_intent` takes no flow context, so a step
of a flow plan has no bunker call, and the call is refused before the owner reads any text. `progress` holds the bunker's call between the
two steps, and a caller that changes it gets a transaction that the bunker refuses.

**Multisig members.** A proposal states the transaction as an `intent` input, whose value is the
inner intent's document. `{inputs.transaction.interface}` and `{inputs.transaction.implementation}`
are the registry's version accounts of the documents that it names. The implementation passes them
to its builder, with the document as an argument. The builder reads both documents, resolves the
inner intent over `MoreAccounts` rounds, and builds a static recipe with the engine. A builder under
CPI returns only a hash, so for a program recipe the planner simulates the inner builder at the top
level and passes its result as `{builder.intent}`. The multisig's builder compiles that build into
the multisig's instructions.

The registry checks the build, not the multisig's builder. It calls the inner builder by CPI with
the stated payer as the rent payer, and the build's hash and outputs must equal the inner builder's.
The stated payer is the account of the builder's call that the implementation marks `statedPayer`,
here the multisig's vault 0. A static recipe's build must hold the outputs that the engine binds.
The inner builder can be the registry itself, because the runtime lets a program call itself, and
refuses a call back into the registry from the multisig's builder. `verify_intent` also checks that
the inner implementation is approved. The message shows the inner implementation's message with the
build's outputs, such as an upgrade's executable hash.

A stated intent can be a static flow whose steps fit one transaction, such as
`bpf.program.release`. The build holds each step's intent and build. When the flow binds every input
of a step to its own inputs or literals, the build holds only the step's exact versions, and the
builder, the registry, and the planner derive the intent with one function (`DerivedStepIntent`).
A build names each address of its instructions by one byte, an index into the step builder's call,
the stated payer, and the step implementation's addresses, which the registry expands before it
compares the hash. The multisig's builder checks that each step is the flow's step with the inputs
that the flow binds and the flow's options, and refuses a step with a `ready` condition.
`verify_intent` checks that the flow's and each step's implementations are approved. The message is
the flow's outcome, then each step's:

```
propose Squads transaction 2 of <multisig> as <bunker vault>: release: 1: upgrade program <program> to the executable whose SHA-256 is <hash>, from buffer <buffer>; the verify record of the multisig's vault 0 names <repository> at commit <commit>; the buffer's lamports return to the multisig's vault 0, then 2: set the IDL of program <program> to ... bytes whose SHA-256 is <hash>, from metadata buffer <buffer>; the registry checks it again when it runs
```

An approval or an execution names a stored transaction. Its `intent` output is the SHA-256 of
that transaction's instructions in message form, where each account takes the union of its roles.
The stored checks, the `verify_intent_v1` instructions of 4.7.1, change nothing, so the hash leaves
them out. Its `checks` output says what checks the transaction when it runs: the registry, through
those checks, or nothing.
The transaction carries a witness: the intent that builds those instructions, and its accounts.
`verify_intent` and `check_intent_message` build the witness as `check_intent` builds any intent,
compare its message form with the output, and render its outcome where the message names the
output. A stated flow's witness holds each step as a part, and the parts' instructions together
must hash to the output.

For a transaction that an intent proposed, the service reads the witness from the first stored
check, with the vault as the rent payer. Any other transaction needs the caller's witness. A member,
or a bunker's owner, reads what the vote is for:

```
solana.org/squads.v4.approve@1.0.0

approve Squads transaction 1 of <multisig> as <bunker vault>: transfer 1 SOL from the multisig's vault 0 to <recipient>; the registry checks it again when it runs

Checked: guarantees, instructions
Network: Mainnet

Nonce: 0
Valid from: <UTC time>
Expires: <UTC time>
```

A config transaction changes the multisig itself. `multisig.proposeAddMember`,
`proposeRemoveMember`, `proposeThreshold`, and `proposeTimeLock` are static recipes.
`multisig.approveConfig` and `executeConfig` output the change in words. The builder refuses a
spending limit, because its execution needs the limit's accounts. Squads takes the payer of
`config_transaction_execute` only for an action that adds a member, and grows the multisig from it
only when the members do not fit. The builder names the rent payer only for that growth, the member
when the members fit, and no payer for other changes.

`multisig.propose`, `approve`, and `execute` name no multisig. Squads v4 implements each with
`squads-builder`. Another multisig version is another builder, with no change to the bunker or the
registry.

1. A stored transaction holds a check before each intent's instructions (4.7.1), and no guards.
   Nothing checks the inner postconditions when it runs, so a nested message states its outcome
   only, and the members review the stored transaction.
2. A witness or a stated intent has a static or a program recipe, or is a static flow of them. It
   holds no intent, and its builder names no signer. A stated intent's message names no account
   and no payer.
3. A stored transaction that loads keys from lookup tables takes a `MoreAccounts` round for the
   tables. Its account indexes run over every table's writable keys, then every table's readonly
   keys. `vault_transaction_execute` takes the loaded accounts table by table, writable then
   readonly. `ResolvedKeys` (`sdp-intents-engine`) owns both orders. A proposal loads keys from the
   proposer's tables (4.7.1). The builder refuses a proposal that does not fit one Squads
   transaction. Batches wait for a design of approvals across transactions.
4. An approval with its witness is about 1,560 bytes, so it needs a v1 transaction.
5. A proposal of `bpf.program.release` is 3,948 bytes, 3,465 when its stored message loads keys
   from a table, and a bunker's proposal is 2,993. Each fits a v1 transaction's 4,096 bytes. The
   tests refuse to send a larger transaction, because LiteSVM runs one of any size.

**Program administration.** `program.upgrade` runs the upgradeable loader's `Upgrade` from a buffer
(`bpf.program.upgrade`). `program.setIdl` runs the program metadata program's `SetData` on the canonical
account of the seed `idl` (`pmp.program.setIdl`). Both builders read the buffer, so the message
names what lands: the SHA-256 of the executable with its trailing zeros trimmed, as `solana-verify
get-program-hash` computes it, or of the IDL's stored bytes, with their format. An upgrade's message
also names the repository and commit of the authority's verify record (`otter_verify`). The record
is the authority's claim, which a verified build service checks by a rebuild. Hashing a large
executable costs about one compute unit for every two bytes. The loader sends the buffer's lamports
to `spill`, so the builder refuses a spill other than the authority (`spillNotAuthority`), and the
message says where the lamports go.

#### 4.7.1 Verification stored in the Squads transaction

Status: stage 1 built, with the proposer's expiry, stable builds, and lookup tables. The change is
Critical under SDLC §2, because it changes authorization and onchain logic, and needs a security
review before production.

A **stored check** is a `squads-builder.verify_intent_v1` instruction in the vault transaction. It is
not the registry's `verify_intent`, which runs once in the transaction that proposes or votes. A
proposal stores a check before each intent's instructions, so Squads checks the intent whenever it
executes the transaction, from any client:

```
squads-builder.verify_intent_v1   the intent, its outputs, and the builder's roles
[built × N]
squads-builder.assert_intent      stage 2 only
```

**Execution.** Squads runs `verify_intent_v1` as a sibling of its segment. The check:

1. Authenticates the vault transaction account: its owner, discriminator, and address from the
   stored bump. It reads the stored message with `ResolvedKeys`.
2. Requires the transaction's ephemeral signer 0 as a signer. Squads derives that signer from the
   transaction's address and signs for it only while it executes that transaction. So a check that
   another transaction of the vault stores cannot read this one.
3. Requires that every instruction of the message is a check at the position that its data names,
   or an instruction of the segment after a check. No instruction of a segment calls
   `squads-builder` or names the binding signer.
4. Requires each role in the message to hold the builder's role. A raised write holds, and a raised
   signature fails, except the vault's, which pays as a fee payer does.
5. Calls `registry.check_intent` with the segment's instructions as data, as the bunker does.

The registry stays the only verifier, and `squads-builder` holds no copy of its code. The registry
trusts `squads-builder` to read the stored message faithfully. Bunker → Squads → `squads-builder` →
registry → builder is five frames, the limit. A top-level execute is four. A stated intent whose
builder is `squads-builder` reenters it, so the propose builder refuses it (`reentersBuilder`).

**Wire.** The check's argument is its position and its segment's length, then a body in the form of
`sdp-intents-bunker-wire`, which references the check's accounts (`StoredCheck`,
`sdp-intents-engine`). Each check holds the proposer's expiry, which it passes to `check_intent`.
A stated flow verifies each step as its own
segment. The first check holds the flow's intent, each check holds its step as the flow's build
holds it, and the check derives the step's intent from the flow's implementation version. A vote
checks the steps' binding to the flow through its witness.

**Approval.** A vote checks the coverage of rule 3, and its `checks` output says that the registry
checks the transaction again when it runs. A transaction without checks, such as one from the Squads
app, keeps the caller's witness, and the text says that nothing checks it when it runs.

**Proposer's options.** `multisig.propose` takes two optional inputs:

- `expiresAt`: the Unix time after which every check refuses its segment. The builder refuses a time
  that has passed. The proposal and each vote say when the registry starts to refuse the
  transaction, and a vote refuses it after that time.
- `lookupTables`: tables that the stored message loads keys from. A key that is no signer and no
  program loads from the first table that holds it. Each check names the tables, so that it can
  read the stored message. The builder refuses a table that loads no key, and a deactivated table,
  because its program closes it and the transaction then cannot run.

**Stable builds.** Each check builds its intent again when the transaction runs. A static recipe
always builds the same instructions. A program recipe states `"stableBuild": true` (spec 1.5) when
its builder reads only state that the signer controls, such as a buffer whose authority is the vault.
The propose builder refuses any other recipe (`unstableBuild`), such as a Kamino deposit, which reads
live state. The flag weakens no check: a false claim makes the check fail when the transaction runs.
`bpf.program.upgrade`, `pmp.program.setIdl`, and `sdp.registry.approve` state it.

**Stage 2: guarantees.** Stage 1 checks instructions and outputs, not postconditions. In stage 2,
`verify_intent_v1` creates the snapshot account at ephemeral signer 0 with a transfer, an allocate,
and an assign, so lamports that someone sent there first do not stop it. The vault pays the rent.
The check derives the guarded accounts from the segment and writes their state. `assert_intent`
requires the same signer, calls `check_intent_after` with that state, and closes the account to the
vault. Held guards used `["guards", payer]`, which any later transaction of that payer could reach.
This account belongs to one vault transaction.

**Not built.**

1. Stage 2.
2. A proposal of an unstable build. Stage 2's guards could check its outcome in place of its
   instructions.
3. The document IDs of a stored intent take 140 bytes, which the version accounts could supply.

| Dependency | Fails, lies, or disappears |
| :-- | :-- |
| A definition | Absent, changed, or unapproved: verification fails. |
| A builder | A changed build fails execution. A compromised builder keeps its existing trust. |
| `squads-builder` | Its upgrade authority can make the registry check other instructions. |
| Squads | The vault cannot execute. A compromised Squads can use the vault's authority. |
| RPC or the service | Proposal or approval can fail. The onchain checks decide authorization. |
| A lookup table | Closed: the transaction cannot run. A key at an index never changes, so a table cannot change the instructions. |

The tests (`squads/checked.rs`) execute directly through Squads, and refuse a stored instruction
that the intent does not build, a check that reads another transaction of the vault, a check at
another position, roles that differ from the builder's, a check after its expiry, and an unstable
build. A stored message that loads keys from a table executes, and a table that loads no key is
refused (`squads/lookup.rs`). A release runs five frames deep under a bunker, in LiteSVM and on a
mainnet fork (`e2e/squads.mjs`).

### 4.8 Versions and compatibility

Interfaces and implementations use semver, and a version is published once. An intent can name a
range, which resolves against the head (4.10). `prepare` pins the exact version.

| Change | Interface | Implementation |
| :-- | :-- | :-- |
| Major | An input or output removed or retyped, or a postcondition loosened | A new builder, call, or endpoint, a changed static instruction or flow step, or a loosened postcondition |
| Minor | An optional input added, or a postcondition tightened | A postcondition tightened, or an optional input handled |
| Patch | Message wording | Message wording |

An implementation binds its interface's inputs and outputs by position, so a later version in a
major keeps each input, output, landed output, and postcondition of the version below it at its
position, and adds only optional inputs, landed outputs, and postconditions.
`sdp_intents_spec::check_minor_successor` owns the rule. `publish` checks a new interface version
against the live versions on each side of it in its major, and the compiler checks it against the
catalog.

**Spec version.** Each document states `"spec": "sdp-intents@major.minor"`. A minor version only
adds, and a reader refuses a newer minor than it knows. The message names no spec version, because
the ids fix it. A reader rejects an unknown key or code, because an ignored check is a loosened
check.

**Value types.** `u8` to `u128`, `i8` to `i128`, `bool`, `address`, `mint`, `string`, `bytes`, and
arrays of them, and `intent` (4.7). An `intent` input is an intent that the signer states, at most
one for each interface. An `intent` output is one that the recipe's accounts hold. In JSON an
integer is a string, an address is base58, and an absent value is `null`.

An input whose display names a mint is an amount: base units as a string, such as `"1626367"`, or `{
"decimal": "1.626367" }`. The service converts a decimal with the mint's decimals, and refuses more
fractional digits than the mint has. The documents and `verify_intent` see only base units.

A display can name the mint by an output, such as a vault's share mint in `vault.withdraw`. Such an
amount takes a decimal only when the implementation binds the output to an account. The service
resolves the account with the amounts at zero, then converts. Otherwise the amount takes base
units. An account address must not depend on an amount.

### 4.9 Binary form and limits

The binary form is canonical. JSON is the authoring form, and `sdp-intents-compiler` compiles it.
The registry and onchain readers use only the binary form.

1. Each table is an array of one fixed-size alignment-1 entry type, read in place as `&[T]`.
2. A variant is a tag and a 6-byte payload of indexes. A list is a `RangeV1` into another table.
3. Addresses are in one table and named by 1-byte index. Only names, templates, and literals are
   in the byte pool. There are no optional fields.
4. A view holds references only, allocates nothing, and fits the 4 KB SBF stack frame. `parse`
   checks every table, code, index, and range once. `parse_published` skips those checks for a
   document that the registry published. An accessor still fails on an index out of bounds.
5. `parse` checks that each name is an id part. `publish` also checks that the name hashes to the
   id's `name_hash`, through `NameHasher`, so a message names the document that the seeds name.
6. A template is readable only through `Template::parts`, which refuses literal text that is not
   printable ASCII or that holds `|`, and a placeholder that the template's place cannot name. An
   implementation's message and an interface's text name no account. `parse` walks each template,
   and each render walks it again, so a document that `parse_published` read is checked too.

```rust
#[repr(C)] pub struct DocumentHeaderV1 { pub magic: [u8; 4], pub spec_major: u8, pub spec_minor: u8, pub kind: u8, pub body_len: PodU16, pub extension_len: PodU16 }
#[repr(C)] pub struct DocumentIdV1 { pub publisher: [u8; 32], pub name_hash: [u8; 32], pub major: PodU16, pub minor: PodU16, pub patch: PodU16 }
#[repr(C)] pub struct PoolRefV1 { pub offset: PodU16, pub len: PodU16 }
#[repr(C)] pub struct TableRefV1 { pub offset: PodU16, pub count: u8 }
#[repr(C)] pub struct RangeV1 { pub first: u8, pub count: u8 }
#[repr(C)] pub struct ValueRefV1 { pub source: u8, pub index: u8 }

#[repr(C)]
pub struct ImplementationDocV1 {
    pub header: DocumentHeaderV1,
    pub id: DocumentIdV1,
    pub implements: DocumentIdV1,
    pub cluster: [u8; 32],
    pub recipe_kind: u8,
    pub name: PoolRefV1,
    pub message: PoolRefV1,
    pub url: PoolRefV1,
    pub applies: TableRefV1,
    pub post_conditions: TableRefV1,
    pub addresses: TableRefV1,
    pub accounts: TableRefV1,
    pub seeds: TableRefV1,
    pub instructions: TableRefV1,
    pub instruction_accounts: TableRefV1,
    pub segments: TableRefV1,
    pub output_bindings: TableRefV1,
    pub literals: TableRefV1,
    pub pool: PoolRefV1,
}

#[repr(C)] pub struct AppliesV1 { pub kind: u8, pub value: ValueRefV1, pub owner: u8, pub discriminator_len: u8, pub discriminator: [u8; 8] }
#[repr(C)] pub struct PostConditionV1 { pub check: u8, pub args: [ValueRefV1; 3], pub programs: RangeV1, pub message: PoolRefV1 }
#[repr(C)] pub struct AccountV1 { pub name: PoolRefV1, pub flags: u8, pub source: u8, pub payload: [u8; 6] }
#[repr(C)] pub struct SegmentV1 { pub source: u8, pub encoding: u8, pub payload: [u8; 6] }
#[repr(C)] pub struct InstructionV1 { pub program: u8, pub accounts: RangeV1, pub segments: RangeV1 }
#[repr(C)] pub struct OutputBindingV1 { pub output: u8, pub account: u8 }
#[repr(C)] pub struct LiteralV1 { pub value_type: u8, pub bytes: PoolRefV1 }
```

`InterfaceDocV1` holds the id, name, display, inputs, outputs, postconditions, addresses, and flags.
`IntentDocV1` holds both ids at exact versions, the option flags, and each input in borsh, and for a
step, the flow implementation's id, the outer intent's SHA-256, and the step's index. Minor spec
versions add these parts:

- Spec 1.1: `InterfaceExtensionV1`, which holds the mint of each output's `amount` display.
- Spec 1.1: an extension area in three recipes. A flow's holds `FlowDocV1`, which names a steps
  table, a step inputs table, and a conditions table in the body. A shielded recipe's holds
  `ShieldedDocV1`, its protocol. A static read's holds `ReadDocV1`, which names a table of
  `ReadOutputV1 { account, owner, offset: PodU32, absent: PoolRefV1 }`.
- Spec 1.2: `NamesDocV1` after the recipe's fixed part, which names the names table (4.5), and the
  account flag `4`, the stated payer (4.7).
- Spec 1.3: in an interface, `InterfaceLandedV1` after the output displays, which names a table of
  `LandedOutputV1 { name, value_type, amount_mint }`. In an implementation, `LandedDocV1` after
  `NamesDocV1`, which names the event, field, type, binding, filter, outcome, and outcome output
  tables (4.1, 4.19). A type names only types before it, so a walk over a layout ends. Two fields can
  share a type, so each type and each event expands to at most 256 nodes, which `EventLayout`
  checks before a reader walks it.
- Spec 1.4: in an interface, `InterfaceSuggestionsV1 { owner, name: PoolRefV1, input_kinds }` after
  `InterfaceLandedV1`, which names the labels list that suggests input values and a table of
  `InputKindV1 { input, kind: PoolRefV1 }` (4.5). An interface that suggests also writes the earlier
  parts, empty when it has none.
- Spec 1.5: in an implementation, `BuildDocV1 { flags }` after `LandedDocV1`. Flag `1` states that
  a program recipe's build is stable (4.7.1), and no other recipe sets it. An implementation with a
  stable build also writes the earlier parts, empty when it has none.

```rust
#[repr(C)] pub struct EventV1 { pub name: PoolRefV1, pub program: ValueRefV1, pub discriminator: [u8; 8], pub fields: RangeV1 }
#[repr(C)] pub struct EventFieldV1 { pub name: PoolRefV1, pub field_type: u8 }
#[repr(C)] pub struct EventTypeV1 { pub kind: u8, pub payload: [u8; 3] }
#[repr(C)] pub struct LandedV1 { pub output: u8, pub kind: u8, pub payload: [u8; 6] }
#[repr(C)] pub struct EventFilterV1 { pub path: PoolRefV1, pub value: ValueRefV1 }
#[repr(C)] pub struct OutcomeV1 { pub name: PoolRefV1, pub condition: u8, pub outputs: RangeV1 }
#[repr(C)] pub struct OutcomeOutputV1 { pub output: u8, pub path: PoolRefV1 }
```

A document states the lowest minor version that holds its fields, so a document with no extension
stays at 1.0.

| Code | Values |
| :-- | :-- |
| `ValueRefV1` source | `0` none, `1` input, `2` output, `3` payer (`0` fee, `1` rent), `4` account, `5` address, `6` literal, `7` builder bumps |
| Account flag | `1` writable, `2` signer, `4` stated payer |
| Account source | `1` value, `2` static, `3` PDA, `4` ATA, `5` has one |
| Segment source | `1` literal, `2` reference, `3` account bytes |
| Check | `1` outflow, `2` inflow, `3` `noOtherOutflows`, `4` `noAuthorityChange`, `5` `invokesOnly`, `6` `delegates`, `7` `noDelegate`, `8` `noOutflow` (an outflow bounded at zero) |
| Condition | `1` exists, `2` absent, `3` balance, `4` private balance, `5` spent, `6` event: the arguments' six bytes hold the event and a range of filters |
| Event type | `1` scalar (a value type), `2` array (element, length), `3` option, `4` vec, `5` struct (a range of fields) |
| Landed binding | `1` field, `2` sum, `3` count (event, paths joined by `+`), `4` increase, `5` decrease (owner, mint) |
| Recipe | `1` static, `2` program, `3` remote instructions, `4` remote transaction, `5` shielded, `6` flow, `7` read, `8` remote outputs |
| Interface flag | `1` settles later, `2` read |
| Value type | `1` to `10` integers, `11` bool, `12` address, `13` mint, `14` string, `15` bytes, `0x80` plus a code for an array |

Only a program recipe's builder call can name source `7`. The compiler is deterministic: a
decompile and compile gives the same bytes. `sdp_intents_spec::limits` holds the limits, and the
compiler and `publish` check each document against it. The compiler's writer fails a document whose
count or offset does not fit its field, so no element of the JSON is dropped without a finding.

| Limit | Value |
| :-- | :-- |
| Document | 10,000 bytes, so a version account fits a 10,240-byte CPI allocation |
| Byte pool, template | 4,096 and 256 bytes |
| Inputs, outputs, postconditions, literals | 16, 8, 8, 16 |
| `applies` hints | 4 |
| Programs, accounts, seeds, instructions, segments | 16, 32, 32, 12, 48 |
| Instruction accounts, names | 128, 32 |
| `hasOne` depth, builder rounds | 4, 4 |
| Flow steps, step inputs, conditions | 8, 128, 16 |
| Events, event fields, event types, event filters, outcomes, outcome outputs | 8, 64, 64, 16, 4, 32 |

### 4.10 Registry

The registry is an Anchor v2 program with zero-copy accounts. A program cannot read the genesis
hash, so the build sets the one cluster that a deployment serves: mainnet by default, or devnet or
testnet by feature. `sdp-intents-spec` holds the one table of cluster names and hashes. `publish`
refuses an implementation for another cluster (`WrongCluster`).

An organization owns interfaces and implementations. Anyone can propose an implementation for any
interface.

**Organizations.** At launch, the config's admin creates each organization, with the requester's key
as its authority, so no one takes a name such as `solana` before its owner. A request is a pull
request that adds `<organization>/organization.json`, which the admin's multisig votes on. The admin
can open creation to anyone, and close it again. Only the program's upgrade authority creates the
config, once, so no one can take it between the deploy and its first use. `create_organization`
refuses until the config exists.

| Account | Seeds | Contents |
| :-- | :-- | :-- |
| `RegistryConfigV1` | `"config"` | The admin, and whether only the admin creates organizations |
| `OrganizationV1` | `"org"`, SHA-256 of the name | Authority and name |
| `VersionIndexV1` | `"index"`, kind, organization, name hash | Authorities, head, versions, and approved implementations |
| `InterfaceV1`, `ImplementationV1` | Kind seed, organization, name hash, version | Publish slot and the document |
| `BufferV1` | `"buffer"`, writer, a `u32` | A document while it uploads |
| `LabelsV1` | `"labels"`, owner, SHA-256 of the name | The kinds, then the entries `LabelV1 { address, kind: u8, label_len, label: [u8; 30] }` (4.5) |

```rust
#[repr(C)] pub struct VersionEntryV1 { pub version: SemverV1, pub publish_slot: PodU64, pub approved: PodBool, pub removed: PodBool, pub tier: u8 }

#[repr(C)]
pub struct VersionIndexV1 {
    pub kind: u8,
    pub organization: Address,
    pub name_hash: [u8; 32],
    pub update_authority: Address,
    pub approve_authority: Address,
    pub interface: Address,
    pub approve_new_versions: PodBool,
    pub has_head: PodBool,
    pub head: SemverV1,
    pub version_count: PodU32,
    pub approved_count: PodU32,
    pub deprecated: PodBool,
    pub replaced_by: Address,
    pub end_of_life: PodU64,
}
```

1. An index ends with two unbounded lists: its sorted version entries, then the addresses of an
   interface's approved implementations. Discovery needs no `getProgramAccounts`.
2. An authority of `Address::default()` means the organization's authority.
3. A version of an implementation is approved when the interface's list holds the implementation
   and the version's `approved` is set. Only the interface's approve authority changes either.
4. With `approve_new_versions`, `publish` approves a new version of an approved implementation,
   unless the version's trust tier (4.16) is worse than the highest approved version's. A flow's
   tier is the worst tier of its steps, which other documents hold, so the flow only states it.
   The policy never approves a flow version, and the approve authority approves each one. The
   service refuses a later step version above the stated tier.
5. A range resolves to the highest version that is not above the head. A version above the head is
   reachable only by its exact version, so a publisher can test before `set_head`.
6. `remove` closes a version account and keeps its entry, and `publish` refuses a version that
   exists. So an id names one document forever.
7. A stolen update authority can publish, move the head, remove, and deprecate. It cannot change a
   published version, and the approve authority can unapprove at any time.
8. `set_deprecation` marks an interface or an implementation deprecated, with an optional end of
   life and a replacement of the same kind, and of the same interface for an implementation. A
   deprecated document still plans. The service ranks it last in `matches`, and warns in the first
   answer of a request that pins one. An index file states `"deprecated": { "replacedBy":
   "solana.org/other", "endOfLife": "2027-06-30" }`.
9. A reader groups an organization's documents by the parts of the name before each `.`, so
   `vault.deposit` is under `vault`.

| Instruction | Signer | Effect |
| :-- | :-- | :-- |
| `initialize_config` | Program upgrade authority | Creates the config with an admin, with organizations gated |
| `set_registry_admin`, `set_organizations_gated` | Admin | Moves the admin, or gates or opens organization creation |
| `create_organization` | The admin while gated, otherwise any key | Creates an organization, whose authority need not sign |
| `set_organization_authority` | Organization authority | Changes it |
| `create_interface`, `create_implementation`, `create_circuit` | Organization authority | Creates an index. A circuit index has no approvals (4.17). |
| `set_update_authority`, `set_approve_authority` | That authority | Changes it |
| `write_buffer`, `close_buffer` | Any key, the buffer's writer | Uploads a document in parts |
| `publish` | Update authority | Checks the buffer's SHA-256, `parse`, the limits, the ids, and the cluster |
| `set_head`, `remove` | Update authority | Moves the head, or removes a version that is not the head |
| `approve_*`, `unapprove_*`, `set_approval_policy` | Interface's approve authority | Approves implementations and versions |
| `verify_intent` | None | Checks the transaction, and its flow step (4.6) |
| `check_intent`, `check_intent_after` | None | Check an intent against instructions passed as data, then its postconditions after the caller runs them (4.7) |

**Administration as intents.** The `registry.*` interfaces of `solana.org` make each change that an
authority signs an intent: approve, unapprove, set the head, remove, deprecate, clear the
deprecation, set an authority, set the approval policy, and publish. A multisig whose vault holds an
authority proposes the change as a stated intent (4.7). The registry's own `build_*_v1`
instructions build each change. They take each document as its id, such as
`solana.org/bpf.program.upgrade@1.1.0`, and derive the accounts from the SHA-256 of that text, so the id in
the message is the document that the change touches. The outputs name what changes: the approved
versions after the change, or the head or the authority that it replaces.

1. `verify_intent` calls these builders by CPI into the registry itself. Under a Squads proposal,
   the registry, not the Squads builder, calls them to check the stated build (4.7).
2. Only `publish` is an intent of an upload. A writer fills the buffer with no authority check. The
   message names the document's id and SHA-256 from the buffer, so a buffer that changes after the
   plan fails `verify_intent`. A missing index is created, with the organization authority as its
   authorities.
3. A span can hold the registry's administration instructions, but no instruction that checks
   intents, such as `verify_intent`.
4. Not intents: the config's instructions and `create_organization`, which the registry admin signs
   through `apply --squads`.

### 4.11 Token transfers

| Implementation | Recipe | For |
| :-- | :-- | :-- |
| `system.token.transfer` | Static | Native SOL: the System program as the mint, selected by an `equals` hint |
| `splToken.transfer` | Static | An SPL Token mint, with no memo |
| `token2022.transfer` | Builder | A Token-2022 mint |

The `token-2022-builder` handles each extension with `spl-token-2022`. No interface names an
extension.

| Extension | Builder |
| :-- | :-- |
| `TransferHook` | Resolves the extra accounts, in rounds. A destination that the transfer creates reads as the mint and the owner that the ATA program writes. A meta that asks for a signer is refused (`hookNeedsSigner`), because Token-2022 passes none. |
| `MemoTransfer` on the destination | Adds the memo, or refuses with `memoRequired` |
| `TransferFeeConfig` | Uses `transferChecked`. The display shows the amount after the fee. |
| `NonTransferable`, paused `Pausable`, `InterestBearingConfig`, `ScaledUiAmountConfig` | Refuses |
| `PermanentDelegate` | The display warns that the delegate can move the tokens |

SDP sends from the owner's largest token account. The implementations use the owner's ATA, because
a recipe cannot search accounts by owner.

### 4.12 Earn precedent

`EarnVaultTransactionPlan` splits building from signing, as a plan does here. `providerTransaction`
becomes a tier 3 transaction (4.16), `sponsoredPrograms` becomes `invokesOnly`, capabilities by
method become separate interfaces, and an SDK per provider becomes a builder. ADR 0002, "money out
beats money off", becomes a registry rule: no `vault.deposit` implementation without a
`vault.withdraw` implementation for the same vaults.

| Earn plan | This design |
| :-- | :-- |
| `EarnVaultInstruction` | The same shape |
| `assetIdentity` against the catalogue | The `asset` input and the `shareMint` output, bounded by postconditions |
| `providerTransaction` | A provider's signed transaction, at tier 3 (4.16) |
| `sponsoredPrograms(cluster)` | `invokesOnly` |
| Capabilities by method presence | Separate interfaces, such as `vault.deposit` and `vault.withdraw` |
| An SDK per provider | A builder per provider, ideally in the provider's program |

ADR 0002, "money out beats money off", becomes a registry rule: no `vault.deposit` implementation
without a `vault.withdraw` implementation for the same vaults.

### 4.13 Definitions and CLI

The definitions live in `intents/definitions/<organization>/` as JSON: an `organization.json`, and
a folder for `interfaces`, `implementations`, and `circuits`. A dot in a name is a folder, and a part
of a name is camelCase. An implementation's name is its protocol, then its product when it has one,
then the interface that it implements, such as `kamino.vault.withdraw` and
`jupiter.lend.vault.withdraw`. A protocol that serves one interface family leaves the family out,
such as `squads.v4.propose` and `splToken.transfer`.

A document with one version is one file, such as `implementations/kamino/vault/withdraw.json`, and
that version is the head. A document with several versions is a folder of `<version>.json` files.
The `index` key of one file holds the registry settings: the authorities, the approval policy, the
approvals, and the deprecation. In a folder, `"head": true` in it marks the head. The compiler skips
`index`. The catalog keeps every version, and a range resolves to the highest version that it
covers, in semver order. An organization's labels lists are `<organization>/labels/<name>.json` (4.5). The registry
follows the repository.

| Command | Effect |
| :-- | :-- |
| `sdp-intents lint` | Checks the schema, the round trip, references, encodings, `implements`, version bumps, and approvals |
| `sdp-intents plan` | Prints the steps that make the registry hold the definitions. It refuses a tree that `lint` refuses, and a published version whose bytes differ. |
| `sdp-intents apply [--squads <multisig>]` | Sends those steps. With `--squads`, each step that needs an authority becomes a Squads proposal, and members vote on the document's SHA-256. While the registry gates organizations, the admin must be the keypair or the vault. |
| `sdp-intents init-registry --admin <key>` | Creates the config, signed by the upgrade authority, once |
| `sdp-intents set-organizations-gated on\|off`, `set-registry-admin <key>` | Changes the config as the admin, or as a proposal with `--squads` |
| `sdp-intents prepare <request> --rpc <url>` | Plans a one-step request over RPC, with no service |
| `sdp-intents verify <plan>`, `send <plan>` | Renders the plan's message as the signer does, and lists unverified instructions. `send` signs and sends a plan that verifies, compiled as `--version legacy\|0\|1` and `--lookup-table` say. |
| `sdp-intents start <request>`, `continue <progress>`, `recover <owner>` (design only) | Runs the loop with no service, and lists an owner's stopping points (4.19) |

A GitHub workflow will run `lint` and `plan` on each pull request, and `apply --squads` on merge.
`just e2e` publishes the definitions to a surfpool mainnet fork through a Squads multisig, then
plans, verifies, and sends every flow of 4.14 with both the service and the CLI.

### 4.14 Prototype

`intents/` holds two Cargo workspaces: `crates/`, the libraries and tools on Agave 4.3, and
`programs/`, with its own `Cargo.lock`, so Anchor v2 never unifies with the service. `spec` and
`engine` are `no_std`, and `planner` and `message` do no IO.

| Crate | Holds |
| :-- | :-- |
| `spec` | The binary documents, views, limits, builder ABI, and cluster table. `no_std`, `bytemuck` only. |
| `compiler`, `engine` | JSON to binary and the lint checks. Binding, account resolution, and instruction building, `no_std` with no heap. |
| `lighthouse`, `planner`, `message` | Assertions, `prepare` and the signer's verifier, and transaction messages, with no IO |
| `client`, `verifier-wasm` | The planner and verifier over RPC, and the verifier as WebAssembly for `packages/sdp-intents-verifier` |
| `chain`, `service` | The account cache, its subscriptions, LiteSVM, and RPC counters, and the JSON API over them |
| `cli`, `registry-client` | The CLI, and the registry's instructions and views without Anchor |

**Flows.** Each lands in the e2e with every onchain check that its tier allows.

| Interface | Implementations | Recipe |
| :-- | :-- | :-- |
| `token.transfer` | `system.token.transfer`, `splToken.transfer`, `token2022.transfer` | static, builder |
| `vault.deposit`, `vault.withdraw` | `jupiter-lend-*`, `kamino-*` | builder |
| `vault.deposit`, `vault.withdraw` | `ondo.usdy.vault.*`, through an SDP adapter of Jupiter swaps (4.16) | remote, tier 2 |
| `vault.deposit`, `vault.withdraw`, `vault.requestWithdrawal`, `vault.cancelRequest` | `hastra-*` | static |
| `vault.requestDeposit` | `testProvider.vault.requestDeposit`, as legacy, v0 with a lookup table, and v1 | remote, tier 3 |
| `token.transfer`, `private.shield`, `private.unshield` | `privacyRings.token.transfer`, `privacyRings.private.shield`, `privacyRings.private.unshield` | shielded, tier 2 |
| `token.transfer` | `privacyRings.token.transfer.shieldFirst`: shield, then transfer privately | flow |
| `token.balance`, `vault.position`, `vault.list` | `splToken.balance`, `token2022.balance`, `kamino.vault.position`, `kamino.vault.list` | read: static, builder, remote (4.20) |

**Service.** `sdp-intents-service --rpc <url>` serves each registry document as definition JSON
decompiled from its bytes. A list reads the registry listing that the service keeps (4.4), and one
index or version reads only its derived addresses. With `--allow-tamper`, it honors the playground's tamper
switch. The playground's keys are in `sdp-intents-local-wallet`, which only the page and the e2e
call. It builds, proves, records, checks, signs, and sends Privacy Rings spends.

The service separates HTTP controllers, Serde request contracts, shared HTTP middleware, and service operations.
`intents/crates/service/README.md` describes the source layout. Each controller declares its routes and their fixed RPC budgets.
Shared middleware records metrics and enforces those budgets. Response serialization reads the current request's RPC counters.
This organization adds no RPC requests. Valid request and response formats remain the same, including progress version 2.
Malformed HTTP field types return `400 invalidRequest`. Compiler diagnostics retain `422 invalidIntent` and JSON pointers.
Registry-defined inputs remain JSON. Metrics include deserialization failures and use fixed route names without request data.

| Route | Body | Returns |
| :-- | :-- | :-- |
| `GET /v1/registry` | | Every organization, interface, and implementation |
| `GET /v1/organizations`, `/v1/interfaces`, `/v1/implementations`, `/v1/circuits` | | Every one of that kind |
| `GET /v1/{interfaces\|implementations\|circuits}/{organization}/{name}` | | One index: its head, versions, authorities, and deprecation |
| `GET /v1/{interfaces\|implementations\|circuits}/{organization}/{name}/versions/{version}` | | One version, with its document |
| `GET /v1/interfaces/{organization}/{name}/implementations` | | The interface's implementations, each with its approval |
| `POST /v1/interfaces/{organization}/{name}/versions/{version}/matches` | `{ inputs, payers, all }` | Each implementation, with its status and deprecation |
| `POST /v1/intents`, `POST /v1/intents/continue` | A plan request, or `{ progress, signatures?, built?, stop? }` | `{ progress, steps, next, pendingUntil }` and the RPC calls (4.19). The first answer adds `warnings`. |
| `POST /v1/intents/recover` | `{ owner }` | The owner's stopping points (4.19). Not built. |
| `POST /v1/verify` | A message or a transaction of any version, and the plan's message | What the transaction proves |
| `POST /v1/read` | `{ interface, implementation, inputs, allowUnapproved?, funder? }` | A read's outputs, rendered and in borsh, and the RPC calls (4.20) |
| `POST /v1/landed` | `{ signature, plan }` | Each intent's landed outputs, or `notFoundYet` (4.1) |
| `GET /v1/labels/{organization}/{name}`, `GET /v1/labels/book/{owner}` | | A list's or a book's entries (4.5) |
| `/v1/intents/prover/*` | The Privacy Rings prover's API | The service's prover's answer (4.17) |
| `GET /metrics` | | Requests, RPC calls, and cache reads |

**Playground.** `apps/intents-playground` explores the registry against a local surfnet, and is
never deployed. It verifies each plan with `@sdp/intents-verifier` in the browser before it sends.
Two switches show the checks: a malicious remote endpoint, which the assertions refuse, and a
tampered plan, which `verify_intent` refuses onchain.

### 4.15 Async settlement

Some providers take the money at once and settle later: an order at the next NAV strike, a
cross-chain mint, or a redemption that an operator pays. An interface with
`"settlement": "async"` is a request, and its message says that it settles later.

| Interface | Providers |
| :-- | :-- |
| `vault.requestDeposit` | WisdomTree subscription, Plume mint |
| `vault.requestWithdrawal` | Hastra par redemption, WisdomTree and Plume redemptions |
| `vault.cancelRequest` | Hastra `cancel_redeem`, Plume cancellation |

1. A request bounds only what leaves the owner, and never promises an inflow that settles later. Its
   message says who settles, by when, and how to cancel.
2. `delegates { from, mint, to, max }` lets `to` take at most `max` from the owner's accounts of
   the mint, the one authority change that rule 3 of 4.5 allows. `noDelegate { from, mint }` states
   that no delegate remains. Lighthouse asserts both.
3. An implementation pins where the money goes, such as WisdomTree's standing wallet for each fund
   and currency. A new wallet is a new version, which the approve authority approves.
4. A `flow` implementation of `vault.deposit` can join a request and its claim step (4.19). A flow
   cannot end in named outcomes, such as settled or cancelled (10).

Hastra's implementations are static, at tier 1. Its operator pays a redemption with no deadline, and
the owner can cancel until then. A par redemption is one plan of two intents: an unstake from PRIME
to wYLDS, then a `vault.requestWithdrawal` of that wYLDS. Hastra's program makes the owner pay the
request account's rent, so those plans name the owner as the rent payer.

### 4.16 Remote recipes and trust tiers

A remote implementation names an endpoint. The request is `{ spec: "sdp-intents-remote@1",
interface, implementation, inputs, payers, priorityFeeLamports }`. The answer is one of two forms:

```json
{ "kind": "instructions", "instructions": [ … ], "outputs": { … } }
{ "kind": "transaction", "transaction": "<base64 wire transaction>" }
```

An SDP adapter wraps a provider that does not implement the protocol, and holds the provider's
credentials. The service and the signer check what it returns.

**Instructions** get the Lighthouse assertions, and `verify_intent` checks each built program
against `invokesOnly`, which a remote implementation must state.

**Transaction** is for a provider that must sign, such as Plume. The plan keeps it as it is:

1. It is the step's only intent, with no `verify_intent` and no assertions.
2. It is legacy, v0, or v1. The verifier reads a v0 transaction's lookup tables.
3. The provider signs only for an account that the implementation lists, or a new account, and
   never for a payer or a signer input.
4. The fee payer is the request's. The priority fee is at most the request's.
5. The provider picks the blockhash, so a slow signer can miss it.
6. The signer's verifier plans the request again, with the provider's transaction as the answer,
   and checks every postcondition and payer rule in a new simulation.

| Tier | Recipes | Proves |
| :-- | :-- | :-- |
| 1 | Static, program | `verify_intent` rebuilds the instructions, and Lighthouse asserts the postconditions |
| 2 | Remote instructions, shielded | Lighthouse asserts the postconditions, and `verify_intent` limits the programs |
| 3 | Remote transaction | Only a simulation, by the service and by the signer |

`prepare` refuses a tier 3 implementation unless the intent turns both onchain checks off.

**Transport.** The service and the client call an endpoint through one transport. It follows no
redirect and no proxy, reads at most 2 MiB of an answer, and stops after 45 seconds. An endpoint's
error text reaches the caller cut to 256 characters. The operator's policy decides what an endpoint
may be, and a document never does:

- `public`: `https` at a host name. The transport connects only to the name's public addresses, so
  a name cannot reach loopback, private, or link-local addresses.
- `local`: also `http` and any address, for a cluster on this machine whose endpoints run there.

The policy is `local` for an RPC on this machine and `public` otherwise. The service's `--endpoints`
sets it.

### 4.17 Private intents through privacy rings

Intents can run inside Solana Privacy Rings (`github.com/helius-labs/privacy-rings`, which calls
itself Zolana), which Helius launched on mainnet in November 2026. Section 10 lists what of this
section is built. The rest is design.

**Notes.** A shielded pool holds **notes** (UTXOs) in place of balances: a fixed amount of one asset
with an owner. A spend consumes whole notes and creates new ones.

```rust
struct Utxo { owner, asset, amount: u64, blinding, utxo_data: Option<Vec<u8>>, ring_data, ring_program_id }
```

The chain stores each note's **commitment** in a Merkle tree, the note **encrypted** to its owner's
viewing key, and a **nullifier** for each spent note, which the program accepts once. A spend's
**ZK proof** shows that each spent note is in the tree, that its nullifier is correct, and that the
amounts balance for each asset. Each mint has one pool vault.

| Step | Public | Hidden |
| :-- | :-- | :-- |
| Deposit (shield) | The depositor, the amount, the recipient | Nothing. It spends no note, so it has no proof. |
| Spend in the default ring | The owners | The amounts and assets |
| Spend in a policy ring | That a spend happened | The owners too |
| Withdraw to a public address | The recipient and the amount | The sender, when a relayer pays the fee |

A policy ring is its own program, which checks its rules and calls the pool by CPI. The pool commits
a note's `utxo_data` and never reads it.

**The rule.** A new private feature is JSON. It changes SDP's ring program only when it needs public
behavior of its own. It changes the host, the client's wallet or custody, only when the protocol
changes what the owner signs, or a proof uses a new proof system. The host holds the keys, the
statement check, the signing rules, the signature, and a verifier for each proof system. A circuit
never changes in place: a new circuit is a new pin.

**The statement.** A `shielded` recipe states what a spend does, not how to build it:

| Field | Holds |
| :-- | :-- |
| `notes` | The notes that the spend creates: owner, asset, amount, and data |
| `deposits` | Public amounts that the spend takes from an account into the pool |
| `withdrawals` | Public amounts that the spend pays from the pool to an account |
| `circuit` | The circuit document that the spender proves with, at its exact version |
| `ring`, `bind` | The policy ring program, and the digest of its action. Design only. |

For each asset, the spend consumes the notes created plus the withdrawals, less the deposits. The
spender's client picks notes that cover it and returns the change to the spender:

```json
{
  "kind": "shielded",
  "protocol": "privacy-rings",
  "pool": "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
  "circuit": "solana.org/privacyRings.confidential@1.0.0",
  "accounts": [{ "name": "spender", "address": "{inputs.owner}" }, { "name": "recipient", "address": "{inputs.to}" }],
  "notes": [],
  "withdrawals": [{ "to": "recipient", "asset": { "value": "{inputs.mint}", "encoding": "address" }, "amount": { "value": "{inputs.amount}", "encoding": "u64le" } }]
}
```

A spend whose deposits fund exactly its notes, all owned by the depositor, uses the pool's
`deposit`, which has no proof and names each owner in the clear. Every other spend, a deposit for
anyone else included, is one `transact` with a proof.

| Data | Who fetches it | Why |
| :-- | :-- | :-- |
| The spender's notes and balance | The host only | Finding them needs the viewing key |
| Merkle proofs, non-inclusion proofs, policy answers | Anyone, the service included | A wrong one fails the proof onchain and loses nothing |
| A recipient's registry record, a ring's config and rule table | The host, from the chain | A substituted record sends the funds to another owner |

**Circuits.** Helius holds every circuit. The pool program compiles in a verifying key for each
family and shape. Helius's Go prover (gnark) proves with keys from Helius's CDN
(`proving-keys.lock`), at about 370 bytes for each constraint: 9 MB for a transfer of one note, and
480 MB for 49 notes in an anonymous ring. A proof of one note takes 46 ms natively. A circuit is a
registry document (kind 4, spec 1.1):

```json
{
  "kind": "circuit",
  "id": "solana.org/privacyRings.confidential",
  "version": "1.0.0",
  "protocol": "privacy-rings",
  "proofSystem": "groth16-bn254",
  "provingKeys": "e1969901…",
  "module": "<SHA-256 of the WebAssembly prover>",
  "sources": ["https://…/proving-keys/78751f5d1c591777"]
}
```

`provingKeys` is the SHA-256 of the circuit's keys: each key's name, a zero byte, and the key's
SHA-256, sorted by name. `privacyRings.confidential` pins only the default ring's confidential
transfer keys, so a change to Helius's merge or forester keys leaves it valid. A recipe names the
circuit at its exact version, so the spend that the host checks carries the digest. The host
refuses a digest that its compiled table does not produce, checks the SHA-256 of each key that the
prover reports, and verifies each proof against the pool's verifying key before it signs.

Only hashes are onchain, because an account holds at most 10 MB, and a wrong proving key only makes
proofs that fail. An app circuit adds its verifying key, under 1 KB. Later, the host fetches a
circuit's `module` and keys from any source, checks them by hash, and runs the module with no
network, no storage, and no signing or viewing key. The host verifies and re-randomizes each proof.
Helius's ZK-program SDK (arkworks) runs in WebAssembly. It is not known whether the pool's gnark
circuits do.

**Where the proof runs.** The prover sees all of the spend's private inputs: the spent notes, the amounts, the
recipients, and the nullifier secret. The caller chooses the prover. The host can prove with keys
from any mirror, checked by hash, and then nobody sees the witness. The service can prove with its
cached keys, and then it sees the spend. Either way the host signs, and SDP cannot move funds.

A service that proved a spend saw the owner's nullifier secret, one key for each owner. With it, the
service can tell when the notes that it saw, such as the change, are spent later. Notes that it
never saw stay private. Finding notes, choosing blindings, checking the proof, and the signature
never leave the host. The service's prover runs at most four proofs at once, and answers 503 with
`Retry-After` when all four run. It keeps no witness (6). An attested enclave can later hold this
trust in place of SDP's operators.

**SDP's ring program.** The program runs any registry implementation for a shielded owner, and
keeps no state for any owner. A user's position is a note of the vault's share mint. A buffer PDA
holds the program's float of each mint and runs every inner intent:

```
execute { spend, check }
```

1. The spend's withdrawal pays the asset to the buffer, and its deposit pays `minShares` from the
   float into a new note of the owner. The pool settles both legs inside `ring_transact`, so the
   float pays first.
2. The inner intent of `check`, such as a vault deposit, runs as the buffer. `check_intent` and
   `check_intent_after` check it (4.7). Its `minShares` postcondition refills what the note took.
   The buffer pays no fee and no rent.
3. No balance of the buffer may end the call lower than it started. The balances are the buffer's
   lamports and each token account that the buffer owns at the start or at the end of the call. A
   token account that the call creates counts from zero. A token account that leaves the buffer
   fails the call, and so does a new delegate, close authority, or state.

An exit is the reverse: share notes in, a vault withdrawal, and a note of the asset out. The
program requires `spend.ring_data_hash` to equal the hash of the call: its arguments, `check`, and
every account but the pool's. The planner plans the inner intent from the spend's projected state
(4.4), and the wallet quotes it by simulating that plan.

A share note is spent only with its owner's keys, a call takes from the float only what the vault
refills, and a signed spend pays for no other call. So one owner cannot spend another's deposits. A
stuck float stops calls and loses nothing.

**Privacy.** A user hides among the private holders of the vault's share mint. Each call shows its
public legs: the asset and share amounts, and when. Wallets round every public amount down to a grid
of 0.01 of its token, and the float keeps the remainder, a fee to SDP of at most one grid step for
each leg that the message shows. Notes split and merge privately, so an entry and an exit need not
match. Hiding each user's amount needs a batch with a ZK app circuit, which is not built.

**What a protocol needs.** No program code: implementations of `vault.deposit` and
`vault.withdraw`, a pool SPL interface for the share mint, and a float. The pool accepts Token and
Token-2022 mints whose extensions are only interest-bearing, metadata, group, scaled UI amount,
confidential transfer, or transfer fee. Transfer fees are not tested. A position that is not a
fungible token, such as a lending obligation, a position NFT, or a stake account, cannot be a note.
An async interface cannot refill the float in the same call.

A private deposit and its withdrawal on a mainnet fork, with every check on
(`packages/sdp-intents/specs/private-earn-spike.md`):

| Call | Size as v0 with a lookup table | Compute units |
| :-- | :-- | :-- |
| Kamino USDC: enter / exit | 1,433 / 1,461 bytes, over 1,232, so v1 at 2,423 / 2,637 | About 400,000 / 441,000 |
| Jupiter Lend USDT: enter / exit | 1,428 / 1,434 bytes, so v1 at 2,325 / 2,362 | About 322,000 / 340,000 |

The program holds the float, so it is Critical. Protocol governance must activate the ring, unless
the protocol sets `ring_activation_is_permissionless`. `ring_authority_transact`, which spends notes
with no owner signature, stays off. The ring sets no auditor key unless compliance needs one,
because the auditor reads every note. Any active ring can spend an owner's default-ring notes when
the owner signs.

**ZK apps (design only).** An app's program checks its own proof, which shares `private_tx_hash`
with the pool's spend. An amount that the circuit computes is a bound in the statement, and the host
still signs only the pool's spend, after its statement check. So an app cannot move more than the
statement allows.

**What the user signs.** The owner signs `SHA-256(private_tx_hash ‖ external_data_hash)`, over
every note, amount, leg, and fee. On the `ConfidentialSigner` rail that the prototype uses, that is
the Solana signature of the owner's transaction, so the owner is visible. `ConfidentialEddsa` and
`AnonymousRingEddsa` check the digest inside the proof, and a relayer pays. A Ledger shows the
digest as 32 opaque bytes. A custody policy engine, or a Ledger app as Zcash has, recomputes it
from the intent before it signs.

**A bunker's private spends.** A bunker's `execute` carries the text in public data, so a
circuit checks the owner's signature of a text that names private amounts. The circuits are in
`intents/circuits`. SDP's ring program runs them behind its `private` feature, off by default.

1. One shared PDA of the ring program owns every bunker owner's notes, in the default ring, and
   signs for them by CPI. So a spend shows only that a bunker owner spent. Unused slots are the
   pool's dummies, so a spend hides its counts.
2. `bunker-register` registers an owner once. The nullifier secret derives from the wallet's
   signature of the Privacy Rings derivation message, which Ed25519 makes deterministic. The proof
   shows that a user tree leaf holds the owner's key and that nullifier key. The leaf hides both.
   The proof's one public input is the leaf, so anyone can send a landed proof again. `register`
   creates the leaf's registration account with Anchor's `init`, so the second call fails, and its
   signer pays the rent.
3. `bunker-spend-small` and `-large` prove that a registered owner signed a text of up to 552 or
   1,224 bytes, padded with spaces. They also prove that every note that the spend consumes or
   creates is that owner's: the shared PDA's, in the default ring, under the registered nullifier
   key, and marked with the owner's data. A transfer's output is the one exception (item 6). The
   proof binds to the spend's `private_tx_hash`.
4. Each output gets a recovery record in the program's instruction: its asset, amount, and
   blinding, padded with a Poseidon of the nullifier secret. So the owner rebuilds every note from
   the wallet and the chain alone, whatever ciphertext a page wrote.
5. The program renders the text, recomputes its commitment with `sol_poseidon`, and binds each
   public leg to it. The private text ends with a recent slot and its hash. It has no nonce,
   because the spend's nullifiers make it run once. `shield_private` allows one SPL deposit, from
   the signer that the text names. Its spend opens with an address slot of the shared PDA, because
   the pool needs a real first slot. `execute_private` allows legs only to and from the buffer, and
   each balance of the buffer ends the call where it started or at most one grid step above, which
   the text names. A proof fixes the note's amount before the vault pays, so the note takes the
   quote rounded down. The text prints no labels.
6. `transfer_private` pays another owner of the pool, who needs no bunker. The text names the
   recipient, the amount in base units, and the mint. The program commits to the text with `*` in
   place of the amount and the mint, and the circuit renders both from the recipient's note. So a
   text that names other values gets no proof. The recipient's nullifier key comes from the pool's
   user registry.

A page that lies can neither take nor lock the owner's notes. A bad ciphertext for a transfer's
recipient delays the recipient until the owner rebuilds the note from its record and gives it to
the recipient. The prototype's keys come from a seeded setup, so anyone can forge its proofs. Xark
is unaudited.

**The user tree's roots.** The tree's account holds only the frontier. Each registration keeps the
root that its leaf made, and a spend passes the registration of the root that its proof names.
Nothing removes a root, so a proof stays valid however many owners register after it. A
registration costs the rent of a 72-byte account, so 2^20 registrations, which fill the tree, cost
about 1,500 SOL of rent and as many proofs. Every registration writes the one tree account, so
registrations run one at a time. If registration throughput matters, the next step is to shard the
tree.

| Circuit | Constraints | Proving key | Browser, 8 workers | Native, 16 cores |
| :-- | :-- | :-- | :-- | :-- |
| `bunker-register` | 496,560 | 96 MB | 4.0 s | 1.7 s |
| `bunker-spend-small` | 660,885 | 130 MB | 6.8 s | 2.3 s |
| `bunker-spend-large` | 932,493 | 182 MB | 8.0 s | 2.8 s |

The times are from a decoded key, before the transfer check, which adds about 1% of the
constraints.

| Call, on a mainnet fork | Size | Compute units |
| :-- | :-- | :-- |
| `register` | About 610 bytes, as v0 | 102,000, in LiteSVM |
| `shield_private` of USDC | 2,020 bytes, as v1 | 310,000 |
| `transfer_private` of USDC | 1,814 bytes, as v1 | 298,000 |
| `execute_private`, into Kamino USDC | 3,260 bytes, as v1 | 599,000 |

**Limits.** Deposits and public legs show amounts and times, so a large odd amount soon after a
shield links the two. A transfer shows its recipient, as every default-ring output does. The indexer
learns which owner tags a wallet asks for, and which notes it is about to spend.

**The prototype.** It runs the Privacy Rings release `cli-v0.10.0` on the surfnet, with the programs
that `programs/tools/zolana-artifacts.json` pins, and the `spr-*` 0.10.0 crates. The service's
`/v1/bunker/private/*` builds a bunker's spends for the playground, which proves in a browser worker
with xark-wasm.

1. The `shielded` recipe (kind 5, spec 1.1) stores its notes, deposits, and withdrawals as pool
   instructions, in that order, so a static recipe's account sources and segments apply to them.
   The extension holds the protocol, the counts, and the circuit's id, which is
   `solana.org/privacyRings.confidential@1.0.0` for every Privacy Rings recipe.
2. `token.transfer`, `private.shield`, and `private.unshield` have Privacy Rings implementations for
   SOL and SPL tokens. A mint needs its SPL interface in the pool. Before an SPL withdrawal, the
   wallet creates the recipient's ATA idempotently, and the rent payer pays. The planner and the
   verifier accept only that instruction, once for each withdrawal, under Token or Token-2022.
3. The planner resolves the statement and returns a `build` (5, "Keys"). It places the pool
   instruction that comes back in `built` between `verify_intent` and the assertions, at tier 2.
   One `built` answers the plan, so a plan with a shielded intent holds no other remote or shielded
   intent.
4. The wallet proves through its own prover or the service's, checks the circuit's key set and each
   key's SHA-256, and verifies the proof.
5. A shielded intent's private inputs, which only its notes read, such as a private transfer's mint
   and amount, never go onchain. `verify_intent` gets the intent with each one blanked, and the
   planner and the registry skip each guarantee and `applies` hint that reads one. A signer's
   verifier renders the message from the whole intent in the plan, whose blanking gives the onchain
   bytes.
6. The wallet verifies every transaction before it signs. It refuses a pool instruction outside a
   shielded intent's built instructions, and an instruction in no segment unless the caller lists
   it. It signs a pool instruction once, and only when it built that whole instruction from exactly
   the statement that the verifier reports. A browser verifier cannot check the notes.

### 4.18 Coverage of SDP modules (design only)

| Module | Interfaces and recipes | Missing |
| :-- | :-- | :-- |
| Recurring payments | `subscription.authorize` and `subscription.collect`, through a builder that resolves the transfer-hook accounts. A cron prepares each collection. | A `delegates` postcondition with no limit, for an approval of `u64::MAX`, which the message calls "unlimited" |
| Compliance | None. Screening is off-chain, and a policy can refuse a `prepare`. | Nothing |
| Issuance | `token.create`, `mint`, `burn`, `freeze`, `pause`, `seize`, `setAuthority`, and list changes, through a Token-2022 builder, with the new mint as a `builder` signer | Postconditions on mint supply, authority changes, freeze, and pause |
| Earn | The vault interfaces of 4.14 | A Veda implementation. A split swap is a flow (4.19). |
| DvP | A static flow of `dvp.create`, `fund`, and `settle`, with `cancel` and `reclaim` as `recover` intents. Settlement asserts both parties' balances. | Step inputs from an earlier step's output, and a `settle` that anyone submits |
| Private Channels | Intents on L1 and on the channel chain, a cluster with its own genesis hash. The operator's release is async settlement. | The registry and Lighthouse on the channel chain, and RPC that sends the gateway's token |
| Helius Rings | `shielded` implementations, and SDP's ring program (4.17) | The private intents of section 10 |

Token-2022 confidential transfers fit as Rings do: the client checks the encrypted amounts before
it signs. Their proofs usually take several transactions, so each transfer is a flow.

The model also lacks a registry, Lighthouse, and authenticated RPC on each other cluster. Lighthouse
has the missing postconditions, and `sdp-intents-lighthouse` does not build them. Schedules and
policies stay outside the model, and call `prepare`.

### 4.19 Flows

Section 10 lists what of this section is built. The rest is design.

A plan proves one atomic transaction. For an operation of several, such as a request and its claim,
a deposit through a privacy ring, or a split swap, `prepare` returns a **flow**: ordered steps under
one message. The planner plans each step as an ordinary intent, with its own message, checks, and
tier. `verify_intent` refuses a `flow` recipe and checks each step's own intent.

```json
{
  "kind": "implementation",
  "id": "acme.xyz/acme-vault-deposit",
  "implements": "solana.org/vault.deposit@^1",
  "message": "deposit {inputs.amount} of {inputs.asset} into Acme by request, then claim the shares",
  "recipe": {
    "kind": "flow",
    "steps": [
      { "name": "request",
        "intent": { "interface": "solana.org/vault.requestDeposit@^1",
                    "inputs": { "owner": "{inputs.owner}", "vault": "{inputs.vault}", "asset": "{inputs.asset}", "amount": "{inputs.amount}" } },
        "done": { "account": "{steps.request.outputs.request}", "exists": true },
        "recover": { "interface": "solana.org/vault.cancelRequest@^1", "inputs": { "owner": "{inputs.owner}", "vault": "{inputs.vault}" } } },
      { "name": "claim",
        "intent": { "interface": "solana.org/vault.claimDeposit@^1",
                    "inputs": { "owner": "{inputs.owner}", "request": "{steps.request.outputs.request}", "minShares": "{inputs.minShares}" } },
        "ready": { "account": "{steps.request.outputs.request}", "data": { "offset": "72", "type": "u8", "equals": "2" },
                   "message": "the vault fulfils request {steps.request.outputs.request}" },
        "done": { "account": "{steps.request.outputs.request}", "exists": false } }
    ]
  }
}
```

| Step field | Meaning |
| :-- | :-- |
| `intent` | The interface, the pinned implementation (4.1), and the inputs |
| `ready` | The step can start. Absent means at once. |
| `done` | The step's effect is on chain. A step is also done when its planned transaction lands. |
| `recover` | The intent that returns the owner's funds when the flow stops after this step |
| `submitter` | For a step that needs no approval: `owner`, which needs the owner's keys, or `anyone`. The service returns it as a `send`, or the client builds it when it keeps the keys (4.17). |

A value can name an earlier step: `{steps.<name>.outputs.*}`, or `{steps.<name>.plan.*}` for facts
that its plan fixed, such as a ring spend's nullifiers.

| Condition | Form | Who checks it |
| :-- | :-- | :-- |
| Exists | `{ "account": …, "exists": true }` | Anyone |
| Data | `{ "account": …, "data": { "offset", "type", "equals" } }` | Anyone |
| Balance | `{ "balance": { "owner", "mint", "min" } }` | Anyone |
| Private balance | `{ "privateBalance": { "owner", "mint", "min" } }` | The holder of the viewing key, such as the caller's client. The service refuses it. Not built. |
| Spent | `{ "spent": "{steps.pay.plan.nullifiers}" }` | Anyone. The pool creates an account for each nullifier that a spend consumes. Any spend of the notes creates it, so it never marks a step done. A forester closes these accounts later, so a missing one proves nothing. |
| Committed | `{ "committed": "{steps.pay.plan.notes.0}" }` | Anyone, with the commitment |
| Landed | `{ "landed": ["<signature>"], "expires": { "blockHeight": "…" } }` | Anyone. Only the planner writes it, for a step in flight. |
| Event | `{ "event": { "name": "<Name>", "where": { "<path>": "{inputs.owner}" } } }` | Anyone with the RPC's transaction history. Spec 1.3. |

A condition can carry a `message` template, as a postcondition does. An event condition's message
can name `{event.<path>}`.

**Event conditions.** The flow's `events` state each layout (4.1). An event condition holds when a
transaction after the flow's newest landed step emitted a matching event. Its `where` filters at
least one address field. The service reads that address's history with `getSignaturesForAddress`,
newest first, back to the landed step's signature or slot, and reads each candidate with
`getTransaction`. The slot is the cluster's status of the step's signature, never one that
`progress` claims. `progress` keeps the newest signature that a search read, so the next search
stops there. One search reads at most 2 pages and 20 candidates (4.4). A history that ends before
the bound, a search that reaches its limit, or a transaction that the RPC does not hold yet, leaves
the search incomplete: the flow waits, and its `wait` says `"history": "incomplete"`.
The first step cannot wait for an event, because nothing bounds the search before a step lands.

**Outcomes.** A flow can name terminal outcomes. After its last step, the first outcome whose
condition holds ends the flow, and `done` names it with its outputs. While none holds, the flow
waits on all of them. An outcome's `outputs` give landed outputs of the interface from fields of
its event, and its message can name them as `{landed.<name>}`.

```json
"outcomes": {
  "fulfilled": {
    "event": { "name": "RedeemCompleted", "where": { "user": "{inputs.owner}", "vault": "{inputs.asset}" } },
    "message": "Hastra paid {landed.assetsPaid} of {inputs.asset} to {inputs.owner}",
    "outputs": { "assetsPaid": "{event.amount}" }
  },
  "cancelled": { "event": { "name": "RedemptionCancelled", "where": { "user": "{inputs.owner}" } } }
}
```

`hastra.wylds.vault.redeem` implements `vault.redeem` with one step, `hastra.wylds.vault.requestWithdrawal`, and these two
outcomes. It cannot implement `vault.requestWithdrawal`: that interface's delegation names its own
outputs, and no flow binds a step's outputs to the flow's yet.

**Position.** The planner scans the steps from the last to the first, and the last step whose `done`
holds is the position. So a condition can become false later, such as a request account that the
claim closes. The flow is done when its last step is done. Otherwise the next step plans when its
`ready` holds, and the flow waits when it does not.

| Flow | The next step comes from |
| :-- | :-- |
| Static | The list and its conditions |
| Program | A builder that the planner simulates against chain state. It returns the next intent, or done. |
| Remote | An endpoint that returns the next intent, or done |

A static flow has the limits of a static recipe, and keeps tier 1's proofs: each step's
`verify_intent` proves the step and its place in the flow (4.6), and a wallet can run the flow
onchain after one approval (4.7). A builder or an endpoint only picks the next step, which must
name `recover`.

**A step shows only its own inputs.** Each step's `verify_intent` carries the flow's intent with
every input blanked, except the inputs that the step binds to its own public inputs. So a value is
not onchain before the step that uses it, and a value that the steps keep private is never onchain.
A blanked input must be of fixed size or absent, so the planner refuses a step when a flow input
that the step does not show is present and of variable size.

**Stopping.** `continue` with `stop: true` returns a `wait` until no planned step after the landed
ones can still land, so a step and its recovery never both land. The service then plans the
recovery that the last landed step names, as a `sign` with `then: "done"`, or a `build`. Its
`verify_intent` marks the flow context as a recovery, which `verify_intent` and the verifier check
against the step's `recover`. A step that names no recovery leaves the funds where it put them.
`privacyRings.token.transfer.shieldFirst` recovers its shield with an unshield to the sender.

**Guarantees.** A flow's guarantees, the interface's and its own, must follow from its steps'
guarantees, which each step's transaction enforces. So they hold at every stopping point. The
compiler refuses a flow whose steps do not imply them, and the service checks again on the exact
versions that a request pins. `check_flow_guarantees` in `spec` checks the binary documents:

1. An outflow bound holds when the steps' bounds on the same account and mint add up to at most
   the flow's. A bound that names a flow input takes one step's whole bound, and the others must
   be zero. A step with no bound on the mint contributes zero only when it states
   `noOtherOutflows` for the account.
2. `noOtherOutflows`, `noAuthorityChange`, and `noDelegate` hold when every step states them.
   `noOtherOutflows` also needs each step's other outflows to fall under one of the flow's.
3. A recovery counts as a step, because it can run after any step. Each one pins its
   implementation, and its tier counts in the flow's worst tier.
4. A flow cannot state an inflow, because it can stop before it receives it.

**Rules.**

1. **Recoverable and discoverable.** At each stopping point, the owner holds the funds, or a
   `recover` intent that only the owner signs returns them. The owner finds each stopping point
   from its keys and the chain alone. The planner refuses a flow whose simulated state breaks this
   rule.
2. **In flight.** `progress` keeps each planned transaction until it lands or expires, and
   `continue` returns that same transaction in the meantime. So a step lands at most once, whoever
   signs or sends it. After it expires, the step plans again only when the cluster's record shows
   that its signature did not land. A `done` condition that does not hold proves nothing, because
   an indexer can lag and a forester closes nullifier accounts. With no signature, `continue`
   refuses with `signatureNeeded`. A plan of instructions alone needs the signature of the
   transaction that the caller compiled.
3. **Pinned versions.** The flow pins every implementation version when its first step plans.
   An unapproved or removed version stops the flow, and `recover` still works.

**Message.** Each step's message starts with the flow part of 4.1, note 1. A program or remote flow
will name its builder or endpoint instead, because its steps are not known at the start.

**Packing and landing.** The planner packs a request's intents into as few transactions as fit, in
order, with each segment whole. A step joins the steps before it when its bytes do not depend on
their results, or when they land as a bundle. The service packs consecutive steps of a static flow
while each later step has no `ready` condition, names no earlier step, and has a static or a
program recipe. Each segment's `verify_intent` carries its own step's position. The message starts
`steps <i>-<j> of <n>`, with an outcome for each step. `progress` records one transaction under
each packed step.

| `land` | The steps reach the chain | The planner |
| :-- | :-- | :-- |
| `inOrder` | The caller sends each step after the step before it lands | Plans each step on the state that the earlier steps predict. A step whose state changed fails onchain, and the loop plans it again. |
| `bundle` | The caller sends one Jito bundle: at most 5 transactions, all or none, in order, with nothing between them | Simulates the steps in sequence, and adds the tip to the last transaction, within `tipLamports` |

With `landing: auto`, the planner bundles when the steps depend on each other's state and the
request sets `tipLamports`. Each transaction in a bundle is valid alone, so every stopping point
inside a bundle passes rule 1. A batch shares one blockhash, so it expires as one. A wallet of 4.7
needs no bundle.

**`progress`.** A JSON record of what the chain cannot show about the flow. Each answer replaces it
whole, and the caller never edits it. Its fields are public.

```json
{
  "v": 1,
  "request": { "spec": "sdp-intents@1.0", "kind": "plan", "payers": { "…": "…" }, "intents": [{ "…": "…" }] },
  "pins": ["solana.org/privacyRings.token.transfer.shieldFirst@1.0.0", "solana.org/privacyRings.private.shield@1.0.0", "solana.org/privacyRings.token.transfer@1.0.0"],
  "steps": {
    "transfer": {
      "plan": { "nullifierAccounts": ["…"] },
      "planned": { "step": { "…": "the sign step, as next returned it" }, "expires": { "blockHeight": "289104452" }, "signatures": ["5Kd…"] }
    }
  }
}
```

| Part | Holds | For |
| :-- | :-- | :-- |
| `request` | The plan request | What the flow does |
| `pins` | The exact implementation versions | Rule 3 |
| `steps.*.plan` | The facts that each planned step fixed | Conditions that the chain cannot show alone |
| `steps.*.planned` | The step's sign step, its expiry, and the signatures that the caller sent, until it lands or expires | Rule 2 |
| `stopping`, `stopped` | That the caller stopped the flow, and how many steps had landed then. A recovery records under `<step>.recover`. | Stopping |

It holds no position, key, secret, or note plaintext, and no one signs it. A changed value can stall
or repeat the caller's own flow, and every step still plans from the chain and passes the signer's
verifier.

**API.** The service keeps no flow state. Each `next`:

```json
{ "kind": "build", "step": "transfer", "spend": { "protocol": "privacy-rings", "circuit": { "…": "…" }, "spender": "…", "notes": [{ "owner": "…", "asset": "…", "amount": "250000000", "data": "" }], "deposits": [], "withdrawals": [], "pool": "…", "feePayer": "…", "rentPayer": "…" } }
{ "kind": "sign", "land": "inOrder", "steps": [{ "signs": "transaction", "message": "…", "transaction": { "…": "…" } }] }
{ "kind": "send", "land": "inOrder", "transactions": ["<base64 wire transaction>"] }
{ "kind": "wait", "step": "claim",
  "until": { "account": "7xQ…", "data": { "offset": "72", "type": "u8", "equals": "2" } },
  "message": "the vault fulfils request 7xQ…", "checkAfter": "2026-11-14T20:00:00Z" }
{ "kind": "done", "message": "the owner holds 98.2 kUSDC shares" }
{ "kind": "done", "outcome": "fulfilled", "outputs": { "assetsPaid": { "amount": "20000000", "decimals": 6, "uiAmountString": "20", "mint": "EPjF…" } },
  "message": "Hastra paid 20 of EPjF… to 7xK…", "signature": "…", "slot": "…" }
```

A `wait`'s `until` is its step's `ready` condition with the values bound, which a caller can watch
itself. A step in flight waits on `landed` when the caller sent its signatures. `pendingUntil` is
the latest block height at which a planned step can land.

**Continuity.** The last `progress` alone continues the flow. Without it, the caller loses no funds,
and can recover but not continue. `POST /v1/intents/recover`, not built, will find each stopping
point, and the viewing key finds the owner's notes (4.17). The caller waits until `pendingUntil`
before it starts the same operation again, so that an old planned transaction cannot land beside a
new one. The Rust client will run the loop with no service, and `@sdp/intents` keeps `progress` in a
store that the caller chooses.

### 4.20 Reads

A read interface states inputs and outputs and builds no instructions. A caller uses one before it
writes, such as for its shares before a withdrawal. The registry holds point reads. A list comes
from an endpoint, because a recipe never calls `getProgramAccounts`.

```json
{ "spec": "sdp-intents@1.1", "kind": "interface", "id": "solana.org/token.balance", "version": "1.0.0", "read": true,
  "inputs": [{ "name": "owner", "type": "address" }, { "name": "mint", "type": "mint" }],
  "outputs": [{ "name": "amount", "type": "u64", "display": { "amount": { "mint": "{inputs.mint}" } } }],
  "display": "Balance of {inputs.mint} held by {inputs.owner}", "postConditions": [] }
```

1. A read interface has no postcondition, no signer input, no settlement, and at least one output.
   An output can have an `amount` display.
2. Only a read interface takes a `read` recipe, an endpoint that returns `outputs`, or a `program`
   recipe whose builder returns outputs and no instruction or signer.
3. A read implementation has no postcondition. Its `message` renders with the outputs.

| Recipe | Form | Example |
| :-- | :-- | :-- |
| Static read | `{ "kind": "read", "accounts": [ … ], "outputs": { "amount": { "account": "{accounts.tokenAccount}", "owner": "Tokenkeg…", "offset": "64", "absent": "0" } } }` | `splToken.balance` and `token2022.balance` read the owner's ATA. The `applies` owner hint on the mint picks one. |
| Program read | A builder instruction, such as `read_position_v1`, run in staged simulations over its `MoreAccounts` rounds | `kamino.vault.position` returns the shares, their value in the asset, and both mints |
| Remote read | `{ "kind": "remote", "url": "…", "returns": "outputs" }`. The endpoint answers `{ "kind": "outputs", "outputs": { … } }`. | `kamino.vault.list` lists the vaults of an asset from Kamino's API |

A static output reads as many bytes as its type holds, so its type has a fixed size. The account
must be owned by `owner`. `absent` is the value when the account does not exist. Without it, a
missing account fails the read. `Recipe::read_output` in the `no_std` engine computes a static read
from the account data.

A program read's simulation needs a fee payer for the scratch account (4.2). The service's
simulator funds a fresh address. A service that simulates over RPC needs a funded `funder` in the
request.

`POST /v1/read` returns each output in base units. An output with an `amount` display returns as
Solana RPC returns a token amount: `{ "amount": "1500000", "decimals": 6, "uiAmountString": "1.5",
"mint": "EPjF…" }`. The decimals come from the mint that the display names, which the read fetches
to render its message.

**Trust.** A read proves nothing onchain, and the reader checks only that each output is a value of
its type. An endpoint's list is advisory. A write bounds what it moves with its own postconditions,
so a wrong read can make a plan fail, and cannot make it move more. `prepare`, `verify_intent`, and
`check_intent` refuse a read interface. For the approval rule of 4.10, a static or program read is
tier 1, and an endpoint is tier 3.

Landed outputs and event conditions (4.1, 4.19) are advisory in the same way. They read the RPC's
transaction history, which is offchain, so they prove nothing onchain, and each step's
postconditions still bound what it moves.

**RPC.** A read takes one `getMultipleAccounts` for the version indexes. A static read then takes
one more for the accounts and the input mints, so a cold `token.balance` is 2 calls. A program read
adds the accounts of each builder round and the output mints: 6 calls for `kamino.vault.position`.

## 5. Security

_SDLC §2 · §3.1 · §11_

**Tier: Low** while no production file uses the service or its crates, nothing deploys beyond
local surfpool, and no mainnet key or provider credential loads. Otherwise **Critical**, because
builders and `verify_intent` decide fund movements. Section 9 lists the gates.

**Touches.** Public addresses and chain state. In production: customer addresses, amounts, and
counterparties.

```mermaid
flowchart TB
  subgraph Untrusted["Untrusted: a lie fails the transaction"]
    SVC[Intent service]
    REM[Remote endpoints and adapters]
    SRPC[The service's RPC]
    PRV["The service's prover, when the caller asks: sees the spend"]
  end
  subgraph Signer["Signer side"]
    VER[Client verifier]
    SIGN[Signer]
    VRPC[The signer's RPC]
    WAL["The caller's wallet or custody: keys, notes, proofs"]
  end
  subgraph Chain["On-chain, in the same transaction"]
    REG[Registry: interfaces and implementations]
    VI[verify_intent]
    BLD[Builders, under CPI]
    LH[Lighthouse, immutable]
  end
  CALLER[Caller] -->|intent| SVC
  REM -->|result| SVC
  SRPC --> SVC
  REG -->|documents, simulated builders| SVC
  SVC -->|"flow: the next step's transaction and message"| VER
  SVC -->|"build: a shielded statement, through the caller"| WAL
  WAL -->|"built spend, through the caller"| SVC
  WAL -.->|"a spend's private inputs, to prove it"| PRV
  REG -->|documents| VRPC
  VRPC --> VER
  VER -->|"message rendered from the transaction, unverified instructions listed"| SIGN
  SIGN -->|signed transaction| VI
  VI -->|"rebuilds and compares the built instructions"| BLD
  VI -->|reads| REG
  VI -->|"checks the assertions"| LH
```

**Fail closed.** A dependency that fails, lies, or goes stale stops the transaction. The service
cannot make a signer approve what the message does not say, so the worst case of an outage is
denial of service.

| Dependency | Fails or disappears | Lies or goes stale | Recovery |
| :-- | :-- | :-- | :-- |
| Intent service | No plans | `verify_intent` or the assertions refuse a false plan | The Rust client plans over any RPC |
| The service's RPC | No plans | A false or stale account builds a transaction that fails onchain | Another RPC |
| Remote endpoint | That implementation cannot plan | Tier 2: the assertions refuse anything outside the postconditions. Tier 3: only the simulation checks it. | Another implementation |
| Builder | That implementation cannot plan | Instructions within the postconditions, and a false output | Another implementation |
| Builder or target program upgrade | | A changed layout fails. A new meaning for the same bytes passes, within the postconditions. | The approve authority unapproves the implementation |
| Registry program | No plans | A `verify_intent` bug can pass a transaction within the assertions | An audit, and a multisig upgrade authority |
| Registry admin | No new organizations | A stolen admin can create organizations for free names, or open creation, and cannot change an existing one | A multisig admin, or a program upgrade |
| Lighthouse | Every guarded transaction fails | A bug can pass a bad transaction. It is immutable. | An audit |
| Flow builder or endpoint (4.19) | The flow stops at a stopping point | It can pick steps that waste time. Each step still verifies. | `POST /v1/intents/recover` |
| Jito block engine (4.19) | A bundle does not land, expires, and plans again | It can land part of a bundle. Each stopping point is recoverable. | `landing: inOrder` |
| The caller's wallet or custody (4.17) | No shielded step plans | It can build another statement. The pool limit and the assertions bound it, and its signer refuses a statement that the intent does not require. | Another wallet of the owner |
| The prover, the host's or the service's (4.17) | No spend is proved | A false proof fails the host's check against the pool's verifying key. The service's prover sees the spend. | The other prover |
| Privacy Rings: the pool, its circuits, and its proving keys (4.17) | No shielded step lands | A changed key set fails the circuit pin. A forged setup can mint, which is trust in Helius's setup and upgrade authority. | None. Public intents still run. |
| The caller's `progress` value | The caller cannot continue | A changed value stalls or repeats the caller's flow | `POST /v1/intents/recover`, after `pendingUntil` |
| The signer's RPC | The signer cannot verify, so it does not sign | A false document can change the message text, and not what the chain runs | A trusted RPC, or a local copy of each document, which never changes |

**Where trust remains.** The intent service alone reaches none of these.

1. The signer's RPC, for the message text.
2. Each builder and its upgrade authority, within the postconditions. Loose postconditions bound less.
3. The code of `verify_intent` and Lighthouse.
4. Outputs, which trust the recipe.
5. Tier 3, and an intent with the onchain checks off, which only the simulation checks. The
   message says so.

**Keys.** The service holds no signing key. Explicit relay execution calls the configured Kora signer. A shielded spend comes from the caller's
own wallet or custody, which signs only a pool instruction that it built from the intent's statement
(4.17, prototype item 6). A forged `build` gets nothing signed. The service never reads a private
balance, and sees a spend only when the caller asks it to prove one.

**Compact bunker authorization.** This is a Critical change to onchain authorization and fund movement.
The compressed payload and its account indexes are untrusted. Expansion checks the format and bounds before registry validation.
Version IDs come from registry-owned version accounts with the expected discriminators. Existing registry constraints validate the restored documents.
A changed input account changes the canonical signed message. The actual payment accounts determine the signed fee terms.
The relay gateway also compares these accounts and the amount with its configured quote.
The registry verifies the full canonical text and suffix. No client flag can skip authorization, recipe checks, or postconditions.
The compact bunker path constructs a runnable `CheckedIntent` only after registry authorization succeeds.
Malformed compression, stale approvals, changed labels, and incorrect signatures stop execution and roll back the relay payment.
The added registry dependency uses the existing exact `brine-ed25519` version. It requires no external service or freshness source.
A verification failure stops execution. A verification defect can compromise authorization and requires security review before production.

**Canonical message layout.** This Critical change modifies the bytes that authorize Bunker execution.
The implementation ID starts the message. Its immutable definition binds its interface.
The registry-owned organization account supplies the publisher name. The text does not need the interface publisher account.
The registry, planner, and verifier use the same renderer. Only the renderer inserts line breaks.
Templates, labels, and input values retain their single-line restrictions. They cannot inject another field.
A signature for the old layout does not authorize the new layout. Clients and programs must update together.
A changed implementation, check description, rent cap, relay amount, network, or validity field fails signature verification.
Network names retain the same cluster identity. The layout capitalizes known network names for display.
Ordinary transaction fees include signature fees and priority fees. Computing this field requires no additional RPC request.
Transaction signatures bind these fees. A Bunker relay signature binds the separate vault reimbursement.
Message size limits remain unchanged. Nested outcomes retain their existing rendering.
The layout adds no dependency. Existing RPC and registry failure behavior remains unchanged.
Removing the interface publisher can remove one account read when the publishers differ.
The implementation line alone does not provide an interface or organization allowlist.

**Flows.** A flow adds no trust to a step. It adds two risks: a stop between steps can leave funds
with SDP's ring program, and a step planned twice can land twice. 4.19 rules 1 and 2 control them.

**Configurable expiry.** This Critical change replaces public bunker slot freshness with a signed time window.
Only the controlling owner's signature changes the policy. Every compact execution reads the policy from its canonical account.
A client-provided maximum cannot weaken it. A missing lookup permits only the fixed five-minute default.
Policy changes consume the nonce, so increasing the limit cannot revive earlier signed messages.
The current policy also bounds configuration signatures. Configuration cannot authorize transfers or other instructions.
Clock is the time authority. An unavailable or invalid Clock stops execution. False chain time affects authorization timing.
The signed start and deadline remain public. They do not attest the actual time of signing or prevent future-dated pre-signing.
The wallet displays both times. Public execution no longer depends on a recent hash challenge.
No production dependency is added. Tests use the existing exact `solana-clock` 4.0.0 version for time boundary checks.

**Service request boundary.** The controller refactor is Critical because it moves request parsing around wallet authorization.
Serde parses HTTP fields before service operations run. The compiler still checks registry inputs and unknown plan fields.
Wallet resolution still reads the canonical lookup and bunker state. Continuations resolve the wallet again from the chain.
Progress cannot deserialize an internal signer. Client fields cannot select a signing authority or waive signature verification.
The refactor adds no dependency. Existing dependency failure behavior and onchain authorization checks remain the same.
An incorrect request type can reject a valid request. A missed authority check can permit an unauthorized relay submission.

**Package boundaries.** The package refactor is Critical because it changes code around signing and transaction verification.
The [source guide](../../intents/README.md) describes each package boundary and its verification commands.
Public Rust paths, TypeScript imports, transaction encodings, and canonical message text remain the same.
The local wallet and test provider parse HTTP requests with Serde contracts. Malformed field types return structured `400` errors.
The TypeScript verifier parses RPC and WebAssembly responses before it returns typed values. Malformed responses fail with `VerifyError`.
The local wallet still verifies each transaction and compares each private spend with its recorded statement before signing.
The relay still checks signatures, payments, and unchanged message bytes. Client data cannot waive these checks.
A compromised wallet process can sign with its local keys. A valid but false RPC response retains the existing RPC trust risk.
Dependency failure behavior remains the same. The refactor adds no external service, and RPC request counts remain the same.
Serde 1.0.229 and bs58 0.5.1 become direct dependencies where typed request parsing uses them. Both versions already exist in the workspace.
Node types 26.6.5 support the TypeScript tests. They add no runtime code. The lockfiles pin these versions.
The wallet-policy size assertions cover 32-bit WebAssembly and 64-bit native targets without changing its account format.

| STRIDE | Where | Control |
| :-- | :-- | :-- |
| Spoofing | A false builder, version, or name, or a squatted organization name | Organizations created only by the admin at launch, approvals, and immutable versions |
| Tampering | Builder, remote, or RPC output, and instructions outside every span | `verify_intent`, the assertions, and the signer's verifier |
| Repudiation | Which code built a transaction | Exact versions and the builder in the plan |
| Information disclosure | Inputs to a remote endpoint, private balances, and a spend that the service proves | Only inputs and payers go out. The service holds no viewing key and keeps no witness, and the caller can prove in its own host. |
| Denial of service | Slow simulation, RPC, or endpoint, and a request that names many ids, accounts, or a busy history | Round and compute limits, an RPC budget for each request, a concurrency limit and a timeout, and caches of fixed capacity (4.4) |
| Elevation of privilege | A payer or signer input in a built instruction | The builder account rule (4.2) and rule 5 (4.5) |

## 6. Data classification

_SDLC §13 · §15_

| Data | Class | Where |
| :-- | :-- | :-- |
| Definitions, builder source, fixtures | Public | Repository |
| Playground inputs, local test keypairs | Internal, with no value on any cluster | Developer machine, process memory |
| The `progress` value of a private flow (4.19) | Internal: it names the amounts and the vault that the ring hides | The caller's store |
| The witness of a spend that the service proves (4.17) | Restricted: it holds the spent notes and the owner's nullifier secret | Service memory for one request. Never logged or stored. |

Encryption at rest (§13), hardware-backed access (§13), rotation (§6.4), a credential inventory
(§6.5), and separate credentials per environment (§12) do not apply: the prototype holds no
credentials, and a witness lives only in the memory of one request. Before production, the service's
prover needs an attested enclave (4.17). The named owner (§4) is Noah Prince.

The prototype is not a production system, so it is not in the systems inventory (§15).

## 7. Monitoring

_SDLC §8.1_

`GET /metrics` counts requests by outcome, RPC calls by method, and cache reads. Production alerts
on `verify` failures, payer rule failures, builder upgrades, refusal rates, and simulation latency.

## 8. Platform controls

| Area | State |
| :-- | :-- |
| Toolchain (§3.2.3, §3.2.4) | `rust-toolchain.toml`, a `justfile`, and committed lockfiles in each workspace |
| Rust (§3.2.8) | `rustfmt.toml`, Clippy with `-D warnings`, and workspace lints. No `unwrap`, `expect`, `panic!`, or `unsafe`. |
| Programs (§3.2.1) | Checked arithmetic, and owner, PDA, and discriminator checks on every account read |
| New dependencies (§3.2.2) | Anchor v2 (`otter-sec/anchor`, by git revision), the Squads v4 client, `wincode`, `bytemuck`, `spl-token-2022`, `spl-tlv-account-resolution`, `kvault-interface`, `klend-interface`, `brine-ed25519` (the bunker and registry verify signatures without the precompile's 5,000-lamport fee), `litesvm` (with `precompiles` in tests), `axum`, `vite`, and `react`. All pinned exactly. |
| Deployment (§3.5) | Local surfpool only |

## 9. Gates before production

Production is a separate project with its own design document.

1. Critical tier (§2), internal security review, and external audit (§3.4.3) of the service, the
   registry with `verify_intent`, and every builder.
2. Builders and the registry deployed per §3.5.1: verified builds, IDLs, multisig upgrade
   authorities, and a multisig registry admin. With no pins, the multisig is the control on builder
   code.
3. A threat model for the service and the registry (§3.1).
4. Monitoring as in section 7 (§8.1).
5. A review of Lighthouse: its audit, and how SDP handles an upgrade.
6. An audited Anchor v2 release, or a builder audit that covers it.

## 10. Status

| Built | Measured |
| :-- | :-- |
| The registry, the service, the CLI, the playground, and the builders of 4.14 | Every flow of 4.14 lands on a mainnet fork |
| `verify_intent` with static, program, and remote recipes | About 32,600 compute units for an SPL transfer (4.6) |
| The warm cache and the first-fetch prefetch | One `getMultipleAccounts` for a cold SPL transfer |
| Every transaction version | v0 with lookup tables and v1 land through the CLI, and legacy through the provider. A guarded SPL transfer is 1,276 bytes, over legacy's 1,232. |
| Flows: spec 1.1, static flows, the loop, `progress`, the in-flight rule, the worst step tier, the `exists` and `spent` conditions, the guarantee check, step binding, the flow part of the message, and stopping with a recovery | `privacyRings.token.transfer.shieldFirst` runs to done in the e2e and the playground |
| The shielded statement, circuit documents, and proofs | Shield, transfer, and unshield of SOL and USDC land with both onchain checks on |
| The implementation-first message, its expiry, decimal amounts, and deprecation | `verify_intent` refuses an expired intent |
| SDP's ring program with share notes and a float, `check_intent`, `check_intent_after`, and projected state | Private Kamino and Jupiter Lend positions enter and exit on a mainnet fork (4.17). The float refuses a lower balance, a new buffer token account above its bound, a closed one, and a new delegate (`programs/private-earn/src/buffer.rs`). |
| The bunker and `check_intent_message` | A USDC and a SOL transfer land from a text signature. Other text, a replay, and another key fail (`e2e/bunker.mjs`). |
| Squads v4 propose, approve, and execute, for a keypair member and a bunker | Each lands in LiteSVM with the mainnet Squads v4 program. A witness, a stated intent, a stored transaction, or a bunker text that differs fails (`programs/registry/tests/registry/squads`). |
| The stored check of 4.7.1, the proposer's expiry, stable builds (spec 1.5), and lookup tables | A direct Squads execution runs it. A changed instruction, a check that reads another transaction, a moved check, changed roles, an expired check, and an unstable build fail (`squads/checked.rs`). A checked message that loads keys from a table executes (`squads/lookup.rs`). |
| Program upgrades and IDLs as intents | Both land in LiteSVM with their hashes in the message. The builder refuses an IDL buffer that another key controls (`programs/registry/tests/registry/upgrade.rs`). |
| The registry's administration as intents (4.10) | Each change lands in LiteSVM and on a mainnet fork, one through a Squads proposal. A buffer that changes after the plan fails (`programs/registry/tests/registry/administration.rs`). |
| Reads (4.20) | On a mainnet fork, `token.balance` takes 2 RPC calls, and `kamino.vault.position` 6 |
| Packing a static flow's steps, `bpf.program.release` | One transaction upgrades a program and sets its IDL, with a `verify_intent` for each step (`e2e/squads.mjs`) |
| A stated flow and a witnessed flow in Squads v4, and `check_intent_digest` | A keypair member proposes, approves, and executes `bpf.program.release` in LiteSVM, and a bunker proposes it four programs deep (4.7) |
| A bunker's private spends, with the playground's browser prover | On a mainnet fork, an owner registers, shields USDC, pays another owner, and enters Kamino. A proof of other text, or a text that names another amount, fails (`tests/bunker.rs`). In LiteSVM, a replayed registration, a private text with a book, and the buffer or the vault as a payer fail (`programs/private-earn/tests`, `programs/bunker/tests`). |
| Labels (4.5): books, lists, `labels.add`, hints, and spec 1.4 suggestions | In LiteSVM, a transfer prints a label that `labels.add` set, and a bunker's Squads vote reads its stored transaction in the vault's labels and lands. Another book, or a label changed after signing, fails (`programs/registry/tests/registry/labels.rs`, `squads/labels.rs`). |
| Landed outputs and event layouts (spec 1.3), event conditions, and named outcomes (4.1, 4.19) | In LiteSVM with mainnet kvault, a Kamino deposit's outputs equal its balance changes, and a withdrawal across two reserves sums two events. On a mainnet fork, `hastra.wylds.vault.redeem` ends `fulfilled` with `assetsPaid` when RedeemCompleted lands, and `cancelled` on RedemptionCancelled. |

The prototype also serves `POST /v1/prepare`, which returns the plan of a one-step request without
`progress`. The service runs the loop. The Rust client does not run it.

Not built:

1. The multisig wallet and the static flows of 4.7, and a ceremony for the bunker's circuits (4.17).
   Of multisig members: spending limits, batches, and decimal amounts in a nested intent.
2. A real Plume implementation, which needs a wallet that Plume approves, and WisdomTree implementations.
3. Parity fixtures from SDP's builders, golden fixtures, and a compatibility corpus in CI.
4. A LiteSVM feature set that matches the cluster.
5. Of private intents (4.17):
   - an implementation whose spend deposits and also consumes notes. The wallet builds and proves
     one, and none lands.
   - policy rings, `bind`, and a shielded implementation whose spend runs in SDP's ring program.
   - a circuit's `module` and a WebAssembly prover, an app circuit's verifying key, and ZK apps.
   - the anonymous rail, and the browser verifier's check of a shielded statement.
   - a check at `publish` that a recipe's circuit exists.
6. The postconditions and clusters that SDP's other modules need (4.18).
7. Of flows (4.19):
   - program and remote flows.
   - `POST /v1/intents/recover`, which finds an owner's stopping points with no `progress`.
   - step inputs from earlier steps' outputs.
   - the `data`, `balance`, and `committed` conditions.
   - an event in the same transaction as the landed step that bounds its search. The search reads
     only later transactions.
   - the recoverable check, Jito bundles, and `execute_step`.
8. A limit on the spends that the local wallet records and never signs. It is a development wallet,
   and it keeps them in memory until it restarts.
9. Of the service's bounds (4.4):
   - an integrity check on `progress`. The service reads each step's slot from the cluster, but a
     caller can claim another successful signature as its step. That changes only its own flow.
   - a limit for each caller. The bounds hold for each request and for the service as a whole.
10. Of the guarantees:
    - a check at `publish` that a remote recipe's endpoint is https at a host name. The service's
      transport checks it at each call.
    - the implementation id in a witness's and a nested intent's text.
    - one evaluator of the postconditions. The planner's simulation check is its own code, and
      the assertions and `check_intent_after` share `sdp-intents-lighthouse`.
    - the Token-2022 extension state of the float's token accounts.
    - a derivation message in SDP's own domain. The private bunker signs Privacy Rings' message, so
      its signature also derives the owner's Privacy Rings keys.

## 11. Cost

About 37 engineering days for one engineer. No infrastructure or vendors: everything runs locally.

## 12. Out of scope

1. Changes to SDP routes or production code.
2. Custody and signing: adapters, routing, and provider calls. The registry and the service never
   know which custodian holds a key.
3. Deploying beyond local surfpool.
4. A definition marketplace.
