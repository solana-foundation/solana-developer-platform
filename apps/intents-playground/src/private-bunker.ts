// A bunker owner's private spends (`DESIGN.md`, 4.17). The browser wallet signs the derivation
// message once, then the text of each spend. The service builds the pool's spend, the page proves in
// a worker, and a local wallet pays. The proof binds every note to the owner.

import {
  api,
  type BunkerTransaction,
  type PrivateAction,
  type PrivateCall,
  type PrivatePrepared,
} from "@/api";
import { base58, type Connected, signMessage, verifySignature } from "@/browser-wallet";
import { type Proved, prove } from "@/prover";

export type Step = "preparing" | "signing" | "proving" | "sending";

export interface Sent {
  signature: string;
  proved: Proved;
}

type Listener = () => void;

/// The derivation signature of each owner, for this page's life. It gives the nullifier secret, so
/// the page sends it only to the service that it runs.
const derivations = new Map<string, string>();
const listeners = new Set<Listener>();

export const derivationStore = {
  get: (owner: string): string | null => derivations.get(owner) ?? null,
  subscribe: (listener: Listener) => {
    listeners.add(listener);

    return () => listeners.delete(listener);
  },
};

/// Signs the derivation message in the owner's wallet, once. Ed25519 signs deterministically, so
/// the wallet gives the same signature each time, and the same keys derive from it.
export async function unlock(connected: Connected): Promise<string> {
  const owner = connected.account.address;
  const info = await api.privateBunker(owner);
  const message = fromBase64(info.derivationMessage);
  const signature = await signMessage(connected, message);

  if (!(await verifySignature(connected.account.publicKey, message, signature))) {
    throw new Error(`${connected.wallet.name} signed other bytes than the derivation message`);
  }

  const derivation = base58(signature);
  derivations.set(owner, derivation);
  for (const listener of listeners) listener();

  return derivation;
}

/// Adds the owner to the user tree. The leaf hides the owner, and the proof shows that it holds the
/// owner's key and the nullifier key of the owner's own derivation signature.
export async function register(
  owner: string,
  derivation: string,
  feePayer: string,
  onStep: (step: Step) => void
): Promise<Sent> {
  onStep("preparing");
  const registration = await api.privateRegister(owner, derivation);

  onStep("proving");
  const proved = await prove(registration.circuit, registration.inputs);

  onStep("sending");
  return { signature: await send(registration.call, proved, feePayer), proved };
}

/// Prepares `action`, then has the owner's wallet sign its text and proves the signature in the
/// worker. `review` sees the text before the wallet does.
export async function spend(
  connected: Connected,
  derivation: string,
  feePayer: string,
  action: PrivateAction,
  hooks: { onStep: (step: Step) => void; review: (prepared: PrivatePrepared) => void }
): Promise<Sent> {
  hooks.onStep("preparing");
  const owner = connected.account.address;
  const prepared = await api.privatePrepare({ owner, derivation, feePayer, action });
  hooks.review(prepared);

  hooks.onStep("signing");
  const message = fromBase64(prepared.message);
  const signature = await signMessage(connected, message);

  if (!(await verifySignature(connected.account.publicKey, message, signature))) {
    throw new Error(
      `${connected.wallet.name} signed other bytes than the text, so the page proves nothing`
    );
  }

  hooks.onStep("proving");
  const inputs = { ...prepared.inputs, signature: circuitSignature(signature) };
  const proved = await prove(prepared.circuit, inputs);

  hooks.onStep("sending");
  return { signature: await send(prepared.call, proved, feePayer), proved };
}

/// The call with its proof, signed and sent by `feePayer`, a local wallet. The ring program checks
/// the call onchain, so its one instruction is one that the caller accepts unverified.
async function send(call: PrivateCall, proved: Proved, feePayer: string): Promise<string> {
  const built: BunkerTransaction = await api.privateTransaction({
    call,
    proof: toBase64(proved.proof),
    feePayer,
  });
  const unverified = Array.from({ length: built.instructions }, (_, index) => index);

  return (await api.send(built.transaction, unverified)).signature;
}

/// A wallet's signature as the circuit takes it: R, then S big-endian. A wallet gives S
/// little-endian.
function circuitSignature(signature: Uint8Array): string {
  const reordered = new Uint8Array([...signature.slice(0, 32), ...signature.slice(32).reverse()]);

  return `0x${Array.from(reordered, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}
