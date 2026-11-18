// Bunker mode: the browser wallet signs the text of each intent, never a transaction. The funds sit
// in the bunker's vault, a PDA, and a local wallet pays the fees (`programs/bunker`). The request
// names the bunker as its `signer`, and the loop of `POST /v1/intents` asks for the text first.

import { base58, type Connected, signMessage, verifySignature } from "@/browser-wallet";

type Listener = (enabled: boolean) => void;

let enabled = false;
const listeners = new Set<Listener>();

/// Whether the browser wallet acts through its bunker. It starts off.
export const bunkerMode = {
  get: (): boolean => enabled,
  set: (value: boolean) => {
    enabled = value;
    for (const listener of listeners) listener(value);
  },
  subscribe: (listener: Listener) => {
    listeners.add(listener);

    return () => listeners.delete(listener);
  },
};

/// Whether `request` spends from the vault: a bunker's vault is no key, so only the bunker can sign
/// for it.
export function spendsFrom(request: object, vault: string): boolean {
  return JSON.stringify(request).includes(`"${vault}"`);
}

/// The wallet signs the text as it is, and the page checks the signature before it continues,
/// because a wallet that signs other bytes would only fail onchain. The signature is base58.
export async function signText(connected: Connected, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const signature = await signMessage(connected, bytes);

  if (!(await verifySignature(connected.account.publicKey, bytes, signature))) {
    throw new Error(
      `${connected.wallet.name} signed other bytes than the text, so the page does not send it`
    );
  }

  return base58(signature);
}
