// The fallback signer for a browser with no wallet extension, such as a headless test. It is an
// Ed25519 key that the page makes and holds in memory, shaped as a Wallet Standard wallet. It
// signs with no prompt, so it shows nothing to an owner, and a reload makes a new key.

import type { StandardWallet } from "@/browser-wallet";
import { base58 } from "@/encoding";

export const TEST_WALLET_NAME = "Test key";

const ICON = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>";

export function isTestWallet(wallet: StandardWallet): boolean {
  return wallet.name === TEST_WALLET_NAME;
}

/// A new in-page key that supports `standard:connect` and `solana:signMessage` only. It signs no
/// transaction, so it acts only through a bunker.
export async function createTestWallet(): Promise<StandardWallet> {
  const keys = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const account = { address: base58(publicKey), publicKey };

  const signMessage = async ({ message }: { message: Uint8Array }) => [
    {
      signedMessage: message,
      signature: new Uint8Array(
        await crypto.subtle.sign("Ed25519", keys.privateKey, Uint8Array.from(message))
      ),
    },
  ];

  return {
    name: TEST_WALLET_NAME,
    icon: ICON,
    accounts: [account],
    features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "solana:signMessage": { version: "1.0.0", signMessage },
    },
  };
}
