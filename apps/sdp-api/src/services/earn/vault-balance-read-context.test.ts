import { RpcTimeoutError } from "@sdp/rpc/errors";
import { createClusterRpc } from "@sdp/rpc/factory";
import { runInClusterScope } from "@sdp/rpc/scope";
import * as solanaRpc from "@sdp/rpc/solana";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import * as movementsRepository from "@/db/repositories/earn-movements.repository";
import { installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { fetchFailedError } from "@/test/helpers/rpc-errors";
import {
  FINALIZED_SIGNATURE_STATUS_TTL_MS,
  resetFinalizedSignatureStatuses,
  resolveVaultBalanceReadContext,
} from "./vault-balance-read-context";

const mocks = { movements: vi.fn(), statuses: vi.fn() };
const input = {
  movementIds: ["one", "two", "three"],
  organizationId: "org",
  projectId: "project",
  custodyWalletIds: ["wallet"],
};
const movement = {
  execution_model: "vault_direct",
  environment: "sandbox",
  project_id: "project",
  custody_wallet_id: "wallet",
  position_id: "position",
  signature: "signature",
};
const status = (slot: bigint) => ({ slot, confirmationStatus: "confirmed", err: null });

/** One read, in the cluster scope the project middleware opens for the project it names. */
function resolveInScope(
  readInput: Parameters<typeof resolveVaultBalanceReadContext>[1],
  environment: SdpEnvironment
) {
  return runInClusterScope({ projectId: readInput.projectId, environment }, () =>
    resolveVaultBalanceReadContext(env, readInput)
  );
}

// The status read gets a real pool client; each cluster's pool is the stub's test endpoint.
installClusterRpcStub();

beforeEach(() => {
  vi.clearAllMocks();
  resetFinalizedSignatureStatuses();
  const repository = movementsRepository.createPostgresEarnMovementsRepository(getDb(env));
  vi.spyOn(repository, "getMovementsByIds").mockImplementation(mocks.movements);
  vi.spyOn(movementsRepository, "createPostgresEarnMovementsRepository").mockReturnValue(
    repository
  );
  vi.spyOn(solanaRpc, "getSignatureStatuses").mockImplementation(mocks.statuses);
  mocks.movements.mockImplementation(async ({ movementIds }: { movementIds: readonly string[] }) =>
    movementIds.map((id) => ({ ...movement, id }))
  );
  mocks.statuses.mockResolvedValue([status(100n), status(103n), status(102n)]);
});
afterEach(() => vi.restoreAllMocks());

describe("vault balance confirmation context", () => {
  it("uses the highest confirmed slot across repeated or offsetting movements", async () => {
    await expect(resolveInScope(input, "sandbox")).resolves.toEqual({
      afterMovementIds: input.movementIds,
      minimumSlot: 103,
      minimumSlotMovementId: "two",
      minimumSlotByPositionId: new Map([["position", 103]]),
    });
    expect(mocks.movements).toHaveBeenCalledExactlyOnceWith({
      movementIds: input.movementIds,
      organizationId: "org",
      projectId: "project",
      environment: "sandbox",
    });
    // The bounded devnet client: the pool memoizes one per cluster and timeout.
    expect(mocks.statuses.mock.calls[0]?.[0]).toBe(
      runInClusterScope({ projectId: "project", environment: "sandbox" }, () =>
        createClusterRpc({ timeoutMs: 3_000 })
      )
    );
  });

  it("reads 100 movement proofs once and restores requested order before the shared RPC", async () => {
    const ids = Array.from({ length: 100 }, (_, index) => `movement-${index}`);
    const requested = ["movement-99", ...ids];
    const unique = [...new Set(requested)];
    mocks.movements.mockResolvedValue(
      [...ids].reverse().map((id) => ({ ...movement, id, signature: `sig-${id}` }))
    );
    mocks.statuses.mockImplementation(async (_rpc: unknown, signatures: string[]) =>
      signatures.map((signature) => status(BigInt(signature.replace("sig-movement-", "")) + 100n))
    );

    await expect(resolveInScope({ ...input, movementIds: requested }, "sandbox")).resolves.toEqual({
      afterMovementIds: unique,
      minimumSlot: 199,
      minimumSlotMovementId: "movement-99",
      minimumSlotByPositionId: new Map([["position", 199]]),
    });
    expect(mocks.movements).toHaveBeenCalledExactlyOnceWith({
      movementIds: unique,
      organizationId: "org",
      projectId: "project",
      environment: "sandbox",
    });
    expect(mocks.statuses).toHaveBeenCalledTimes(1);
    expect(mocks.statuses.mock.calls[0]?.[1]).toEqual(unique.map((id) => `sig-${id}`));
  });

  it("rejects a partially visible movement batch before any chain request", async () => {
    mocks.movements.mockResolvedValue(
      input.movementIds.slice(0, 2).map((id) => ({ ...movement, id }))
    );
    await expect(resolveInScope(input, "sandbox")).rejects.toMatchObject({ statusCode: 404 });
    expect(mocks.movements).toHaveBeenCalledTimes(1);
    expect(mocks.statuses).not.toHaveBeenCalled();
  });

  it("keeps each position's bound separate while retaining the overall wallet bound", async () => {
    mocks.movements.mockResolvedValueOnce(
      input.movementIds.map((id) => ({
        ...movement,
        id,
        position_id: id === "one" ? "other" : movement.position_id,
      }))
    );
    await expect(resolveInScope(input, "sandbox")).resolves.toEqual({
      afterMovementIds: input.movementIds,
      minimumSlot: 103,
      minimumSlotMovementId: "two",
      minimumSlotByPositionId: new Map([
        ["other", 100],
        ["position", 103],
      ]),
    });
  });

  it("uses a discovered selector's ID only for its exact source and instrument", async () => {
    mocks.movements.mockResolvedValue(
      input.movementIds.map((id) => ({ ...movement, id, provider: "veda", vault_address: "vault" }))
    );
    await expect(
      resolveInScope(
        {
          ...input,
          position: { id: "discovered-selector", provider: "veda", providerReference: "vault" },
        },
        "sandbox"
      )
    ).resolves.toMatchObject({
      minimumSlotByPositionId: new Map([["discovered-selector", 103]]),
      minimumSlotMovementId: "two",
      afterMovementIds: ["one", "two", "three"],
    });
  });

  it("rejects an unrelated detail instrument before reading signature statuses", async () => {
    mocks.movements.mockResolvedValue(
      input.movementIds.map((id) => ({ ...movement, id, provider: "veda", vault_address: "other" }))
    );
    await expect(
      resolveInScope(
        {
          ...input,
          position: { id: "detail", provider: "veda", providerReference: "vault" },
        },
        "sandbox"
      )
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(mocks.statuses).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...movement, project_id: "foreign" },
    { ...movement, environment: "production" },
    { ...movement, custody_wallet_id: "unbound" },
    { ...movement, execution_model: "custodial" },
  ])("refuses a foreign or unreadable movement before any RPC call", async (row) => {
    mocks.movements.mockResolvedValueOnce(row === null ? [] : [{ ...row, id: "one" }]);
    await expect(resolveInScope(input, "sandbox")).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(mocks.statuses).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...status(101n), err: { InstructionError: [0, "Custom"] } },
    { ...status(101n), confirmationStatus: "processed" },
    { ...status(101n), slot: undefined },
  ])("does not acknowledge missing or nonconfirmed chain evidence", async (unknown) => {
    mocks.statuses.mockResolvedValue([status(100n), unknown, status(102n)]);
    await expect(resolveInScope(input, "sandbox")).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  it("preserves ordinary position reads without a confirmation constraint", async () => {
    await expect(resolveInScope({ ...input, movementIds: [] }, "sandbox")).resolves.toBeUndefined();
    expect(mocks.movements).not.toHaveBeenCalled();
    expect(mocks.statuses).not.toHaveBeenCalled();
  });
});

describe("finalized signature statuses are read once", () => {
  /** What the chain reports per signature; each movement id signs its own transaction. */
  const chain = new Map<string, unknown>();
  const finalized = (slot: bigint) => ({
    slot,
    confirmations: null,
    confirmationStatus: "finalized",
    err: null,
  });
  const expected = {
    afterMovementIds: ["one", "two", "three"],
    minimumSlot: 103,
    minimumSlotMovementId: "two",
    minimumSlotByPositionId: new Map([
      ["position-one", 100],
      ["position-two", 103],
      ["position-three", 102],
    ]),
  };

  beforeEach(() => {
    chain.clear();
    mocks.movements.mockImplementation(
      async ({ movementIds }: { movementIds: readonly string[] }) =>
        movementIds.map((id) => ({
          ...movement,
          id,
          signature: `sig-${id}`,
          position_id: `position-${id}`,
        }))
    );
    mocks.statuses.mockImplementation(async (_rpc: unknown, signatures: string[]) =>
      signatures.map((signature) => chain.get(signature) ?? null)
    );
  });

  it("skips getSignatureStatuses on later polls once every movement is finalized", async () => {
    chain.set("sig-one", finalized(100n));
    chain.set("sig-two", finalized(103n));
    chain.set("sig-three", finalized(102n));

    for (let poll = 0; poll < 3; poll += 1) {
      await expect(resolveInScope(input, "sandbox")).resolves.toEqual(expected);
    }

    expect(mocks.statuses).toHaveBeenCalledTimes(1);
    expect(mocks.statuses.mock.calls[0]?.[1]).toEqual(["sig-one", "sig-two", "sig-three"]);
  });

  it("keeps reading a confirmed-only movement, and only that one", async () => {
    chain.set("sig-one", finalized(100n));
    chain.set("sig-two", status(103n));
    chain.set("sig-three", finalized(102n));

    await expect(resolveInScope(input, "sandbox")).resolves.toEqual(expected);
    await expect(resolveInScope(input, "sandbox")).resolves.toEqual(expected);
    chain.set("sig-two", finalized(103n));
    await expect(resolveInScope(input, "sandbox")).resolves.toEqual(expected);
    await expect(resolveInScope(input, "sandbox")).resolves.toEqual(expected);

    expect(mocks.statuses.mock.calls.map(([, signatures]) => signatures)).toEqual([
      ["sig-one", "sig-two", "sig-three"],
      ["sig-two"],
      ["sig-two"],
    ]);
  });

  it("never remembers a failed read or a status the checks refuse", async () => {
    const single = { ...input, movementIds: ["one"] };
    mocks.statuses.mockRejectedValueOnce(new RpcTimeoutError(3_000));
    await expect(resolveInScope(single, "sandbox")).rejects.toThrow("timed out");
    mocks.statuses.mockRejectedValueOnce(fetchFailedError());
    await expect(resolveInScope(single, "sandbox")).rejects.toMatchObject({
      reason: "upstream_unavailable",
    });

    chain.set("sig-one", { ...finalized(100n), err: { InstructionError: [0, "Custom"] } });
    for (let poll = 0; poll < 2; poll += 1) {
      await expect(resolveInScope(single, "sandbox")).rejects.toMatchObject({
        statusCode: 503,
      });
    }

    expect(mocks.statuses).toHaveBeenCalledTimes(4);
  });

  it("reads a finalized status again after its window, and on another cluster", async () => {
    const single = { ...input, movementIds: ["one"] };
    chain.set("sig-one", finalized(100n));
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await resolveInScope(single, "sandbox");
      await resolveInScope(single, "sandbox");
      expect(mocks.statuses).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(now + FINALIZED_SIGNATURE_STATUS_TTL_MS + 1);
      await resolveInScope(single, "sandbox");
      expect(mocks.statuses).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }

    mocks.movements.mockResolvedValueOnce([
      {
        ...movement,
        id: "one",
        environment: "production",
        signature: "sig-one",
      },
    ]);
    await resolveInScope(single, "production");
    expect(mocks.statuses).toHaveBeenCalledTimes(3);
  });

  it("holds a bounded number of statuses, dropping the oldest", async () => {
    const movementIds = Array.from({ length: 1_025 }, (_, index) => `m${index}`);
    for (const id of movementIds) chain.set(`sig-${id}`, finalized(100n));
    await resolveInScope({ ...input, movementIds }, "sandbox");

    await resolveInScope({ ...input, movementIds: ["m1024"] }, "sandbox");
    expect(mocks.statuses).toHaveBeenCalledTimes(1);
    await resolveInScope({ ...input, movementIds: ["m0"] }, "sandbox");
    expect(mocks.statuses).toHaveBeenCalledTimes(2);
    expect(mocks.statuses.mock.calls[1]?.[1]).toEqual(["sig-m0"]);
  });
});
