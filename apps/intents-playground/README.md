# Intents playground

A local explorer for the intents registry: an interface is an endpoint, an implementation is a
provider behind it, and an intent is the request. It reads the registry on a local surfnet through
`sdp-intents-service`, and it is never deployed. `packages/sdp-intents/DESIGN.md`, section 4.14,
describes it.

The backend's [source guide](../../intents/crates/service/README.md) describes its controllers, request contracts, and service operations.

## Run it

Each step runs in its own terminal, from the repository root.

1. Start a surfnet that forks mainnet:

   ```sh
   surfpool start --network mainnet --no-tui --no-studio --no-deploy --airdrop-amount 0
   ```

2. Place the programs, fund the playground wallets, and publish the definitions. `just playground`
   in `intents/` runs this step and the next one:

   ```sh
   cd intents
   just build-programs idl fetch-zolana
   cargo build -p sdp-intents-cli -p sdp-intents-service -p sdp-intents-test-provider -p sdp-intents-local-wallet
   node programs/tools/deploy-surfnet.mjs
   node e2e/playground.mjs
   ```

3. Start the Privacy Rings indexer and prover, the Jupiter wrapper, the stand-in provider, the
   local wallet, and the service. The wallet holds the playground's keys: it builds Privacy Rings
   spends when the page asks, checks each spend's statement before it signs, and sends. The service
   holds no signing key. Explicit relay execution calls the configured Kora signer. It runs a prover for a build that asks it to prove:

   ```sh
   cd intents
   node programs/tools/zolana-services.mjs &
   node adapters/jupiter.mjs &
   ./target/debug/sdp-intents-test-provider &
   ./target/debug/sdp-intents-local-wallet --wallets target/playground/wallets --ring-indexer http://127.0.0.1:8784 --ring-asset EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v &
   ./target/debug/sdp-intents-service --allow-tamper --prover http://127.0.0.1:3001
   ```

4. Build the verifier module, start the playground, then open <http://localhost:5178>:

   ```sh
   pnpm --filter @sdp/intents-verifier build:wasm
   pnpm --filter intents-playground dev
   ```

`just idl` writes the IDL of each Anchor program, and `deploy-surfnet.mjs` places each IDL beside
its program, so Solana Explorer decodes the registry's instructions and errors.

The wallets are new keys in `intents/target/playground/wallets`, funded by cheatcodes. They hold
nothing on a real cluster.

## What it shows

- The registry: an accordion of each organization's interfaces and the implementations behind
  each interface. Each `.` in an interface name opens a group, so `solana.org/multisig.propose`
  is `solana.org` › `multisig` › `propose`. A search filters interfaces and implementations by id
  and opens the groups that hold a match. A switch shows unapproved implementations.
- The interface page: the display template as the title, the inputs as a form, the postconditions
  as guarantees, and each implementation with whether its `applies` checks hold.
- Solana Privacy Rings, on an interface with a shielded implementation: each wallet's private
  balances in the default ring, and a button that shields 1 SOL. `private.shield`, the
  `privacyRings.token.transfer` implementation of `token.transfer`, and `private.unshield` move SOL and
  SPL tokens into, inside, and out of the ring. Each implementation states its spend: the notes it
  creates, and what it deposits and withdraws. `privacyRings.token.transfer.shieldFirst` is a flow: it
  shields public funds, then transfers them. The tree lists the circuit that each spend proves
  with.
- Try it: each HTTP call of the request as a numbered card, with its code in curl, TypeScript, and
  Rust, and its answer. A transfer is two calls: `POST /v1/intents` to the service, then `POST
  /send` to the local wallet. An amount is a decimal, which the service converts with the mint's
  decimals. The answer's `progress` starts folded, because the caller only sends it back. A step to
  sign shows its message as it is, with the known name beside each address that the text holds in
  full, and `@sdp/intents-verifier` checks it in
  the browser as soon as it arrives. The verifier reads the registry from the surfnet's RPC
  through the dev server's `/rpc`, never from the service. `Sign and send` stays off until the
  verifier proves the step's message. A landed step shows each balance that it changed. A flow
  adds a wallet `build` for each private spend and a `continue` call after each step, and shows
  its steps as a bar. "Run every call" makes every call without a click. A run lives in memory: a
  change to the request starts a new run, and the Interface and Implementation tabs keep it.
