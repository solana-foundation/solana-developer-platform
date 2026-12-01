import { CUSTODY_CLUSTER_CONFIG } from "@sdp/custody/cluster-config";
import { type Proposal, ProviderCallError } from "@sdp/custody/outcome";
import { runInClusterScope } from "@sdp/rpc/scope";
import { FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES } from "@sdp/types/fireblocks";
import type { OperationProposalBinding } from "@sdp/types/operations";
import {
  AccountRole,
  appendTransactionMessageInstruction,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signatureBytes,
} from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import type { MoneyAdmissionDecision } from "@/lib/money-admission";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { required } from "@/test/helpers/required";
import { type ProposalAccess, ProposalNotSentError } from "./admitted-proposer";
import {
  admittedTransactionProposer,
  type TransactionProposalPort,
} from "./admitted-transaction-proposer";

const owner = syntheticAddress(1);
const feePayer = syntheticAddress(2);
const access: ProposalAccess = {
  apiKey: "live_key",
  apiSecretPem: "not-read-by-test-port",
  vaultAccountId: "42",
  publicKey: owner,
  connectionId: "connection_1",
  accountFingerprint: "fingerprint",
  assetId: CUSTODY_CLUSTER_CONFIG.devnet.fireblocks.nativeAsset,
};
const recoveryAccess: ProposalAccess = { ...access, apiKey: "recovery_key" };
const binding: OperationProposalBinding = {
  provider: "fireblocks",
  externalId: "attempt_1",
  connectionId: access.connectionId,
  accountFingerprint: access.accountFingerprint,
  vaultAccountId: access.vaultAccountId,
  assetId: access.assetId,
  sourceAddress: owner,
};
const context = {
  organizationId: "org_1",
  projectId: "project_1",
  custodyWalletId: "wallet_1",
  movement: "earn.deposit" as const,
  address: owner,
};
const admitted: MoneyAdmissionDecision = { admitted: true };
const refused: MoneyAdmissionDecision = { admitted: false, reason: "movement_disabled" };
const inScope = <T>(work: () => Promise<T>) =>
  runInClusterScope({ projectId: "project_1", environment: "sandbox" }, work);

function wire(ownerSigns: boolean) {
  const transaction = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayer(feePayer, message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 100n },
          message
        ),
      (message) =>
        appendTransactionMessageInstruction(
          {
            programAddress: syntheticAddress(3),
            accounts: ownerSigns ? [{ address: owner, role: AccountRole.READONLY_SIGNER }] : [],
          },
          message
        )
    )
  );
  return getBase64EncodedWireTransaction(transaction);
}
const decode = (text: string) => getTransactionDecoder().decode(getBase64Encoder().encode(text));
const unsigned = wire(true);
const request = { binding, unsignedTransaction: unsigned };
const signRequest = {
  wallet: { walletId: "fb_42", address: owner },
  transaction: decode(unsigned),
};
const pending = {
  phase: "pending",
  providerId: "proposal_1",
  providerStatus: "PENDING_AUTHORIZATION",
} satisfies Proposal;
const signature = signatureBytes(new Uint8Array(64).fill(7));
const cancellable = FIREBLOCKS_CANCELLABLE_TRANSACTION_STATUSES[0];

function fakePort(answer: Proposal | null) {
  return {
    create: vi.fn<TransactionProposalPort["create"]>(async () => pending),
    read: vi.fn<TransactionProposalPort["read"]>(async () => answer),
    cancel: vi.fn<TransactionProposalPort["cancel"]>(async () => true),
  } satisfies TransactionProposalPort;
}
/** Recovery access carries its own credential, so a test sees which access a call used. */
function create(
  port: TransactionProposalPort,
  decision: MoneyAdmissionDecision,
  current: ProposalAccess
) {
  return admittedTransactionProposer(
    {
      prepare: async () => current,
      live: async () => current,
      recovery: async () => ({ ...current, apiKey: recoveryAccess.apiKey }),
    },
    async () => decision,
    context,
    port
  );
}

