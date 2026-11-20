# Private Earn spike

A spike to prove that private funds in Solana Privacy Rings can go into an Earn protocol and come
back out, through a ring program of SDP's. It is the least proven part of `DESIGN.md`, 4.17 ("SDP's
ring program", design only). The spike answers whether that design is feasible. It does not build
the design.

## Questions

The spike answers four questions, each with a test and a measurement.

1. **Authorization.** Can a third-party ring program spend an owner's notes only for the action
   that the owner signed? The pool binds the spend to the ring program's data through
   `ring_data_hash`.
2. **Composition.** In one transaction, can the program spend the notes to its own token account,
   deposit into Kamino as its PDA, and keep the shares?
3. **Limits.** Does that transaction fit 1,232 bytes with an address lookup table, and the
   1,400,000 compute unit budget? Measure both, for the deposit and for the withdrawal.
4. **The way back.** Can the program redeem the shares and pay the USDC into a new note of the same
   owner, in one transaction?

A "no" to any question is a result. Record why, and stop.

## Step 1: read the source

Read before writing any code, and write down the answers in this file under "Findings". The Privacy
Rings source is the fork at `~/source/zolana`, at the commit that `intents/crates/privacy-rings`
pins (`e97a1393`, Zolana `v0.6.0-alpha` with three dependency bumps).

| Question | Where to look |
| :-- | :-- |
| How a ring program registers and activates, and who may activate it | `programs/shielded-pool`, `xtask/src/update_protocol_config.rs` (`ring_activation_is_permissionless`), `xtask/src/init_protocol.rs` |
| What `ring_data_hash` covers, and what the owner's signature covers | `programs/shielded-pool`, `sdk-libs/transaction/src/data.rs` |
| How a ring program calls the pool (`ring_transact`), and whether a withdrawal can pay the program's own PDA | `programs/shielded-pool`, `sdk-libs/program/src/client/program_owner.rs` |
| An existing ring program to copy | `sdk-libs/program/tests/wasm/program` |
| The CPI depth: SDP program, then Kamino, then the token program, and SDP program, then the pool | The pool's own CPIs in `programs/shielded-pool` |
| Whether the surfnet deploy can activate a ring | `intents/programs/tools/deploy-surfnet.mjs`, `fetch-zolana.mjs`, `zolana-artifacts.json` |

## Step 2: build

One program and one test. No intents definitions, wallet driver, service, or playground changes.

**Program** `intents/programs/private-earn` (Anchor v2, like `intents/programs/registry`):

- `deposit { spend, kamino accounts }`: calls the pool's `ring_transact` with the owner's spend,
  which withdraws USDC to the program's token account. Then deposits that USDC into Kamino as the
  program's PDA. Then records the shares in a receipt account at a PDA of
  `SHA-256(owner secret ‖ salt)`, so the owner's address is not written in the clear.
- `withdraw { proof of the salt, spend, kamino accounts }`: redeems the receipt's shares from
  Kamino to the program's token account, then calls the pool to deposit that USDC into a new note of
  the owner. Closes the receipt.
- The program accepts a spend only when its `ring_data_hash` equals the hash of the action, its
  arguments, and its accounts.

**Test** on the surfnet that `just e2e` starts, with Privacy Rings and Kamino as the e2e places
them:

1. Shield USDC for an owner, with the existing driver in `intents/crates/privacy-rings`.
2. Deposit privately. Assert that the receipt holds the shares and that the owner's notes dropped by
   the amount.
3. Withdraw privately. Assert that the owner holds a new note of at least the amount, less Kamino's
   rounding.
4. Print the transaction size and the compute units of steps 2 and 3.
5. Show that a spend whose `ring_data_hash` names another action fails.

## Out of scope

- Intents integration: a `shielded` implementation whose program is the ring program (4.17), and
  the wallet driver's support for `ring_transact`.