- Browser wallet: the header's wallet menu lists each Wallet Standard wallet that registers, such
  as Phantom or Solflare, and a test key. Its Bunker mode switch stays across reloads. In bunker
  mode the wallet's bunker vault (`programs/bunker`) holds the funds and shows as a wallet, the
  wallet signs the text of each intent. The local wallet or optional Kora relay pays the network fee.
  `POST /v1/intents` returns the text. The owner signs it with `signMessage`, then
  `POST /v1/intents/continue` builds and submits through the selected relay.
  Without relay execution, it returns the transaction for the local wallet to sign and send through `POST /send`.
  With bunker mode off, the wallet signs transactions from its own account. The
  surfnet funds whichever spends when the wallet connects.

  To use Phantom or Solflare, install the extension, open the playground, and pick it in the
  wallet menu. The wallet signs text only, so its network setting does not matter, and its key
  holds nothing on mainnet. The test key is an Ed25519 key in the page. It signs with no prompt and
  signs no transaction, so it acts only through a bunker.

- Private bunker: in bunker mode, the wallet signs the Privacy Rings derivation message once, then
  registers, shields USDC from a local wallet, and sends it privately to another owner. The service
  builds each spend (`/v1/bunker/private/*`), the wallet signs its text, and the page proves the
  signature in a worker with xark-wasm (`just build-prover`). The dev server serves the page
  cross-origin isolated, so the worker proves on every core.
- Labels: in bunker mode, the sidebar lists the vault's book, whose labels the bunker's text prints,
  then each organization list that an interface names in `suggestions`. A list only suggests input
  values, and no message prints it. "Save all to my labels" adds the list's new entries to the book,
  six at most in one `labels.add`. "Add label" under an input, or `+` on an address in a message,
  adds one. Each `labels.add` runs in Try it through the loop of `POST /v1/intents`. An input with
  a `labelKind` offers the list's entries of that kind, each with its publisher.
- Deprecation: a deprecated interface or implementation shows a badge in the tree and on its
  candidate, with its replacement and end of life, and the first answer lists the warnings.
- Interface: the selected interface, its authorities and versions, and its document as the registry holds it.
- Implementation: the selected implementation, its versions, and its document as the registry holds it.

"Try to break it" holds the attacks. "Tamper with the transaction" makes the service change one byte
of a built instruction. The verifier still proves the plan's message, because it reads only
`verify_intent`, and `verify_intent` refuses the transaction when the wallet sends it.

The Ondo implementations route through the Jupiter wrapper, at tier 2. Their side panel has a switch that
makes the wrapper also approve an attacker, which the segment's assertions refuse. The test
provider's implementation returns a transaction that the provider signed, at tier 3. Turn both onchain
checks off to accept it. The browser's verifier proves none of its instructions, because no
`verify_intent` holds them. Hastra's implementations show the request interfaces, which settle later.

A builder cannot name its rent payer as one of its own accounts yet, so a wallet that deposits into
a vault cannot also pay the fee. The playground defaults the fee payer to `alice` for that reason.

### Local Kora relay

With the surfnet running, start the backend with `cd intents && just playground-kora`.
This builds a pinned Kora CLI and applies the account-creation compatibility patch.
The source and binary stay under `intents/target/kora`. No Docker or Redis is required.
The frontend starts with its usual dev command.

In bunker mode, the owner approves one text containing the intent and an exact relay fee:

```text
… | paying transaction fee of 0.000005 SOL to relay <address> || bunker on mainnet | nonce …
```

The vault pays this fee atomically with the intent. The default quote is 5,000 lamports.
The SDK sends compact bunker instructions. The transaction carries the owner's signature, without the full readable signing text.
The registry renders that same text and verifies the signature directly. It returns no large message through CPI.
Document IDs come from the registry version accounts. Public-key inputs use account references, including address arrays and relay fee accounts.
The approval indexes and the complete inner instruction list remain present and verified.

