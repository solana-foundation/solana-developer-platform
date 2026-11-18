// The surfnet's cheatcodes fund the account that a browser wallet spends from, with SOL and the
// tokens that the first intents use. A key that a real wallet holds then needs nothing on mainnet.

import { useSyncExternalStore } from "react";

import { api } from "@/api";
import { MINTS } from "@/known";

const FUNDED_LAMPORTS = 10_000_000_000;
const FUNDED_TOKEN_UNITS = 1_000_000_000;
// biome-ignore lint/security/noSecrets: a public mainnet address.
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const FUNDED_TOKENS = ["USDC", "USDT"];

type Listener = () => void;

const funded = new Set<string>();
const listeners = new Set<Listener>();

function subscribe(listener: Listener) {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

/// Whether the surfnet funded `address` in this page.
export function useFunded(address: string | null): boolean {
  return useSyncExternalStore(subscribe, () => address !== null && funded.has(address));
}

/// Funds the connected wallet's own account and its bunker's vault, so that it can spend in either
/// mode. Each address is funded once in a page.
export async function fundWallet(owner: string): Promise<void> {
  const bunker = await api.bunker(owner);

  for (const address of [owner, bunker.vault].filter((address) => !funded.has(address))) {
    await fundOnSurfnet(address);
  }
}

export async function fundOnSurfnet(address: string): Promise<void> {
  await cheat("surfnet_setAccount", [address, { lamports: FUNDED_LAMPORTS }]);

  for (const mint of MINTS.filter((listed) => FUNDED_TOKENS.includes(listed.symbol))) {
    await cheat("surfnet_setTokenAccount", [
      address,
      mint.address,
      { amount: FUNDED_TOKEN_UNITS },
      TOKEN_PROGRAM,
    ]);
  }

  funded.add(address);
  for (const listener of listeners) listener();
}

async function cheat(method: string, params: unknown[]) {
  const response = await fetch("/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body: unknown = await response.json();
  const error = typeof body === "object" && body !== null ? Reflect.get(body, "error") : null;

  if (error !== null && error !== undefined) throw new Error(`${method}: ${JSON.stringify(error)}`);
}