- The generic action envelope, `inner` actions, and `check_intent`.
- The share buffer that returns shares directly into a note.
- Anonymity. The `ConfidentialSigner` rail that the prototype uses makes the owner's signature
  visible. Hiding the owner needs the relayer rail.
- Mainnet ring activation, which needs Helius's protocol governance unless the ring is
  permissionless.
- The security of one program that holds every owner's shares.

## Context

- Code: branch `prototype/intents`. Rust crates in `intents/crates`, programs in
  `intents/programs` (a separate workspace), e2e in `intents/e2e`.
- Builds: `cargo build-sbf` needs `PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"`.
  The registry tests load `programs/target/deploy/*.so`, so rebuild after a program change.
- The e2e starts surfpool, deploys the programs, starts Photon and the prover, and runs
  `e2e/run.mjs`. Its Kamino flow (`kamino.vault.deposit`) shows the Kamino accounts that a deposit
  needs.
- Repository rules: `AGENTS.md`, and the code standards that it names. Production Rust has no
  `unwrap`, `expect`, or `panic!`. Commits are signed. Committed text is in Simplified Technical
  English.

## Findings

From the fork at `e97a1393`. Paths are relative to `~/source/zolana`.

| Question | Answer |
| :-- | :-- |
| Registration and activation | A ring registers itself. Its program calls the pool's `create_ring_config` by CPI and signs for its `ring_auth` PDA (`["ring_auth"]`). The config is active at creation when the protocol config sets `ring_activation_is_permissionless`. Otherwise the protocol's `ring_creation_authority` activates it with `set_ring_activation`. The localnet snapshot sets the flag, so a surfnet ring is active at once. Mainnet needs governance. |
| What `ring_data_hash` covers | `TransactIxData.ring_data_hash` is one optional 32-byte field in the external-data prefix. The pool hashes the prefix into `external_data_hash`, a public input of the proof, and does nothing else with it. Only the ring program can give it a meaning. The per-note `ring_data_hash` in a note's commitment is a different field. |
| What the owner signs | On `ConfidentialRingEddsa`, the rail of the prototype, each owner is a Solana signer of the transaction. The owner's signature covers every instruction and account, so it binds the action without `ring_data_hash`. On `AnonymousRingEddsa`, the hidden owner signs `SHA-256(private_tx_hash ‖ external_data_hash)` in the proof. That signature covers `ring_data_hash` but not the ring program's instruction, so only the ring program's check binds the action. |
| How a ring program calls `ring_transact` | It passes `payer`, `output_tree`, the pool, the System program, its `ring_config` as a signer, the input trees, one nullifier PDA per input, the owner signers, and the settlement accounts. The pool reads the ring's program from the config and makes it a public input. |
| Which notes a ring program spends | The circuit's `AssertRingMemberOrFree` accepts a note of the signing ring or of the default ring. The program spends an owner's default-ring notes directly. The other side of this: every active ring program can spend the default-ring notes of an owner who signs. |
| A withdrawal to the program's PDA | A withdrawal pays any initialized token account of the mint. The pool does not check the account's owner, so the program's PDA account works. The amount is public. |
| The way back | The proofless `deposit` takes any signer as the depositor, also a PDA through `invoke_signed`. The amount is in the instruction data, so the program sets it after it redeems. The note goes to the default ring with its `owner_hash` in the clear. `ring_deposit` would put the note in SDP's ring, where only SDP's program could spend it. |
| A ring program to copy | `program-tests/ring-test-program`: pinocchio, forwards each ring instruction, signs `ring_auth`. `sdk-libs/program/tests/wasm/program` is a ZK program client, not a ring program. |
| The client | `Submission` builds only `transact`. A ring spend follows `program-tests/test-utils/src/ring/ring_transact.rs`: build a `ConfidentialTransaction`, set the discriminator to `RING_TRANSACT` and `ring_data_hash`, prove with `RingTransferProver` (key `transfer_ring_<in>_<out>`, which the prover fetches), and assemble the data with `ConfidentialRingEddsa`. |
| CPI depth | Deposit: program, then kvault, then klend, then Token is 4. Program, then pool, then Token or the pool's event is 3. The withdrawal is the same. Agave allows 5. Photon reads pool events under a CPI (`services/photon/src/ingester/parser/event_site.rs`). |
| The surfnet | `deploy-surfnet.mjs` places the pool and the localnet snapshot: the protocol config, the asset counter, and tree `777pvSGe…`. It places every program in `intents/programs`, so the new program needs no change there. |

