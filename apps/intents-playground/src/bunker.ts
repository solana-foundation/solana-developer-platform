// Bunker mode: the browser wallet signs the text of each intent, never a transaction. The funds sit
// in the bunker's vault, a PDA, and a local wallet pays the fees (`programs/bunker`).

import { api, type BunkerPrepared } from "@/api";
import { base58, type Connected, signMessage, verifySignature } from "@/browser-wallet";

type Listener = (enabled: boolean) => void;

let enabled = true;
const listeners = new Set<Listener>();

/// Whether the browser wallet acts through its bunker. It starts on.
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

/// The wallet signs the text as it is. The page checks the signature before it sends, because a
/// wallet that signs other bytes would only fail onchain.
export async function signText(connected: Connected, prepared: BunkerPrepared): Promise<string> {
  const text = new TextEncoder().encode(prepared.text);
  const signature = await signMessage(connected, text);

  if (!(await verifySignature(connected.account.publicKey, text, signature))) {
    throw new Error(
      `${connected.wallet.name} signed other bytes than the text, so the page does not send it`
    );
  }

  return base58(signature);
}

/// The transaction with the owner's signature, signed and sent by `feePayer`, a local wallet. The
/// local wallet checks no segment, because the bunker checks the intent onchain, so every
/// instruction is one that the caller accepts unverified.
export async function sendSigned(
  prepared: BunkerPrepared,
  signature: string,
  feePayer: string
): Promise<string> {
  const built = await api.bunkerTransaction({
    owner: prepared.owner,
    call: prepared.call,
    signature,
    feePayer,
  });
  const unverified = Array.from({ length: built.instructions }, (_, index) => index);

  return (await api.send(built.transaction, unverified)).signature;
}
