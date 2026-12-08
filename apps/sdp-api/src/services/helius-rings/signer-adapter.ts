import { SigningError, type SigningErrorCode } from "@sdp/custody/signing";
import { derivationMessageBase64 } from "@sdp/helius-rings-sdk/custody-ka/seed";
import type { MovementOf } from "@sdp/types/movements";
import { getBase64Codec } from "@solana/codecs";
import {
  address,
  getAddressEncoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  isAddress,
  signatureBytes,
  type Transaction,
  type TransactionWithinSizeLimit,
  type TransactionWithLifetime,
  verifySignature,
} from "@solana/kit";
import {
  createSignableMessage,
  isMessagePartialSigner,
  isTransactionModifyingSigner,
  isTransactionPartialSigner,
  type TransactionSigner,
} from "@solana/signers";
import { getDb } from "@/db/client";
import { MoneyMovementRefusedError } from "@/lib/money-admission";
import type { SigningProviderType } from "@/services/adapters/signing";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { CustodyConfigStore } from "@/services/stores/custody-config.store";
import type { Env } from "@/types/env";
import { RingsAdapterError } from "./adapter-error";

/**
 * Signs the gateway-built outer transaction with the SDP custody signer.
 * Base64 bytes in, base64 bytes out — no SecretRef crosses this boundary, and
 * the transaction bytes are never logged here (they can carry routing
 * metadata the redaction registry does not model).
 */

/** Signer errors that a retry cannot fix. */
const NON_RETRYABLE_SIGNING_CODES: ReadonlySet<SigningErrorCode> = new Set<SigningErrorCode>([
  "PROVIDER_NOT_CONFIGURED",
  "WALLET_NOT_FOUND",
  "NOT_FOUND",
  "INVALID_REQUEST",
]);

/**
 * Providers that sign raw message bytes as-is, and reproducibly.
 *
 * Rings needs more than raw-byte signing: the shielded keys derive from the
 * owner's signature over Zolana's derivation message, re-derived on every use,
 * so the provider must return the exact same 64 bytes for that message forever.
 * A provider that fails either requirement cannot hold a Rings wallet at all.
 *
 * The omissions are deliberate, and none is a passing structural check.
 *
 * Cannot sign the bytes:
 *  - `coinbase_cdp` UTF-8-decodes the payload, and the derivation envelope opens
 *    with `0xff`, which is not valid UTF-8.
 *  - `utila` has a `signMessages` that throws, so `isMessagePartialSigner` says
 *    yes and the call fails afterwards — as a *retryable* signer failure, which
 *    would retry forever. Refusing up front is the difference.
 *  - `anchorage` does no transaction signing in SDP.
 *
 * Sign the bytes, but not reproducibly:
 *  - `fireblocks`, `para` and `dfns` are MPC custodians. No party holds the
 *    whole key, so none can compute the RFC 8032 deterministic nonce, and
 *    threshold EdDSA must randomize it anyway — deterministic nonces enable
 *    key recovery across signing ceremonies (RFC 9591 §"nonces MUST be
 *    sampled uniformly at random"; Fireblocks' SECURITY-MODEL.md documents
 *    CSPRNG nonces as deliberate). Same message, different signature, every
 *    call: the wallet derives a fresh identity per read and pauses on the
 *    first sync that misses the one it published. Re-keying cannot converge.
 *  - `ibm_haven` is unverified either way; refused until its signing is
 *    proven reproducible.
 *
 * `privy` and `turnkey` were verified reproducible against their live APIs
 * (identical signatures for repeated signs, 2026-09-11); `local` signs with
 * `@solana/kit`, which is RFC 8032 deterministic.
 *
 * Signing the bare `"TSPP/derive/v1"` payload instead would get CDP past this,
 * and is why it is not done: the bare payload yields a different seed, so those
 * wallets would fork onto identities no other provider can reproduce.
 */
const RAW_MESSAGE_SIGNING_PROVIDERS: ReadonlySet<SigningProviderType> = new Set([
  "local",
  "privy",
  "turnkey",
]);

export interface SignRingsOuterTransactionInput {
  env: Env;
  organizationId: string;
  projectId: string;
  /**
   * The address the transaction requires a signature from — the Rings wallet's
   * owner, which is also the fee payer of every outer transaction.
   *
   * Named explicitly rather than left to the organization's default signer.
   * Rings registers an identity *to* an owner and spends *from* it, so signing
   * with whichever wallet the org config happens to default to would at best
   * be rejected for a missing signature and at worst move the wrong wallet's
   * money.
   */
  owner: string;
  /**
   * The custody record the Rings wallet links to, when the caller has it: the
   * record its wallet scope was checked on, signed with when it still holds
   * the owner's key (HOO-2099).
   */
  custodyWalletId?: string | null;
  /**
   * The Rings wallet the signing flow runs for, when the gateway knows it:
   * the record it links to is preferred, as `custodyWalletId` is (HOO-2099).
   */
  ringsWalletId?: string | null;
  unsignedTxBase64: string;
  /**
   * The movement the transaction serves; the custody signer refuses a start
   * for an organization that may not start money (HOO-1955).
   */
  movement: Exclude<MovementOf<"helius_rings">, "helius_rings.key_derivation">;
  /** Test seam; production resolves the owner's custody wallet. */
  signer?: TransactionSigner;
}

