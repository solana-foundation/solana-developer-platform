import { createCustodyProposalState } from "@sdp/types/custody-proposals";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import type { FireblocksSigningProposalRow } from "@/db/repositories/fireblocks-signing-proposal";
import type {
  CustodyProposalCanceller,
  ProposalAccess,
} from "@/services/custody/signing/admitted-proposer";
import * as signer from "@/services/solana/signer";
import type { Env } from "@/types/env";
import { cancelFireblocksSigningProposal } from "./fireblocks-proposal-reconciliation";

const env: Env = { ENVIRONMENT: "development", API_VERSION: "v1" };
const NOW = "2026-11-12T00:00:00.000Z";
const access: ProposalAccess = {
  apiKey: "key_access",
  apiSecretPem: "secret",
  vaultAccountId: "0",
  publicKey: "access-public-key",
  connectionId: "cconn_original",
  accountFingerprint: "account_original",
  assetId: "SOL_TEST",
};

function signingRow(stateOverrides: Partial<ReturnType<typeof createCustodyProposalState>>) {
  return {
    id: "sgn_recovery",
    organization_id: "org_recovery",
    project_id: "prj_recovery",
    custody_wallet_id: "cw_recovery",
    kind: "sign_only",
    payment_transfer_id: null,
    signing_origin: "request",
    movement: "custody.signer_check",
    binding: {
      connectionId: "cconn_original",
      accountFingerprint: "account_original",
      vaultAccountId: "0",
      sourceAddress: "source-address",
      assetId: "SOL_TEST",
      operation: "PROGRAM_CALL",
    },
    signing_deadline: "2026-11-12T01:00:00.000Z",
    request_id: null,
    version: 1,
    created_at: NOW,
    updated_at: NOW,
    state: {
      ...createCustodyProposalState(),
      providerPhase: "pending",
      providerTransactionId: "proposal-1",
      providerStatus: "PENDING_AUTHORIZATION",
      ...stateOverrides,
    },
  } as unknown as FireblocksSigningProposalRow;
}

/** A stopped request with no recorded cancellation attempt: a claim may proceed immediately. */
function cancellableRow() {
  return signingRow({
    authorizationState: "refused",
    refusal: { at: NOW, reason: "operator_cancelled", message: "The request was stopped" },
  });
}

describe("cancelFireblocksSigningProposal", () => {
  const prepare = vi.fn<() => Promise<ProposalAccess>>().mockResolvedValue(access);
  const cancel = vi.fn<CustodyProposalCanceller["cancel"]>().mockResolvedValue(true);
  const factory = vi
    .spyOn(signer, "createOrgTransferProposalCanceller")
    .mockResolvedValue({ read: vi.fn(async () => null), prepare, cancel });

  afterEach(() => {
    prepare.mockClear();
    cancel.mockClear();
    factory.mockClear();
  });

  it("re-checks the cancellation guard on a fresh row before resolving access", async () => {
    // The tick's row still looks cancellable, but a concurrent viewer's observation moved it.
    const repo = {
      require: vi.fn(async () => signingRow({})),
      claimCancellation: vi.fn(async () => null),
    } as unknown as FireblocksProposalsRepository;
    expect(await cancelFireblocksSigningProposal(env, repo, cancellableRow())).toEqual({
      attempted: false,
      acknowledged: false,
    });
    expect(factory).not.toHaveBeenCalled();
    expect(repo.claimCancellation).not.toHaveBeenCalled();
  });

  it("builds access from the fresh row once the guard passes, then claims and cancels", async () => {
    const fresh = cancellableRow();
    const repo = {
      require: vi.fn(async () => fresh),
      claimCancellation: vi.fn(async () => fresh),
      recordCancellation: vi.fn(async () => undefined),
    } as unknown as FireblocksProposalsRepository;
    expect(await cancelFireblocksSigningProposal(env, repo, signingRow({}))).toEqual({
      attempted: true,
      acknowledged: true,
    });
    expect(factory).toHaveBeenCalledWith(
      env,
      fresh.organization_id,
      fresh.project_id,
      fresh.custody_wallet_id,
      fresh.binding
    );
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(repo.claimCancellation).toHaveBeenCalledWith("sgn_recovery");
    expect(cancel).toHaveBeenCalledWith("proposal-1", access);
    expect(repo.recordCancellation).toHaveBeenCalledWith("sgn_recovery", 0, "cancel_accepted");
  });

  it("never claims the attempt when access setup fails", async () => {
    prepare.mockRejectedValueOnce(new Error("KMS unavailable"));
    const repo = {
      require: vi.fn(async () => cancellableRow()),
      claimCancellation: vi.fn(async () => null),
      recordCancellation: vi.fn(async () => undefined),
    } as unknown as FireblocksProposalsRepository;
    await expect(cancelFireblocksSigningProposal(env, repo, cancellableRow())).rejects.toThrow(
      "KMS unavailable"
    );
    expect(repo.claimCancellation).not.toHaveBeenCalled();
    expect(repo.recordCancellation).not.toHaveBeenCalled();
  });
});