describe("Earn sign-only transaction proposer", () => {
  it("prepare binds the live account and sends nothing", async () => {
    const port = fakePort(pending);
    expect(await inScope(() => create(port, admitted, access).prepare("attempt_1"))).toEqual(
      binding
    );
    expect(port.create).not.toHaveBeenCalled();
  });

  it("prepare refuses a changed source wallet", async () => {
    const moved = { ...access, publicKey: syntheticAddress(4) };
    await expect(
      inScope(() => create(fakePort(pending), admitted, moved).prepare("attempt_1"))
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each([
    ["admission refused", refused, access, unsigned],
    ["a changed account", admitted, { ...access, accountFingerprint: "rotated" }, unsigned],
    ["a changed Connection", admitted, { ...access, connectionId: "connection_2" }, unsigned],
    ["an owner who does not sign", admitted, access, wire(false)],
  ] as const)("propose sends nothing on %s", async (_refusal, decision, current, tx) => {
    const port = fakePort(pending);
    await expect(
      inScope(() => create(port, decision, current).propose({ binding, unsignedTransaction: tx }))
    ).rejects.toBeInstanceOf(ProposalNotSentError);
    expect(port.create).not.toHaveBeenCalled();
  });

  it("propose creates the proposal for the bound wallet and returns its pending observation", async () => {
    const port = fakePort(pending);
    expect(await inScope(() => create(port, admitted, access).propose(request))).toEqual({
      providerTransactionId: "proposal_1",
      status: "PENDING_AUTHORIZATION",
      phase: "pending",
      signedTransaction: null,
    });
    expect(port.create).toHaveBeenCalledExactlyOnceWith(access, signRequest, "attempt_1");
    expect(port.read).not.toHaveBeenCalled();
  });

  it("read returns a signed proposal as the prepared transaction with only the owner's signature added", async () => {
    const port = fakePort({ ...pending, phase: "signed", providerStatus: "SIGNED", signature });
    const observed = required(await inScope(() => create(port, refused, access).read(request)));
    expect(observed).toMatchObject({
      providerTransactionId: "proposal_1",
      status: "SIGNED",
      phase: "signed",
    });
    const signed = decode(required(observed.signedTransaction));
    expect(signed.messageBytes).toEqual(decode(unsigned).messageBytes);
    expect(signed.signatures).toEqual({ [feePayer]: null, [owner]: signature });
    expect(port.read).toHaveBeenCalledExactlyOnceWith(recoveryAccess, signRequest, "attempt_1");
  });

  it.each(["read", "cancel"] as const)(
    "%s refuses a recovery account that no longer matches the binding",
    async (method) => {
      const port = fakePort(pending);
      const proposer = create(port, refused, { ...access, vaultAccountId: "43" });
      await expect(inScope(async () => proposer[method](request))).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(port.read).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["no proposal", null, false],
    ["a non-cancellable status", { ...pending, providerStatus: "CANCELLING" }, false],
    ["a cancellable status", { ...pending, providerStatus: cancellable }, true],
  ] as const)("cancel with %s at the provider returns %s", async (_held, answer, cancelled) => {
    const port = fakePort(answer);
    expect(await inScope(() => create(port, refused, access).cancel(request))).toBe(cancelled);
    expect(port.cancel.mock.calls).toEqual(cancelled ? [[recoveryAccess, "proposal_1"]] : []);
  });

  it.each(["conflict", "invalid_signature"] as const)(
    "a provider %s answer surfaces as a 409 conflict",
    async (kind) => {
      const port = fakePort(pending);
      port.read.mockRejectedValue(new ProviderCallError(kind, null));
      await expect(
        inScope(() => create(port, admitted, access).read(request))
      ).rejects.toMatchObject({
        statusCode: 409,
        message: "Provider proposal does not match its recorded transaction",
      });
    }
  );

  it("another provider call failure passes through unchanged", async () => {
    const port = fakePort(pending);
    const failure = new ProviderCallError("provider_fault", 503);
    port.create.mockRejectedValue(failure);
    await expect(inScope(() => create(port, admitted, access).propose(request))).rejects.toBe(
      failure
    );
  });
});
