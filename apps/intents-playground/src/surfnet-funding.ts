// The surfnet's cheatcodes fund the account that a browser wallet spends from, with SOL and the
// tokens that the first intents use. A key that a real wallet holds then needs nothing on mainnet.

import { useSyncExternalStore } from "react";

import { bunkerOf } from "@/bunker";
import { MINTS } from "@/known";
import { surfnetRpc } from "@/rpc";
import { createStore } from "@/store";

const FUNDED_LAMPORTS = 10_000_000_000;
const FUNDED_TOKEN_UNITS = 1_000_000_000;
// biome-ignore lint/security/noSecrets: a public mainnet address.
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const FUNDED_TOKENS = ["USDC", "USDT"];

const funded = createStore<ReadonlySet<string>>(new Set());

/// Whether the surfnet funded `address` in this page.
export function useFunded(address: string | null): boolean {
  return useSyncExternalStore(
    funded.subscribe,
    () => address !== null && funded.get().has(address)
  );
}

/// Funds the connected wallet's own account and its bunker's vault, so that it can spend in either
/// mode. Each address is funded once in a page.
export async function fundWallet(owner: string): Promise<void> {
  const bunker = await bunkerOf(owner);

  for (const address of [owner, bunker.vault].filter((address) => !funded.get().has(address))) {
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

  funded.set(new Set([...funded.get(), address]));
}

async function cheat(method: string, params: unknown[]) {
  const body = await surfnetRpc(method, params);
  const error = typeof body === "object" && body !== null ? Reflect.get(body, "error") : null;

  if (error !== null && error !== undefined) throw new Error(`${method}: ${JSON.stringify(error)}`);
}
