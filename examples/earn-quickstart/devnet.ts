import { deposit, type Operation, withdraw } from "./earn.ts";
import { openWallet } from "./wallet.ts";

interface Strategy {
  id: string;
  name: string;
  capabilities: { deposit: boolean };
}

const apiUrl = "https://sdp-api-devnet.solana.com";
// biome-ignore lint/security/noSecrets: devnet USDC's public mint address
const usdc = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

const apiKey = process.env.SDP_API_KEY;
const walletFile = process.argv[2];
if (!apiKey || !walletFile) {
  throw new Error("Set SDP_API_KEY, then run: node devnet.ts wallet.json");
}
const wallet = await openWallet(walletFile);

/** A completed operation's result. Anything else stops the run. */
function resultOf({ id, status, result, error }: Operation) {
  if (status !== "completed" || result === null) {
    throw new Error(`${id} is ${status}${error ? `: ${error.message}` : ""}`);
  }
  return result;
}

// Only an instant strategy can pay the withdrawal back right after the deposit.
const discovery = await fetch(
  new URL(`/v1/earn/discovery?liquidityTerm=instant&depositMint=${usdc}`, apiUrl),
  { headers: { Authorization: `Bearer ${apiKey}` } }
);
if (!discovery.ok) throw new Error(`Discovery failed: ${await discovery.text()}`);
// SAFETY: discovery answers 200 with this body, and the check above stops on anything else.
const { strategies } = ((await discovery.json()) as { data: { strategies: Strategy[] } }).data;
const strategy = strategies.find(({ capabilities }) => capabilities.deposit);
if (!strategy) throw new Error("No instant strategy accepts devnet USDC from your organization");

const flow = {
  apiUrl,
  apiKey,
  // Your app shows these terms to the owner before asking for a signature.
  sign: (transaction: string, { terms }: Operation) => {
    console.log("Terms:", terms);
    return wallet.sign(transaction);
  },
};

console.log("Strategy:", strategy.name);
const deposited = resultOf(
  await deposit({
    ...flow,
    // Your app saves this key before calling, so it can retry.
    idempotencyKey: crypto.randomUUID(),
    deposit: {
      strategyId: strategy.id,
      source: { ownerAddress: wallet.address },
      amount: { mint: usdc, value: "10" },
    },
  })
);
console.log("Deposited:", deposited.positionId);

const withdrawn = resultOf(
  await withdraw({
    ...flow,
    idempotencyKey: crypto.randomUUID(),
    withdrawal: { positionId: deposited.positionId, amount: { kind: "all" } },
  })
);
// SDP leaves the amount null when it can't prove it.
console.log("Withdrew:", withdrawn.settledAmount ?? "amount not reported");
