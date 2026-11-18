# Intents playground

A local explorer for the intents registry: an interface is an endpoint, an implementation is a
provider behind it, and an intent is the request. It reads the registry on a local surfnet through
`sdp-intents-service`, and it is never deployed. `packages/sdp-intents/DESIGN.md`, section 4.14,
describes it.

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
   holds no key and never calls the wallet. It runs a prover for a build that asks it to prove:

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
  `privacy-rings-transfer` implementation of `token.transfer`, and `private.unshield` move SOL and
  SPL tokens into, inside, and out of the ring. Each implementation states its spend: the notes it
  creates, and what it deposits and withdraws. `privacy-rings-shield-and-transfer` is a flow: it
  shields public funds, then transfers them. The tree lists the circuit that each spend proves
  with.
- Try it: each HTTP call of the request as a numbered card, with its code in curl, TypeScript, and
  Rust, and its answer. A transfer is two calls: `POST /v1/intents` to the service, then `POST
  /send` to the local wallet. An amount is a decimal, which the service converts with the mint's
  decimals. The answer's `progress` starts folded, because the caller only sends it back. A step to
  sign shows its message with the known addresses named, and `@sdp/intents-verifier` checks it in
  the browser as soon as it arrives. The verifier reads the registry from the surfnet's RPC
  through the dev server's `/rpc`, never from the service. `Sign and send` stays off until the
  verifier proves the step's message. A landed step shows each balance that it changed. A flow
  adds a wallet `build` for each private spend and a `continue` call after each step, and shows
  its steps as a bar. "Run every call" makes every call without a click. A run lives in memory: a
  change to the request starts a new run, and the Interface and Implementation tabs keep it.
- Browser wallet: a Wallet Standard wallet, such as Phantom or Solflare. Bunker mode is on by
  default: the wallet's bunker vault (`programs/bunker`) holds the funds and shows as a wallet, the
  wallet signs the text of each intent, and a local wallet sends the transaction and pays its fees.
  Try it then calls `POST /v1/bunker/prepare` and shows the text byte for byte under "What the
  owner signs". "Sign in Phantom and send" opens the wallet's `signMessage` prompt with that text,
  checks the signature in the page, then calls `POST /v1/bunker/transaction` and the local wallet's
  `POST /send`. With bunker mode off, the wallet signs transactions from its own account. "Fund on
  the surfnet" funds whichever spends.

  To use Phantom or Solflare, install the extension, open the playground, and click "Connect
  Phantom". Pick "Phantom bunker" as the account that spends, and click "Fund on the surfnet". The
  wallet signs text only, so its network setting does not matter, and its key holds nothing on
  mainnet. Without an extension, "Use a test key" makes an Ed25519 key in the page. The test key
  signs with no prompt and signs no transaction, so it acts only through a bunker.
- Private bunker: in bunker mode, the wallet signs the Privacy Rings derivation message once, then
  registers, shields USDC from a local wallet, and sends it privately to another owner. The service
  builds each spend (`/v1/bunker/private/*`), the wallet signs its text, and the page proves the
  signature in a worker with xark-wasm (`just build-prover`). The dev server serves the page
  cross-origin isolated, so the worker proves on every core.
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
