# Earn quickstart

Deposit into an Earn strategy and withdraw again with native `fetch`.
[`earn.ts`](./earn.ts) makes the API calls and [`wallet.ts`](./wallet.ts) signs.
The [quickstart guide](https://platform-devnet.solana.com/docs/earn/quickstart)
walks through the same calls.

## Try it offline

`dry-run.ts` answers a deposit with local fake responses and a fake signature,
so it needs no API key, wallet, dependencies or funds:

```bash
git clone https://github.com/solana-foundation/solana-developer-platform.git
cd solana-developer-platform/examples/earn-quickstart
node dry-run.ts
```

It runs on Node.js 24.22.1 or newer, and ends with:

```text
Result: completed
```

## Run it on devnet

`devnet.ts` deposits 10 devnet USDC, then withdraws the wallet's whole position
in that strategy, earlier deposits included.

1. [Create a devnet API key](https://platform-devnet.solana.com/dashboard?return_to=%2Fdashboard%2Fapi-keys%2Fnew)
   with Earn Execute, which includes Read.
2. Create a wallet with `solana-keygen new --outfile wallet.json`.
3. Send it devnet SOL ([faucet](https://faucet.solana.com/)) for fees and account
   rent, and devnet USDC ([faucet](https://faucet.circle.com/)).
4. Run it:

   ```bash
   pnpm install
   export SDP_API_KEY="<your-key>"
   node devnet.ts wallet.json
   ```

It ends with `Withdrew:` and the amount.

## Use it in your app

Call `deposit` and `withdraw` from your server, as [`devnet.ts`](./devnet.ts)
does, with your own `sign`.

`sign` gets the unsigned transaction (base64) and the operation. Show
`operation.terms` to the customer, then return the transaction
[signed](https://solana.com/docs/core/transactions) by the owner's wallet,
base64-encoded. Any wallet that can sign a v0 transaction works.

Save a UUID as `idempotencyKey` before calling. Retry a lost response with
the same input and key. If SDP replays a signing prompt, the example reads
the current operation before asking the wallet to sign. Save the exact
signed bytes before submission and return them if `sign` is called again
for the same action ID and version.

Both functions poll up to 60 times while SDP returns `nextAction.type: "wait"`.
If one returns a pending operation, keep tracking it by ID. If the wallet never
signed and the transaction's last valid block height has passed, you can prepare
again with a new key. After an uncertain submission, keep tracking until SDP
reports the outcome.

Run the tests with `node --test earn.test.ts`. The signing test,
`wallet.test.ts`, needs `pnpm install` first.
