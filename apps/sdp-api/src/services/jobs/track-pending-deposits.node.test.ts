import { runInClusterScope } from "@sdp/rpc/scope";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/types/env";

// --- Mocks (hoisted so the vi.mock factories can reference them) --------------

const { depositRepo, instanceRepo, createDepositRepo, createInstanceRepo } = vi.hoisted(() => {
  const depositRepo = {
    listNonTerminal: vi.fn(),
    updateDeposit: vi.fn(async (input: Record<string, unknown>) => ({ ...input })),
  };
  const instanceRepo = {
    getById: vi.fn(),
  };
  return {
    depositRepo,
    instanceRepo,
    createDepositRepo: vi.fn(() => depositRepo),
    createInstanceRepo: vi.fn(() => instanceRepo),
  };
});
vi.mock("@/db/repositories/repository-factory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/repositories/repository-factory")>()),
  createPrivateChannelDepositRepository: createDepositRepo,
  createPrivateChannelInstanceRepository: createInstanceRepo,
}));

// Runtime event service; we assert emitDepositEvent is called with the right type.
const { emitDepositEvent } = vi.hoisted(() => ({ emitDepositEvent: vi.fn() }));
vi.mock("@/services/private-channels/deposit-events", () => ({ emitDepositEvent }));

const { getSignatureStatuses } = vi.hoisted(() => ({ getSignatureStatuses: vi.fn() }));
vi.mock("@sdp/rpc/solana", () => ({ getSignatureStatuses }));

const { loadProjectRpcClient, PROJECT_RPC } = vi.hoisted(() => {
  const PROJECT_RPC = { __projectRpc: true };
  return {
    PROJECT_RPC,
    loadProjectRpcClient: vi.fn(async () => ({
      cluster: "devnet",
      rpc: PROJECT_RPC,
    })),
  };
});
vi.mock("@/services/private-channels/project-rpc", () => ({ loadProjectRpcClient }));

import { trackPendingDeposits } from "./track-pending-deposits";

function trackInSandbox() {
  return runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
    trackPendingDeposits({} as Env)
  );
}

const NOW_ISO = "2026-07-17T00:00:00.000Z";
const STALE_ISO = "2026-07-16T23:00:00.000Z"; // > 5 min in the past

function depositRow(overrides: Record<string, unknown>) {
  return {
    id: "dep",
    organization_id: "org",
    project_id: "proj",
    instance_id: "inst-X",
    wallet_id: "w-1",
    depositor: "depositor-1",
    recipient: "recipient-1",
    mint: "mint-1",
    amount: "10",
    status: "submitted",
    signature: "sig",
    settlement_ref: null,
    failure_reason: null,
    context: {},
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    ...overrides,
  };
}

function instanceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "inst-X",
    organization_id: "org",
    project_id: "proj",
    gateway_url: "http://gw",
    escrow_program_id: "esc",
    withdraw_program_id: "wdp",
    escrow_instance_addr: "instAddr",
    auth_url: "http://auth",
    is_active: true,
    created_by: null,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW_ISO));
  depositRepo.updateDeposit.mockImplementation(async (input: Record<string, unknown>) => ({
    ...depositRow({}),
    ...input,
  }));
  instanceRepo.getById.mockResolvedValue(instanceRow());
});