Changes from step 2 that follow from these answers and from the build:

- A user's position is a note of the vault's share mint, not a receipt. The program keeps no state
  for any owner. A buffer PDA holds a float of each mint, the spend pays the buffer and takes the
  note from the float, and the inner intent refills the float. No token account of the buffer may
  end a call lower.
- The Kamino calls are not written in the program. It runs any registry implementation as the
  buffer, through `check_intent` (DESIGN 4.7). The planner plans each inner intent from the
  spend's projected state (DESIGN 4.4).
- Lighthouse refuses to run under CPI. The registry's `check_intent_after` evaluates the
  postconditions' guards instead.
- The program checks `ring_data_hash` although this rail does not need it, because the anonymous
  rail does.

## Results

The program is `intents/programs/private-earn`. The tests are in `intents/crates/private-earn-spike/tests/surfnet.rs`
(`just spike-private-earn`). Each runs on a mainnet-fork surfnet: Kamino with its USDC vault
`HDsayq…`, and Jupiter Lend with its USDT vault `F7tLdeF2…`. An owner shields 100 tokens, enters
for a share note, and exits for a note of the asset. The SDP planner plans each inner intent from
the published `kamino-*` and `jupiter-lend-*` definitions, with every check on. Only the test's
request changes between the protocols.

| Question | Answer |
| :-- | :-- |
| 1. Authorization | Yes. The program refuses a proved spend whose `ring_data_hash` names another call (`WrongAction`, 6003). On this rail the owner's signature already covers the call. The check matters on the anonymous rail. |
| 2. Composition | Yes. One transaction spends the owner's note, pays the buffer, takes a share note from the float, checks the vault deposit intent, runs it as the buffer, and checks its postconditions. The registry refuses tampered inner instructions, and the program refuses a spend that takes twice what the vault refills (`FloatDecreased`, 6004). |
| 3. Limits | Every call is over 1,232 bytes as v0 with a lookup table, so it goes as v1: 2,325 to 2,637 bytes. Kamino uses about 400,000 CU to enter and 441,000 to exit, and Jupiter Lend about 322,000 and 340,000. All fit 1,400,000. |
| 4. The way back | Yes. One transaction spends the share note, redeems the shares as the buffer, and pays a note of the asset from the float. |

Every public amount is on a grid of 0.01 of its token. The wallet quotes each call by simulating the
plan, then asks for the quote rounded down.

| Protocol | Quoted, then taken | Round trip |
| :-- | :-- | :-- |
| Kamino | 93,701,165 shares, 93,700,000 taken. 99,997,751 units, 99,990,000 taken. | 100 USDC in, 99.99 out |
| Jupiter Lend | 94,519,675 shares, 94,510,000 taken. 99,989,762 units, 99,980,000 taken. | 100 USDT in, 99.98 out |

The float keeps each remainder. Kamino's quote is already net of its withdrawal penalty.

Limits of the result:

- No call fits a legacy or v0 packet. A wallet must sign v1.
- The float is funded with a cheatcode. SDP must fund it for each mint, and keep it larger than
  the largest call.
- Token-2022 share mints are accepted by the program and the pool, but no Token-2022 vault is tested.
- Each call's public legs still show the amounts and the time. Round amounts limit what they show.
- The spend has one input. The spike did not measure larger spends.
- `check_intent` checks program recipes only.
- The program has no LiteSVM tests. Only the surfnet tests run it.