export interface AssertRingsSignedTransactionMatchesInput {
  owner: string;
  unsignedTxBase64: string;
  signedTxBase64: string;
}

/**
 * Binds signer output to the exact transaction that passed the wire policy.
 *
 * A modifying signer is allowed by the generic Solana signer interface, but
 * Rings approves one immutable compiled message. The signed envelope must
 * therefore contain that message unchanged and exactly one non-null signature
 * in its sole owner slot.
 */
export async function assertRingsSignedTransactionMatches(
  input: AssertRingsSignedTransactionMatchesInput
): Promise<string> {
  try {
    const owner = address(input.owner);
    const unsigned = decodeCanonicalTransaction(input.unsignedTxBase64);
    const signed = decodeCanonicalTransaction(input.signedTxBase64);

    if (!equalBytes(unsigned.messageBytes, signed.messageBytes)) {
      throw new Error("signed message changed");
    }

    const unsignedSignatures = Object.entries(unsigned.signatures);
    const signedSignatures = Object.entries(signed.signatures);
    if (
      unsignedSignatures.length !== 1 ||
      unsignedSignatures[0]?.[0] !== owner ||
      unsignedSignatures[0]?.[1] !== null ||
      signedSignatures.length !== 1 ||
      signedSignatures[0]?.[0] !== owner ||
      signedSignatures[0]?.[1] === null
    ) {
      throw new Error("signed envelope has unexpected signatures");
    }

    const ownerSignature = signedSignatures[0][1];
    const ownerPublicKey = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(getAddressEncoder().encode(owner)),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    if (
      !(await verifySignature(ownerPublicKey, signatureBytes(ownerSignature), signed.messageBytes))
    ) {
      throw new Error("owner signature does not verify");
    }

    return getSignatureFromTransaction(signed);
  } catch {
    throw new RingsAdapterError(
      "signer_failed",
      "signer output does not match the approved transaction",
      { retryable: false }
    );
  }
}

function decodeCanonicalTransaction(value: string): Transaction {
  const bytes = new Uint8Array(getBase64Codec().encode(value));
  const [transaction, offset] = getTransactionDecoder().read(bytes, 0);
  if (offset !== bytes.length || !equalBytes(getTransactionEncoder().encode(transaction), bytes)) {
    throw new Error("noncanonical transaction");
  }
  return transaction;
}

