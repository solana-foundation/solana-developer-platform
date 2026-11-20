---
name: sdp-intents-author
description: Draft intents interfaces and implementations for the programs of a Solana protocol from their IDLs, source, and SDKs. Proposes the operations that users run, maps each one to an existing interface where one fits, chooses static or builder recipes, writes the draft JSON under intents/definitions, and proves each draft on a mainnet-fork surfnet. Use when explicitly invoked, or when asked to "add <protocol> to the intents registry", "write intents for <program>", or "turn this IDL into intents".
disable-model-invocation: true
---

Draft the intents definitions of one program, or of one protocol's programs. The design is
`packages/sdp-intents/DESIGN.md`: 4.1 (model), 4.2 (recipes and the builder ABI), 4.10
(registry and packages), 4.13 (definitions and CLI), and 4.16 (trust tiers).

## 1. Collect the sources

Ask for each source that is missing. Do not guess a program id or an account layout.

- The IDL: Codama, Anchor, or Shank. Some programs have none.
- The program source at the deployed commit. The source decides when it and the IDL disagree.
  To find the commit, read `https://verify.osec.io/status/<program id>`. Then compare the SHA-256
  of `solana program dump`, with its trailing zeros removed, with OtterSec's executable hash.
- Every program of the protocol. A protocol can put a product in a separate program, such as ORE
  staking in `stakecNP3…`. Look for sibling programs in the repository history, the SDK
  dependencies, the CLI, and the docs.
- The SDKs and clients, and the protocol's docs. They show how users call the program: which
  instructions go together, which accounts a client creates first, and which values come from
  an API.
- The cluster and the program id.

Read the IDL directly. There is no converter. Check each discriminator, each PDA seed, and each
argument layout against the source, because an IDL can be stale or hand-written. A recent mainnet
transaction of each instruction is the final check. Anchor uses an 8-byte discriminator. Steel
and native programs often use 1 byte, and keep their IDLs by hand. A Steel IDL calls it
`discriminant`. An IDL's `metadata.address` can be an old program id.

## 2. Read the registry first

List every interface before you propose one:

- `intents/definitions/*/interfaces/*/` for the definitions in the repository.
- `GET /v1/interfaces` on a running service, for what is published.

For each operation of the program, find an existing interface that states the same operation:
the same kind of inputs, outputs that mean the same, and guarantees that the program can keep.
`vault.deposit`, `vault.withdraw`, and `token.transfer` are generic on purpose. Prefer them,
because wallets and agents already call them.

When no interface fits, decide whether the operation is generic, which means that other protocols
do the same thing. Propose a generic interface for review under `solana.org`. When you can write
only to the protocol's organization, draft it there, and name it a generic candidate in the
report. Otherwise, propose an interface under the protocol's organization.

## 3. Propose operations, not instructions

An operation is what a user asks for. It can span several instructions, such as a refresh, then
a borrow, or the creation of a token account, then a deposit. Leave out admin, crank, keeper, and
migration instructions unless the user asks for them.

Start from the products that the protocol's app and docs show, such as mining and staking, not
from one IDL. Map each product to its program. A product with no program is an open question.

Show this table, and wait for the user to agree before you write files:

| Operation | Program | Interface | Existing or new | Instructions | Recipe | Package |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- |

- One recipe can serve several interfaces, such as the protocol's own interface and a generic
  one. Write one implementation for each interface. They hold the same recipe.
- A package groups an organization's interfaces, such as `earn` or `klend`. It is the
  organization's choice: by product, by program, or by protocol. Implementations usually have no
  package, because a reader finds them under their interface.

## 4. Choose the recipe

| Recipe | When |
| :-- | :-- |
| `static` | One fixed sequence of instructions. Each account comes from the inputs, a constant, a PDA, an associated token account, a `hasOne` address in another account, or a PDA whose seed is a `read` of another account at a fixed offset |
| `program` (a builder) | Any of: an instruction that runs only in some states, such as a checkpoint only when one is owed; a variable list of accounts; a resolver in the IDL; a value that needs arithmetic; or more than a few instructions |
| `remote` | Offchain search, such as a swap route. It is tier 2 or 3, so prefer the others. |

Recommend a builder for every operation that is not plainly static. A builder upgrades with the
program, and it fails at compile time when an instruction changes. A static recipe goes stale
with no signal. `intents/programs/kamino-builder` and `intents/programs/ore-builder` are builders
to copy. A new builder:

- Goes in `intents/programs/<name>`, and in the `members` of `intents/programs/Cargo.toml`.
- Takes its `declare_id!` from a new keypair. Keep the keypair out of the repository.
- Is called with `sha256("global:<function>")[..8]`. A `&[u8]` argument is a borsh `Vec<u8>`,
  and `{builder.bumps}` is the last argument. It sets the interface's outputs with `build.output`.
- Names the rent payer in an instruction only when that instruction creates an account. The
  planner refuses an instruction that names the rent payer and creates nothing, except an
  idempotent associated token account create.
