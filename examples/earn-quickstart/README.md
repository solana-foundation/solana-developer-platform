# Earn quickstart

Prepare, sign, submit and poll one Earn deposit with native `fetch`, in one
function: [`earn.ts`](./earn.ts). The
[quickstart guide](https://platform-devnet.solana.com/docs/earn/quickstart)
walks through the same calls.

## Run it locally

`dry-run.ts` answers with local fake responses and a fake signature, so it
needs no API key, wallet, dependencies or funds:

```bash
git clone https://github.com/solana-foundation/solana-developer-platform.git
cd solana-developer-platform/examples/earn-quickstart
node dry-run.ts
```

It runs on Node.js 24.22.1 or newer, and ends with:

```text
Result: completed
```

## Use it with your wallet

[Create a devnet API key](https://platform-devnet.solana.com/dashboard?return_to=%2Fdashboard%2Fapi-keys%2Fnew)
with Earn Execute, which includes Read, and keep it on your server.
Choose a [strategy that accepts deposits](https://platform-devnet.solana.com/docs/earn/strategies#pick-one-that-accepts-deposits).
Fund the owner wallet with its deposit token and devnet SOL for fees and
account rent.

```ts
import { deposit } from "./earn.ts";

const apiKey = process.env.SDP_API_KEY;
if (!apiKey) throw new Error("Set SDP_API_KEY");

const operation = await deposit({
  apiUrl: "https://sdp-api-devnet.solana.com",
  apiKey,
  deposit: {
    strategyId: "<strategy-id>",
    source: { ownerAddress: "<wallet-address>" },
    amount: { mint: "<deposit-mint>", value: "10" },
  },
  idempotencyKey: savedKey,
  sign: signWithOwnerWallet,
});
```

`sign` gets the unsigned transaction (base64) and the operation. Show
`operation.terms` to the customer, then return the transaction
[signed](https://solana.com/docs/core/transactions) by the owner's wallet,
base64-encoded. Any wallet that can sign a v0 transaction works.

Save a UUID as `idempotencyKey` before calling. Retry a lost response with
the same input and key. If SDP replays a signing prompt, the example reads
the current operation before asking the wallet to sign. Save the exact
signed bytes before submission and return them if `sign` is called again
for the same action ID and version.

`deposit` polls only while SDP returns `nextAction.type: "wait"`, up to 60
times. If it returns a pending operation, keep tracking that operation by
ID. If the wallet never signed and the transaction's last valid block
height has passed, you can prepare again with a new key. After an uncertain
submission, keep tracking until SDP reports the outcome.
Run the tests with `node --test earn.test.ts`.