function equalBytes(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** The test-seam signer, or the owner's custody signer with failures mapped once. */
type OwnerSignerInput = Pick<
  SignRingsOuterTransactionInput,
  "env" | "organizationId" | "projectId" | "owner" | "custodyWalletId" | "ringsWalletId"
> & { movement: MovementOf<"helius_rings"> };

/** The derivation message is an exit; every other message is bring-up. */
function ringsMessageMovement(
  input: Pick<SignRingsMessageInput, "owner" | "messageBase64">
): "helius_rings.key_derivation" | "helius_rings.bring_up" {
  // Not an address, so not a derivation request; resolving the signer refuses it.
  if (!isAddress(input.owner)) {
    return "helius_rings.bring_up";
  }
  return input.messageBase64 === derivationMessageBase64(input.owner)
    ? "helius_rings.key_derivation"
    : "helius_rings.bring_up";
}

async function ownerSigner(
  input: OwnerSignerInput & { signer?: TransactionSigner }
): Promise<TransactionSigner> {
  try {
    return input.signer ?? (await resolveOwnerSigner(input));
  } catch (error) {
    throw toSignerFailure(error);
  }
}

export async function signRingsOuterTransaction(
  input: SignRingsOuterTransactionInput
): Promise<string> {
  const base64 = getBase64Codec();

  const signer = await ownerSigner(input);
  let signed: Transaction;

  // The decoder returns an unbranded Transaction; the gateway built these
  // bytes as a complete compiled tx, which is what the signer brands assert.
  const transaction = getTransactionDecoder().decode(
    base64.encode(input.unsignedTxBase64)
  ) as Transaction & TransactionWithinSizeLimit & TransactionWithLifetime;

  try {
    if (isTransactionModifyingSigner(signer)) {
      [signed] = await signer.modifyAndSignTransactions([transaction]);
    } else if (isTransactionPartialSigner(signer)) {
      const [signatures] = await signer.signTransactions([transaction]);
      signed = { ...transaction, signatures: { ...transaction.signatures, ...signatures } };
    } else {
      throw new RingsAdapterError(
        "signer_failed",
        "custody signer cannot sign compiled transactions",
        { retryable: false }
      );
    }
  } catch (error) {
    throw toSignerFailure(error);
  }

  return base64.decode(getTransactionEncoder().encode(signed));
}

export interface SignRingsMessageInput {
  env: Env;
  organizationId: string;
  projectId: string;
  /** Base58 address of the key the message requires a signature from. */
  owner: string;
  /** The Rings wallet the flow runs for; see {@link SignRingsOuterTransactionInput}. */
  ringsWalletId?: string | null;
  messageBase64: string;
  /** Test seam; production resolves the owner's custody signer. */
  signer?: TransactionSigner;
}

/**
 * Ed25519 over raw message bytes with the same custody signer resolution as the
 * transaction path. Ring bring-up needs it for the auditor-key attestation,
 * which is a signed message rather than a transaction.
 */
export async function signRingsMessage(input: SignRingsMessageInput): Promise<string> {
  const base64 = getBase64Codec();

  // Shielded keys are re-derived from the derivation signature on every use,
  // withdrawals included, so that one message is never refused (an exit). Any
  // other message (ring bring-up's attestation and challenge) is a start.
  const signer = await ownerSigner({ ...input, movement: ringsMessageMovement(input) });
  if (!isMessagePartialSigner(signer)) {
    throw new RingsAdapterError("signer_failed", "custody signer cannot sign raw messages", {
      retryable: false,
    });
  }

  try {
    const [signatures] = await signer.signMessages([
      createSignableMessage(new Uint8Array(base64.encode(input.messageBase64))),
    ]);
    const signature = signatures?.[signer.address];
    if (!signature) {
      throw new RingsAdapterError(
        "signer_failed",
        "custody signing produced no signature for the named owner",
        { retryable: false }
      );
    }
    return base64.decode(signature);
  } catch (error) {
    throw toSignerFailure(error);
  }
}

/**
 * Resolves the custody wallet holding the owner's key.
 *
 * By public key rather than by the `custody_wallet_id` recorded on the rings
 * wallet: that link is the durable audit trail, but the only thing that makes
 * a signature valid is that it comes from the key the transaction names. The
 * lookup is scoped to the organization and to active wallets, so an owner
 * custody no longer controls fails here rather than at the chain. When
 * several active records hold the key, the linked record is preferred, so the
 * signer decides the same record the route's scope check named (HOO-2099).
 */
async function resolveOwnerSigner(input: OwnerSignerInput): Promise<TransactionSigner> {
  const wallet = await new CustodyConfigStore(getDb(input.env)).findActiveWalletByPublicKey(
    input.organizationId,
    input.projectId,
    input.owner,
    {
      custodyWalletId: input.custodyWalletId ?? null,
      ringsWalletId: input.ringsWalletId ?? null,
    }
  );
  if (!wallet) {
    throw new SigningError(`custody does not control ${input.owner}`, "WALLET_NOT_FOUND");
  }
  if (!RAW_MESSAGE_SIGNING_PROVIDERS.has(wallet.provider)) {
    // Raised as its own failure code rather than as a signer failure: nothing
    // signed and nothing broke, so "custody could not sign" would send an
    // operator looking for an outage. Names the provider, the requirement it
    // does not meet, and the providers that do — the only fix is moving the
    // wallet, and the message has to be able to say so on its own.
    throw new RingsAdapterError(
      "provider_unsupported",
      `custody provider ${wallet.provider} cannot back a Rings private wallet: its shielded keys are re-derived from an owner custody signature on every use, which needs a provider that signs raw messages and returns the same signature every time. Providers that do: ${[...RAW_MESSAGE_SIGNING_PROVIDERS].join(", ")}.`,
      { retryable: false }
    );
  }

  const custody = new CustodyRuntimeTargets(getDb(input.env), input.env);
  const signer = await custody.signer<"helius_rings">(
    {
      organizationId: input.organizationId,
      projectId: input.projectId,
      custodyWalletId: wallet.id,
    },
    input.movement
  );

  // Unreachable via the public-key lookup, but the cost of being wrong is
  // signing someone else's transfer. Names the row so an operator can find the
  // divergence between it and its provider.
  if (signer.address !== input.owner) {
    throw new SigningError(
      `custody wallet ${wallet.id} resolved ${signer.address} for owner ${input.owner}`,
      "WALLET_NOT_FOUND"
    );
  }

  return signer;
}

function toSignerFailure(error: unknown): RingsAdapterError | MoneyMovementRefusedError {
  if (error instanceof RingsAdapterError) return error;
  // A money-admission refusal is a decision, not a signer fault: it surfaces as
  // the 403 it is, and retrying will not change it.
  if (error instanceof MoneyMovementRefusedError) return error;
  if (error instanceof SigningError) {
    return new RingsAdapterError("signer_failed", error.message, {
      retryable: !NON_RETRYABLE_SIGNING_CODES.has(error.code),
      cause: error,
    });
  }
  return new RingsAdapterError("signer_failed", "custody signing failed", {
    retryable: true,
    cause: error,
  });
}
