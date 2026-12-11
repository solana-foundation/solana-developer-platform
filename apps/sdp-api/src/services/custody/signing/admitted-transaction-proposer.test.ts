import { type Proposal, ProviderCallError } from "@sdp/custody/outcome";
import { runInClusterScope } from "@sdp/rpc/scope";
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
import {
  fireblocksProposalAccess,
  TEST_FIREBLOCKS_INTENT,
} from "@/test/helpers/fireblocks-transfers";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { required } from "@/test/helpers/required";
import type { CustodyProposals } from "./admitted-signer";
import {
  admittedTransactionProposer,
  type ProposalsForAccess,
} from "./admitted-transaction-proposer";
import { type ProposalAccess, ProposalNotSentError } from "./admitted-transfer-proposer";

const owner = syntheticAddress(1);
const feePayer = syntheticAddress(2);
const access = fireblocksProposalAccess({
  publicKey: owner,
  vaultAccountId: "42",
  credentialRef: "live_key",
});
const recoveryAccess = fireblocksProposalAccess({
  publicKey: owner,
  vaultAccountId: "42",
  credentialRef: "recovery_key",
});
const binding: OperationProposalBinding = {
  provider: "fireblocks",
  externalId: "attempt_1",
  connectionId: access.connectionId,
  accountFingerprint: access.accountFingerprint,
  vaultAccountId: "42",
  assetId: TEST_FIREBLOCKS_INTENT.assetId,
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

function fakeClient(answer: Proposal | null) {
  const proposals = {
    create: vi.fn<CustodyProposals["create"]>(async () => pending),
    read: vi.fn<CustodyProposals["read"]>(async () => answer),
    status: vi.fn<CustodyProposals["status"]>(async () => null),
    cancel: vi.fn<CustodyProposals["cancel"]>(async () => true),
  } satisfies CustodyProposals;
  return { ...proposals, proposalsFor: vi.fn<ProposalsForAccess>(async () => proposals) };
}
/** Recovery access carries its own credential, so a test sees which access a call used. */
function create(
  fake: { proposalsFor: ProposalsForAccess },
  decision: MoneyAdmissionDecision,
  current: ProposalAccess
) {
  return admittedTransactionProposer(
    {
      prepare: async () => current,
      live: async () => current,
      recovery: async () => ({ ...current, route: recoveryAccess.route }),
    },
    async () => decision,
    context,
    fake.proposalsFor
  );
}

describe("Earn sign-only transaction proposer", () => {
  it("prepare binds the live account and sends nothing", async () => {
    const fake = fakeClient(pending);
    expect(await inScope(() => create(fake, admitted, access).prepare("attempt_1"))).toEqual(
      binding
    );
    expect(fake.create).not.toHaveBeenCalled();
  });

  it("prepare refuses a changed source wallet", async () => {
    const moved = { ...access, publicKey: syntheticAddress(4) };
    await expect(
      inScope(() => create(fakeClient(pending), admitted, moved).prepare("attempt_1"))
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each([
    ["admission refused", refused, access, unsigned],
    ["a changed account", admitted, { ...access, accountFingerprint: "rotated" }, unsigned],
    ["a changed Connection", admitted, { ...access, connectionId: "connection_2" }, unsigned],
    ["an owner who does not sign", admitted, access, wire(false)],
  ] as const)("propose sends nothing on %s", async (_refusal, decision, current, tx) => {
    const fake = fakeClient(pending);
    await expect(
      inScope(() => create(fake, decision, current).propose({ binding, unsignedTransaction: tx }))
    ).rejects.toBeInstanceOf(ProposalNotSentError);
    expect(fake.create).not.toHaveBeenCalled();
  });

  it("propose creates the proposal for the bound wallet and returns its pending observation", async () => {
    const fake = fakeClient(pending);
    expect(await inScope(() => create(fake, admitted, access).propose(request))).toEqual({
      providerTransactionId: "proposal_1",
      status: "PENDING_AUTHORIZATION",
      phase: "pending",
      signedTransaction: null,
    });
    expect(fake.proposalsFor).toHaveBeenCalledExactlyOnceWith(access);
    expect(fake.create.mock.calls).toEqual([[{ ...signRequest, externalId: "attempt_1" }]]);
    expect(fake.read).not.toHaveBeenCalled();
  });

  it("read returns a signed proposal as the prepared transaction with only the owner's signature added", async () => {
    const fake = fakeClient({ ...pending, phase: "signed", providerStatus: "SIGNED", signature });
    const observed = required(await inScope(() => create(fake, refused, access).read(request)));
    expect(observed).toMatchObject({
      providerTransactionId: "proposal_1",
      status: "SIGNED",
      phase: "signed",
    });
    const signed = decode(required(observed.signedTransaction));
    expect(signed.messageBytes).toEqual(decode(unsigned).messageBytes);
    expect(signed.signatures).toEqual({ [feePayer]: null, [owner]: signature });
    expect(fake.proposalsFor).toHaveBeenCalledExactlyOnceWith(recoveryAccess);
    expect(fake.read.mock.calls).toEqual([[{ by: "external_id", id: "attempt_1" }, signRequest]]);
  });

  it.each(["read", "cancel"] as const)(
    "%s refuses a recovery account that no longer matches the binding",
    async (method) => {
      const fake = fakeClient(pending);
      const moved = fireblocksProposalAccess({ publicKey: owner, vaultAccountId: "43" });
      const proposer = create(fake, refused, moved);
      await expect(inScope(async () => proposer[method](request))).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(fake.read).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["no proposal", null, false],
    [
      "an executing proposal",
      { ...pending, phase: "executing", providerStatus: "CANCELLING" },
      false,
    ],
    ["a pending proposal", pending, true],
  ] as const)("cancel with %s at the provider returns %s", async (_held, answer, cancelled) => {
    const fake = fakeClient(answer);
    expect(await inScope(() => create(fake, refused, access).cancel(request))).toBe(cancelled);
    expect(fake.cancel.mock.calls).toEqual(cancelled ? [["proposal_1"]] : []);
    expect(fake.proposalsFor).toHaveBeenCalledWith(recoveryAccess);
    expect(fake.proposalsFor).not.toHaveBeenCalledWith(access);
  });

  it.each([
    [
      "conflict",
      { kind: "conflict", reason: "other_request" },
      "CONFLICT",
      { provider: "fireblocks", operation: "proposal.read", reason: "other_request" },
    ],
    [
      "invalid_signature",
      { kind: "invalid_signature" },
      "CUSTODY_ERROR",
      { provider: "fireblocks", operation: "proposal.read" },
    ],
  ] as const)(
    "a provider %s answer becomes %s naming the provider and operation",
    async (_kind, fault, code, details) => {
      const fake = fakeClient(pending);
      fake.read.mockRejectedValue(
        new ProviderCallError("fireblocks", "proposal.read", fault, null)
      );
      await expect(inScope(() => create(fake, admitted, access).read(request))).rejects.toEqual(
        expect.objectContaining({ code, details })
      );
    }
  );

  it("another provider call failure passes through unchanged", async () => {
    const fake = fakeClient(pending);
    const failure = new ProviderCallError(
      "fireblocks",
      "proposal.create",
      { kind: "provider_fault" },
      503
    );
    fake.create.mockRejectedValue(failure);
    await expect(inScope(() => create(fake, admitted, access).propose(request))).rejects.toBe(
      failure
    );
  });
});
