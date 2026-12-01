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
with Earn Execute, which includes Read, and keep it on your server. Then:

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

Generate `idempotencyKey` once per deposit and save it before calling. If the
process dies or a response is lost, call `deposit` again with the same key: it
replays the same requests instead of depositing twice. Replaying a submit needs
the same signed bytes: if your wallet can sign the same transaction differently,
save what `sign` returns and return it on a retry. If the first call stopped
before submitting and its transaction has since expired, the retry ends
`failed`: deposit again with a new key.

`deposit` returns when the operation is `completed`, `failed` or `cancelled`,
or after 60 polls; a pending result means keep polling the same operation.
Run the tests with `node --test earn.test.ts`.