The vault also pays operation account rent. The signed text binds its rent cap and full vault address.
Onchain guarantees must remain enabled for vault-funded rent. An explicit external rent payer remains supported.
Kora funds the initial bunker state and wallet lookup accounts. This fixed quote is not a live network-fee estimate.
Kora holds a separate funded test key. The local wallet does not hold that key.
The runner stores keys in the ignored `target/playground/kora` directory and authenticates Kora calls.

The optional fee also supports SPL Token and plain Token-2022 mints. Set
`INTENTS_BUNKER_RELAY_MINT=<mint>` and `INTENTS_BUNKER_RELAY_FEE=<base-unit amount>` before starting the backend.
The signed text shows the full mint and amount in base units. The vault and recipient need existing token accounts.

The wallet menu has a **Maximum message lifetime** control. It defaults to five minutes.
Choose a preset, including 24 hours, or enter a custom number of seconds. Select **Save message lifetime** and sign the settings text.
The program stores the maximum onchain. A policy change invalidates pending authorizations.
Public bunker messages sign `valid from` and `expires` times. They do not require `after slot` or a retained slot hash.
A request defaults `options.validForSeconds` to the wallet maximum and can choose a shorter duration.
The program rejects a future start, an expired message, or a duration above the current maximum.
The signed times describe the validity window, rather than attest when the signature was created.
Private ring messages keep their existing proof and SlotHashes rules.

The local settings API is `POST /v1/wallets/{vault}/settings`.
Send `{ kind: "prepare", maxMessageAgeSeconds: 86400, execution: { type: "relay", relay: "local-kora" } }`.
Sign the returned `text`, then send `{ kind: "submit", authorization, signature }` to the same endpoint.
The local relay sponsors settings changes. Without relay execution, supply `payers.fee` and send the returned transaction.
`GET /v1/bunker/{owner}` includes `maxMessageAgeSeconds`.
Run `just e2e-bunker-expiry` to verify policy changes, owner signatures, and execution beyond the former slot window.
The runner creates the recipient's account. The token transfer must credit the exact quoted amount.
Transfer-fee tokens and hooks requiring extra accounts are unsupported.
The vault needs SOL for account rent even when it pays the relay in a token.

The form shows “Local Kora pays the network fee” when the backend advertises its relay.
Send the request, then approve the text. The playground continues and relays automatically.
The console shows three calls: request, text signature, and continuation. The continuation result links the submitted transaction.
The bunker metadata refreshes every five seconds after a backend restart.

Operation requests identify the wallet by its vault address:

```json
{
  "spec": "sdp-intents@1.0",
  "kind": "plan",
  "wallet": { "address": "<vault address>", "type": "bunker" },
  "execution": { "type": "relay", "relay": "local-kora" },
  "intents": []
}
```

Replace the empty intents list with the operation. No owner key or payer addresses are needed for relay execution.
The service reads the wallet lookup and bunker state to resolve the signing authority.
It resolves the relay fee payer from its configuration and defaults rent to the vault.
Without `execution`, `payers.fee` selects the wallet that signs and submits the transaction.

Wallet setup uses `POST /v1/wallets` with `{ type: "bunker", owner, execution }` once.
The playground completes setup when bunker mode connects, including lookup registration for existing bunkers.
Without Kora, setup returns a transaction for the local fee payer.
Operation requests never need the setup owner's address. A missing or invalid lookup fails closed.
`continue` returns `transactions: [{ step, signature }]` after relay submission.
There is no relay dispatch field or second client signing step.
Progress uses version 2. Start a new request after upgrading from the earlier prototype contract.

Run `just e2e-bunker-kora` against that backend. It checks payment, replay protection, altered fees,
extra instructions, vault-funded rent, altered rent caps, and atomic failure.
It also bypasses the gateway to check the program's signed fee and rent clauses.
Private bunker spends continue to use the existing local wallet path.