describe("trackPendingDeposits", () => {
  it("sweeps the open scope's environment and does nothing when it has no non-terminal deposits", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([]);
    await runInClusterScope({ projectId: null, environment: "production" }, () =>
      trackPendingDeposits({} as Env)
    );
    expect(depositRepo.listNonTerminal).toHaveBeenCalledExactlyOnceWith({
      environment: "production",
      limit: 100,
    });
    expect(depositRepo.updateDeposit).not.toHaveBeenCalled();
    expect(loadProjectRpcClient).not.toHaveBeenCalled();
  });

  it("advances submitted → confirmed via the project's configured RPC", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d1", status: "submitted", signature: "sig1" }),
    ]);
    getSignatureStatuses.mockResolvedValueOnce([{ confirmationStatus: "confirmed" }]);

    await trackInSandbox();

    expect(loadProjectRpcClient).toHaveBeenCalledWith({
      env: expect.anything(),
      organizationId: "org",
      projectId: "proj",
    });
    expect(getSignatureStatuses).toHaveBeenCalledWith(PROJECT_RPC, ["sig1"], {
      searchTransactionHistory: true,
    });
    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d1", status: "confirmed", expectedStatus: "submitted" })
    );
    expect(emitDepositEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "d1" }),
      "transfer.deposit.confirmed",
      "confirmed",
      expect.any(Object)
    );
  });

  it("fails a submitted deposit whose signature returns an on-chain error", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d2", status: "submitted", signature: "sig2" }),
    ]);
    getSignatureStatuses.mockResolvedValueOnce([{ err: { InstructionError: [0, "Custom"] } }]);

    await trackInSandbox();

    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d2", status: "failed", expectedStatus: "submitted" })
    );
    expect(emitDepositEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Object),
      "transfer.deposit.failed",
      "failed",
      expect.any(Object)
    );
  });

  it("does not fail a submitted deposit whose signature is briefly missing on-chain", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d3", status: "submitted", signature: "sig3", updated_at: NOW_ISO }),
    ]);
    getSignatureStatuses.mockResolvedValueOnce([undefined]);

    await trackInSandbox();

    expect(depositRepo.updateDeposit).not.toHaveBeenCalled();
  });

  it("fails a submitted deposit whose signature has stayed missing past the stale window", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d4", status: "submitted", signature: "sig4", updated_at: STALE_ISO }),
    ]);
    getSignatureStatuses.mockResolvedValueOnce([undefined]);

    await trackInSandbox();

    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d4", status: "failed", expectedStatus: "submitted" })
    );
  });

  it("fails a pending deposit that never got broadcast past the stale window", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({
        id: "d5",
        status: "pending",
        signature: null,
        updated_at: "2026-07-16 23:54:59.999",
      }),
    ]);

    await trackInSandbox();

    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d5", status: "failed", expectedStatus: "pending" })
    );
  });

  it("keeps pending deposits with unreadable ages or an age at the cutoff", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({
        id: "at_cutoff",
        status: "pending",
        signature: null,
        updated_at: "2026-07-16 23:55:00",
      }),
      depositRow({ id: "unknown", status: "pending", signature: null, updated_at: "unreadable" }),
      depositRow({ id: "signed", status: "pending", signature: "sig", updated_at: "unreadable" }),
    ]);

    await trackInSandbox();

    expect(depositRepo.updateDeposit).not.toHaveBeenCalled();
  });

  it("promotes a stale pending deposit that carries a signature and asks the chain", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d7", status: "pending", signature: "sig7", updated_at: STALE_ISO }),
    ]);
    getSignatureStatuses.mockResolvedValueOnce([{ confirmationStatus: "finalized", err: null }]);

    await trackInSandbox();

    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d7", status: "submitted", expectedStatus: "pending" })
    );
    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d7", status: "confirmed", expectedStatus: "submitted" })
    );
  });

  /**
   * The promotion only fires once the row is already older than the stale
   * window, which is well past the node's short recent-status cache. Polling
   * without searchTransactionHistory would read null for a deposit that DID
   * execute, fail it, and let the dashboard hand out a fresh idempotency key —
   * a second deposit of the same funds.
   */
  it("asks the chain's history when promoting, so an executed deposit is not failed", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d7b", status: "pending", signature: "sig7b", updated_at: STALE_ISO }),
    ]);
    getSignatureStatuses.mockResolvedValueOnce([{ confirmationStatus: "finalized", err: null }]);

    await trackInSandbox();

    expect(getSignatureStatuses).toHaveBeenCalledWith(PROJECT_RPC, expect.any(Array), {
      searchTransactionHistory: true,
    });
    expect(depositRepo.updateDeposit).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: "d7b", status: "failed" })
    );
  });

  it("keeps a fresh pending deposit with a signature untouched for its live request", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d8", status: "pending", signature: "sig8", updated_at: NOW_ISO }),
    ]);

    await trackInSandbox();

    expect(depositRepo.updateDeposit).not.toHaveBeenCalled();
  });

  it("leaves confirmed deposits alone — settled is unreachable under the chain oracle", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d6", status: "confirmed", signature: "sig6" }),
    ]);

    await trackInSandbox();

    expect(depositRepo.updateDeposit).not.toHaveBeenCalled();
    expect(getSignatureStatuses).not.toHaveBeenCalled();
  });

  it("stalls a submitted deposit whose instance was deleted, then fails it past the stale window", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d7", status: "submitted", signature: "sig7", updated_at: STALE_ISO }),
    ]);
    instanceRepo.getById.mockResolvedValueOnce(null);

    await trackInSandbox();

    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d7", status: "failed", expectedStatus: "submitted" })
    );
  });

  it("batches every submitted deposit sharing a project RPC into one getSignatureStatuses call", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d1", status: "submitted", signature: "sig1" }),
      depositRow({ id: "d2", status: "submitted", signature: "sig2" }),
      depositRow({ id: "d3", status: "submitted", signature: "sig3" }),
    ]);
    getSignatureStatuses.mockResolvedValueOnce([
      { confirmationStatus: "confirmed" },
      { err: { InstructionError: [0, "Custom"] } },
      undefined,
    ]);

    await trackInSandbox();

    // One batched read for the whole tick, not one RPC per row.
    expect(getSignatureStatuses).toHaveBeenCalledTimes(1);
    expect(getSignatureStatuses).toHaveBeenCalledWith(PROJECT_RPC, ["sig1", "sig2", "sig3"], {
      searchTransactionHistory: true,
    });
    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d1", status: "confirmed", expectedStatus: "submitted" })
    );
    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d2", status: "failed", expectedStatus: "submitted" })
    );
    expect(depositRepo.updateDeposit).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: "d3", status: "failed" })
    );
  });

  it("batches the promoted signed-pending deposit alongside already-submitted rows", async () => {
    const rows = [
      depositRow({ id: "d1", status: "submitted", signature: "sig1" }),
      depositRow({ id: "d2", status: "pending", signature: "sig2", updated_at: STALE_ISO }),
    ];
    depositRepo.listNonTerminal.mockResolvedValueOnce(rows);
    // A real CAS update returns the full row, signature included.
    depositRepo.updateDeposit.mockImplementation(async (input: Record<string, unknown>) => {
      const original = rows.find((row) => row.id === input.id);
      return { ...(original ?? depositRow({})), ...input };
    });
    getSignatureStatuses.mockResolvedValueOnce([
      { confirmationStatus: "finalized" },
      { confirmationStatus: "confirmed" },
    ]);

    await trackInSandbox();

    expect(getSignatureStatuses).toHaveBeenCalledTimes(1);
    expect(getSignatureStatuses).toHaveBeenCalledWith(PROJECT_RPC, ["sig1", "sig2"], {
      searchTransactionHistory: true,
    });
    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d2", status: "submitted", expectedStatus: "pending" })
    );
    expect(depositRepo.updateDeposit).toHaveBeenCalledWith(
      expect.objectContaining({ id: "d2", status: "confirmed", expectedStatus: "submitted" })
    );
  });

  it("skips no rows when the batched status read fails — the next tick rescans", async () => {
    depositRepo.listNonTerminal.mockResolvedValueOnce([
      depositRow({ id: "d1", status: "submitted", signature: "sig1" }),
    ]);
    getSignatureStatuses.mockRejectedValueOnce(new Error("rpc unavailable"));

    await trackInSandbox();

    expect(depositRepo.updateDeposit).not.toHaveBeenCalled();
    expect(emitDepositEvent).not.toHaveBeenCalled();
  });
});
