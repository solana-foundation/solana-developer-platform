import {
  type CustodyProposalState,
  createCustodyProposalState,
} from "@sdp/types/custody-proposals";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as dbClient from "@/db/client";
import { FireblocksProposalsRepository } from "@/db/repositories/fireblocks-proposals.repository";
import type { FireblocksSigningProposalRow } from "@/db/repositories/fireblocks-signing-proposal";
import type { SigningProposalObserver } from "@/services/custody/signing/signing-proposal-observer";
import { spyOnCustodyProposalObserver } from "@/test/helpers/custody-runtime-targets";
import { fireblocksProposalAccess } from "@/test/helpers/fireblocks-transfers";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import type { Env } from "@/types/env";
import {
  cancelFireblocksSigningProposal,
  readFireblocksSigningProposal,
} from "./fireblocks-proposal-reconciliation";

const env: Env = { ENVIRONMENT: "development", API_VERSION: "v1" };
const NOW = "2026-11-12T00:00:00.000Z";
const access = fireblocksProposalAccess({
  publicKey: syntheticAddress(9),
  connectionId: "cconn_original",
  accountFingerprint: "account_original",
});
const scope = { organizationId: "org_recovery", projectId: "prj_recovery" };

/** The spied repository methods replace every read and write; the client itself is never used. */
const unusedDb: dbClient.DatabaseClient = {
  prepare: () => {
    throw new Error("unexpected database use");
  },
  queryOne: () => {
    throw new Error("unexpected database use");
  },
  queryMany: () => {
    throw new Error("unexpected database use");
  },
  execute: () => {
    throw new Error("unexpected database use");
  },
  batch: () => {
    throw new Error("unexpected database use");
  },
  transaction: () => {
    throw new Error("unexpected database use");
  },
};

/** A sign-only proposal row, fully typed so a missing field fails typecheck. */
function signingRow(
  stateOverrides: Partial<CustodyProposalState> = {}
): FireblocksSigningProposalRow {
  return {
    id: "sgn_recovery",
    organization_id: scope.organizationId,
    project_id: scope.projectId,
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
  };
}

/** A stopped request with no recorded cancellation attempt: a claim may proceed immediately. */
function cancellableRow() {
  return signingRow({
    authorizationState: "refused",
    refusal: { at: NOW, reason: "operator_cancelled", message: "The request was stopped" },
  });
}

/** The real repository, with the methods `cancelFireblocksSigningProposal` calls spied. */
function cancelRepo(methods: {
  require: FireblocksProposalsRepository["require"];
  claimCancellation: FireblocksProposalsRepository["claimCancellation"];
  recordCancellation?: FireblocksProposalsRepository["recordCancellation"];
}): FireblocksProposalsRepository {
  const repo = new FireblocksProposalsRepository(unusedDb, scope);
  vi.spyOn(repo, "require").mockImplementation(methods.require);
  vi.spyOn(repo, "claimCancellation").mockImplementation(methods.claimCancellation);
  vi.spyOn(repo, "recordCancellation").mockImplementation(
    methods.recordCancellation ?? (async () => undefined)
  );
  return repo;
}

describe("cancelFireblocksSigningProposal", () => {
  vi.spyOn(dbClient, "getDb").mockReturnValue(unusedDb);
  const prepare = vi.fn<SigningProposalObserver["prepare"]>().mockResolvedValue(access);
  const cancel = vi.fn<SigningProposalObserver["cancel"]>().mockResolvedValue(true);
  const factory = spyOnCustodyProposalObserver().mockResolvedValue({
    status: vi.fn(async () => null),
    prepare,
    cancel,
  });

  afterEach(() => {
    prepare.mockClear();
    cancel.mockClear();
    factory.mockClear();
  });

  it("re-checks the cancellation guard on a fresh row before resolving access", async () => {
    // The tick's row still looks cancellable, but a concurrent viewer's observation moved it.
    const repo = cancelRepo({
      require: async () => signingRow(),
      claimCancellation: async () => null,
    });
    expect(await cancelFireblocksSigningProposal(env, repo, cancellableRow())).toEqual({
      attempted: false,
      acknowledged: false,
    });
    expect(factory).not.toHaveBeenCalled();
    expect(repo.claimCancellation).not.toHaveBeenCalled();
  });

  it("builds access from the fresh row once the guard passes, then claims and cancels", async () => {
    const fresh = cancellableRow();
    const repo = cancelRepo({
      require: async () => fresh,
      claimCancellation: async () => fresh,
    });
    expect(await cancelFireblocksSigningProposal(env, repo, signingRow())).toEqual({
      attempted: true,
      acknowledged: true,
    });
    expect(factory).toHaveBeenCalledWith(
      {
        organizationId: fresh.organization_id,
        projectId: fresh.project_id,
        custodyWalletId: fresh.custody_wallet_id,
      },
      fresh.binding
    );
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(repo.claimCancellation).toHaveBeenCalledWith("sgn_recovery");
    expect(cancel).toHaveBeenCalledWith("proposal-1", access);
    expect(repo.recordCancellation).toHaveBeenCalledWith("sgn_recovery", 0, "cancel_accepted");
  });

  it("never claims the attempt when access setup fails", async () => {
    prepare.mockRejectedValueOnce(new Error("KMS unavailable"));
    const repo = cancelRepo({
      require: async () => cancellableRow(),
      claimCancellation: async () => null,
    });
    await expect(cancelFireblocksSigningProposal(env, repo, cancellableRow())).rejects.toThrow(
      "KMS unavailable"
    );
    expect(repo.claimCancellation).not.toHaveBeenCalled();
    expect(repo.recordCancellation).not.toHaveBeenCalled();
  });
});

describe("readFireblocksSigningProposal", () => {
  it.each([
    ["2026-11-11 00:00:00", true],
    ["2026-11-11 00:00:00.001", false],
    ["0000-02-31 00:00:00", false],
  ])(
    "closes authenticated absence only after a readable day-old instant (%s)",
    async (clock, due) => {
      vi.spyOn(dbClient, "getDb").mockReturnValue(unusedDb);
      spyOnCustodyProposalObserver().mockResolvedValue({
        status: vi.fn(async () => null),
        prepare: vi.fn().mockResolvedValue(access),
        cancel: vi.fn().mockResolvedValue(true),
      });
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(NOW));
      try {
        const repo = new FireblocksProposalsRepository(unusedDb, scope);
        const failUnaccepted = vi.spyOn(repo, "failUnaccepted").mockResolvedValue(true);
        const row = {
          ...signingRow({ providerPhase: "submitting", providerTransactionId: null }),
          created_at: clock,
        };
        expect(await readFireblocksSigningProposal(env, repo, row)).toBeNull();
        expect(failUnaccepted).toHaveBeenCalledTimes(due ? 1 : 0);
      } finally {
        now.mockRestore();
      }
    }
  );
});
