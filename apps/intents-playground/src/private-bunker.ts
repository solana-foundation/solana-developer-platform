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
import { type Connected, signMessageChecked } from "@/browser-wallet";
import { base58, fromBase64, toBase64 } from "@/encoding";
import { type Proved, prove } from "@/prover";
import { createStore } from "@/store";
import { ownerMessages } from "@/verifier";

export type Step = "preparing" | "signing" | "proving" | "sending";

export interface Sent {
  signature: string;
  proved: Proved;
}

/// The derivation signature of each owner, for this page's life. It gives the nullifier secret, so
/// the page sends it only to the service that it runs.
const derivations = createStore<ReadonlyMap<string, string>>(new Map());

export const derivationStore = {
  get: (owner: string): string | null => derivations.get().get(owner) ?? null,
  subscribe: derivations.subscribe,
};

/// Signs the derivation message in the owner's wallet, once. Ed25519 signs deterministically, so
/// the wallet gives the same signature each time, and the same keys derive from it. The page builds
/// the message itself, because a service that chose the bytes could have the wallet sign anything.
export async function unlock(connected: Connected): Promise<string> {
  const owner = connected.account.address;
  const message = fromBase64((await ownerMessages(owner)).derivation);
  const signature = await signMessageChecked(connected, message, "the derivation message");
  const derivation = base58(signature);
  derivations.set(new Map([...derivations.get(), [owner, derivation]]));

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
  const registration = await api.privateRegister(owner, derivation, feePayer);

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

  // The wallet signs the text that `review` showed, padded here. The service's padded bytes must be
  // the same, because the circuit proves the signature of the bytes that the service committed to.
  const padded = (await ownerMessages(owner, prepared.text)).spend ?? "";
  if (padded !== prepared.message) {
    throw new Error("The service's signed bytes are not the text that the page shows.");
  }

  hooks.onStep("signing");
  const signature = await signMessageChecked(
    connected,
    fromBase64(padded),
    "the text, so the page proves nothing"
  );

  hooks.onStep("proving");
  const inputs = { ...prepared.inputs, signature: circuitSignature(signature) };
  const proved = await prove(prepared.circuit, inputs);

  hooks.onStep("sending");
  return { signature: await send(prepared.call, proved, feePayer), proved };
}

/// The call with its proof, signed and sent by `feePayer`, a local wallet. The ring program checks
/// the call onchain. The wallet reads the relay shape itself, so the page lists nothing unverified.
async function send(call: PrivateCall, proved: Proved, feePayer: string): Promise<string> {
  const built: BunkerTransaction = await api.privateTransaction({
    call,
    proof: toBase64(proved.proof),
    feePayer,
  });
  return (await api.send(built.transaction, [])).signature;
}

/// A wallet's signature as the circuit takes it: R, then S big-endian. A wallet gives S
/// little-endian.
function circuitSignature(signature: Uint8Array): string {
  const reordered = new Uint8Array([...signature.slice(0, 32), ...signature.slice(32).reverse()]);

  return `0x${Array.from(reordered, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