- Has LiteSVM tests in `tests/` against the mainnet program and accounts of one slot. Copy
  `ore-builder/fixtures/dump.mjs`, and pin each program file in `programs/tools/fixture-programs.json`.

## 5. Write the drafts

- `intents/definitions/<organization>/organization.json`, when the organization is new. It holds
  `{ "authority": "<base58>" }`, or `{}` for the key that runs `apply`.
- For each interface and implementation, one file at the folders of its dotted name, such as
  `interfaces/vault/withdraw.json`. An implementation's name is its protocol, then its product
  when it has one, then the interface, such as `kamino.vault.withdraw`. A protocol that serves one
  interface family leaves the family out, such as `squads.v4.propose` and `splToken.transfer`.
  Each part is camelCase, with no dash. Copy the shape of a neighbour of the same kind, such as
  `solana.org/implementations/hastra/wylds/vault/cancelRequest.json` for a static recipe and
  `solana.org/implementations/kamino/vault/deposit.json` for a builder.
- The interface's `index` key holds its approvals, such as
  `"index": { "approveNewVersions": false, "approvals": { "solana.org/kamino.vault.withdraw": ["1.0.0"] } }`.
- The message starts with what the operation does, in words that a signer reads, such as
  `deposit {inputs.amount} of {inputs.asset} into Kamino {inputs.vault}`.
- Each postcondition bounds a value that the operation moves. A token flow names its owner and
  its mint. Each argument of a postcondition, and each mint of an amount display, is a reference.
  For native SOL, use a mint input with an `applies` hint that it `equals` the System program, or
  an output that the recipe sets.
- Write no placeholder, except the `"builder"` annotation that names a builder address before
  its deploy. `lint` must pass before you report.
- An `applies` hint narrows the implementation to the vaults, mints, or markets that it serves.
  An operation on a program with one instance, such as one board or one pool, needs none.

## 6. Prove each draft

Run each command on its own, from `intents/`. The `just` recipes are in `intents/justfile`. Run
their commands directly when `just` is not installed.

1. `cargo run -q -p sdp-intents-cli -- lint`.
2. Get a surfnet that forks mainnet, with the registry:
   - A new one: `just surfnet`, then `node programs/tools/deploy-surfnet.mjs` and
     `node e2e/playground.mjs`. These reset the registry.
   - One that runs already, which other people may use: run `sdp-intents plan --rpc … --keypair …` and check
     that only your organization's steps are pending, because `lint`, `plan`, and `apply` act on
     the whole tree. Then `sdp-intents apply --rpc … --keypair target/playground/wallets/authority.json`.
     That key is the registry admin, which creates an organization while the registry is gated.
     Place a new builder with the `surfnet_writeProgram` cheatcode.
3. For each implementation, `sdp-intents prepare <request> --rpc http://127.0.0.1:8899`, then
   `sdp-intents send <plan> --rpc … --keypair …` with a funded test key. `send` verifies the
   message first. A request:

   ```json
   { "spec": "sdp-intents@1.0", "kind": "plan", "payers": { "fee": "<payer>" },
     "intents": [{ "interface": "<id>@^1", "implementation": "<id>@^1", "inputs": { "amount": "1000" } }] }
   ```

   A `u64` is a string, and a list is a JSON array. Use a fee payer that is not the owner, so the
   owner's balances show only the operation.
4. Read the balances after each send, and compare them with the message.
5. Show the refusals. A bad input fails at `prepare`, in the builder or the simulation. To see the
   chain refuse, change state with a cheatcode between `prepare` and `send`. Then `verify_intent`
   or a Lighthouse assertion refuses it.

The surfnet reads each mainnet account on first use, and keeps that copy. Its clock can lag
mainnet. A program that works in rounds or epochs can need state that you set with
`surfnet_setAccount`. Write down each cheatcode that you use.

A new surfnet with clients attached, such as Photon, the service, or a wallet, can exceed the
rate limit of the public mainnet RPC. `deploy-surfnet.mjs` then fails with 429. Do not restart a
shared surfnet. Start a private one with `-p 8898 -w 8897`, and stop it when you finish.

An onchain refusal is a custom error code. A registry code is 6000 plus the index of its variant in
`programs/registry/src/error.rs`, such as 6026 for `WrongInstructionsHash`. The index in
`InstructionError` names the instruction. A code from a Lighthouse instruction is a failed assertion.

## 7. Report

- Each product of the protocol and its program. Name each product that you did not draft.
- Each operation that you drafted, its interface, and its recipe.
- Each generic interface that you reused, and each new one that you propose, with the reason.
- Each instruction that you left out, and why.
- What each send moved, and each refusal that you saw.
- The state that you set with cheatcodes.
- Each change that the drafts need outside `intents/definitions`, such as a workspace member.
- The open questions for the protocol, such as an account that the source and the IDL disagree on.
