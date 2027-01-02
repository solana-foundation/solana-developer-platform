import { supportsProviderSettlement } from "@sdp/earn/capabilities";
import { ProviderSettlementMismatchError } from "@sdp/earn/errors";
import type { EarnProviderSettlementCandidate } from "@sdp/earn/types";
import { runInClusterScope } from "@sdp/rpc/scope";
import type { FetchedTransaction } from "@sdp/rpc/solana";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import type { EarnMovementDirection } from "@sdp/types/earn";
import { EARN_PROVIDER_SETTLEMENT_MISMATCH_REASONS } from "@sdp/types/earn-provider-orders";
import { SPL_TOKEN_PROGRAMS, wellKnownMint } from "@sdp/types/well-known-tokens";
import { WISDOMTREE_FUNDS } from "@sdp/types/wisdomtree-programs";
import { afterEach, aroundEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import type { EarnMovementRow, EarnPositionRow } from "@/db/repositories/earn-movements.repository";
import * as movementRepositories from "@/db/repositories/earn-movements.repository";
import { getLogger } from "@/runtime/logger";
import { env } from "@/test/helpers/env";
import * as executionRegistry from "./execution-registry";
import { reconcileEarnProviderOrders, verifyProviderDelivery } from "./provider-settlement.service";
import { createVaultDeadline } from "./vault-deadline";

aroundEach((run) => runInClusterScope({ projectId: null, environment: "production" }, run));

// SAFETY: the verifier only reads these recorded movement identity fields.
const movement = {
  direction: "withdrawal",
  source_address: "vault",
  destination_address: "owner",
  signature: "source",
  vault_address: "vault",
} as EarnMovementRow;
// SAFETY: the verifier only reads the position’s token and share mints.
const position = { token_mint: "usdc", share_mint: "shares" } as EarnPositionRow;
const sourceSlot = 41n;
const candidate = {
  sourceSignature: "source",
  owner: "owner",
  destinationSignature: "delivery",
  tokenMint: "usdc",
  programAddress: "bridge",
  requiredAccount: "usdc",
  phase: "processing" as const,
};
function transaction(): FetchedTransaction {
  return {
    signature: "delivery",
    slot: 42n,
    executionResultKnown: true,
    tokenBalancesKnown: true,
    err: null,
    accountKeys: ["owner-token-account", "usdc"],
    instructions: [{ programId: "bridge", accounts: [], data: null, parsedType: null, info: null }],
    preTokenBalances: [
      { accountIndex: 0, mint: "usdc", owner: "owner", amount: "100", decimals: 6 },
    ],
    postTokenBalances: [
      { accountIndex: 0, mint: "usdc", owner: "owner", amount: "1000100", decimals: 6 },
    ],
  };
}
describe("provider delivery evidence", () => {
  it("records the exact finalized payout in token units", () => {
    expect(
      verifyProviderDelivery(movement, position, candidate, transaction(), sourceSlot)
    ).toMatchObject({
      outcome: "delivered",
      amount: "1",
      observedSlot: "42",
      sourceSignature: "source",
      destinationSignature: "delivery",
    });
  });
  it.each(["sourceSignature", "owner", "tokenMint"] as const)("rejects mismatched %s", (field) => {
    expect(() =>
      verifyProviderDelivery(
        movement,
        position,
        { ...candidate, [field]: "other" },
        transaction(),
        sourceSlot
      )
    ).toThrow("identity");
  });
  it("does not turn an unrelated credit into provider fulfillment", () => {
    const tx = transaction();
    tx.instructions = [];
    expect(() => verifyProviderDelivery(movement, position, candidate, tx, sourceSlot)).toThrow(
      "receipt"
    );
  });
  it("requires the intended owner to receive the payout", () => {
    const tx = transaction();
    tx.postTokenBalances = tx.postTokenBalances?.map((balance) => ({ ...balance, owner: "other" }));
    expect(() => verifyProviderDelivery(movement, position, candidate, tx, sourceSlot)).toThrow(
      "receipt"
    );
  });
  it("keeps missing execution metadata retryable", () => {
    expect(
      verifyProviderDelivery(
        movement,
        position,
        candidate,
        {
          ...transaction(),
          executionResultKnown: false,
        },
        sourceSlot
      )
    ).toBeNull();
  });
  it("holds a failed finalized destination", () => {
    expect(() =>
      verifyProviderDelivery(
        movement,
        position,
        candidate,
        {
          ...transaction(),
          err: { InstructionError: [0, 1] },
        },
        sourceSlot
      )
    ).toThrow("receipt");
  });
  it.each([40n, 41n])("holds a delivery at slot %s that is not after its source", (slot) => {
    expect(() =>
      verifyProviderDelivery(
        movement,
        position,
        candidate,
        {
          ...transaction(),
          slot,
        },
        sourceSlot
      )
    ).toThrow("after its source");
  });
  it.each(["100", "99"])("holds an observed non-positive owner credit: %s", (amount) => {
    const tx = transaction();
    tx.postTokenBalances = [{ accountIndex: 0, mint: "usdc", owner: "owner", amount, decimals: 6 }];
    expect(() => verifyProviderDelivery(movement, position, candidate, tx, sourceSlot)).toThrow(
      "positive credit"
    );
  });
});

describe("incomplete provider token balances", () => {
  it.each([{ preTokenBalances: [] }, { postTokenBalances: [] }])(
    "does not settle or hold an incomplete receipt with %j",
    (changes) => {
      expect(
        verifyProviderDelivery(
          movement,
          position,
          candidate,
          { ...transaction(), ...changes },
          sourceSlot
        )
      ).toBeNull();
    }
  );
  it("keeps a truncated pre-balance retryable even if the remaining credit matches the provider", () => {
    const tx = transaction();
    tx.preTokenBalances = [];
    tx.preBalances = [1n];
    expect(
      verifyProviderDelivery(
        movement,
        position,
        { ...candidate, expectedAmount: "1.0001" },
        tx,
        sourceSlot
      )
    ).toBeNull();
  });
  it("holds a complete receipt with no credit for the recorded owner and mint", () => {
    const tx = { ...transaction(), preTokenBalances: [], postTokenBalances: [] };
    expect(() => verifyProviderDelivery(movement, position, candidate, tx, sourceSlot)).toThrow(
      "no credit"
    );
  });
  it("holds a receipt when the same mint changes decimals", () => {
    const tx = transaction();
    tx.postTokenBalances = tx.postTokenBalances.map((balance) => ({ ...balance, decimals: 9 }));
    expect(() => verifyProviderDelivery(movement, position, candidate, tx, sourceSlot)).toThrow(
      "inconsistent token balances"
    );
  });
  it("logs missing token metadata and leaves it retryable", () => {
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
    expect(
      verifyProviderDelivery(
        movement,
        position,
        candidate,
        {
          ...transaction(),
          tokenBalancesKnown: false,
          preTokenBalances: [],
          postTokenBalances: [],
        },
        sourceSlot
      )
    ).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "token_metadata_missing" }),
      expect.any(String)
    );
    warn.mockRestore();
  });
  it.each(["pre", "post", "both"])("keeps missing %s balance ownership pending", (side) => {
    const tx = transaction();
    if (side !== "post")
      tx.preTokenBalances = tx.preTokenBalances?.map((balance) => ({ ...balance, owner: null }));
    if (side !== "pre")
      tx.postTokenBalances = tx.postTokenBalances?.map((balance) => ({ ...balance, owner: null }));
    expect(verifyProviderDelivery(movement, position, candidate, tx, sourceSlot)).toBeNull();
  });
});

describe("WisdomTree provider delivery evidence", () => {
  const owner = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

  async function delivery(direction: EarnMovementDirection) {
    const fund = WISDOMTREE_FUNDS[0];
    const usdc = wellKnownMint("USDC", "mainnet-beta");
    if (fund === undefined || usdc === undefined) throw new Error("Expected mainnet fund and USDC");
    const purchase = direction === "deposit";
    const tokenMint = purchase ? fund.mint : usdc;
    const programAddress = purchase
      ? SPL_TOKEN_PROGRAMS["token-2022"]
      : SPL_TOKEN_PROGRAMS["spl-token"];
    const recipient = await deriveAssociatedTokenAddress(owner, tokenMint, programAddress);
    const amount = purchase ? "2.000000001" : "101.25";
    const atoms = purchase ? "2000000001" : "101250000";
    const decimals = purchase ? fund.decimals : 6;
    const intent = {
      ...movement,
      direction,
      source_address: purchase ? owner : "on-receipt-wallet",
      destination_address: purchase ? "on-receipt-wallet" : owner,
      vault_address: fund.mint,
    };
    const holding = { ...position, token_mint: usdc, share_mint: fund.mint };
    const receipt: EarnProviderSettlementCandidate = {
      sourceSignature: "source",
      owner,
      destinationSignature: "delivery",
      tokenMint,
      expectedAmount: amount,
      programAddress,
      requiredAccount: recipient,
      phase: "processing",
    };
    const tx: FetchedTransaction = {
      signature: "delivery",
      slot: 42n,
      executionResultKnown: true,
      tokenBalancesKnown: true,
      err: null,
      // A classic Transfer has no mint account in its instruction.
      accountKeys: purchase ? [recipient, fund.mint] : [recipient],
      instructions: [
        {
          programId: programAddress,
          accounts: [],
          data: null,
          parsedType: purchase ? "mintToChecked" : "transfer",
          info: { destination: recipient, amount: atoms },
        },
      ],
      preBalances: [0n],
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 0, mint: tokenMint, owner, amount: atoms, decimals }],
    };
    return { intent, holding, receipt, tx, amount };
  }

  it.each(["deposit", "withdrawal"] as const)(
    "verifies a %s using its output token program and exact recipient credit",
    async (direction) => {
      const { intent, holding, receipt, tx, amount } = await delivery(direction);
      expect(verifyProviderDelivery(intent, holding, receipt, tx, sourceSlot)).toMatchObject({
        ownerAddress: owner,
        providerReference: holding.share_mint,
        tokenMint: receipt.tokenMint,
        amount,
      });
    }
  );

  it.each(["0.5", "2"])("refuses a provider amount of %s against a one-token credit", (amount) => {
    expect(
      verifyProviderDelivery(
        movement,
        position,
        { ...candidate, expectedAmount: amount },
        transaction(),
        sourceSlot
      )
    ).toBeNull();
  });

  it.each(["deposit", "withdrawal"] as const)(
    "does not attribute a batched %s credit to a single provider order",
    async (direction) => {
      const { intent, holding, receipt, tx } = await delivery(direction);
      tx.postTokenBalances = tx.postTokenBalances?.map((balance) => ({
        ...balance,
        amount: (BigInt(balance.amount) * 2n).toString(),
      }));
      expect(verifyProviderDelivery(intent, holding, receipt, tx, sourceSlot)).toBeNull();
    }
  );

  it.each(["0", "-1", "1e2", "1.0000001"])(
    "rejects an invalid provider output amount %s",
    (expectedAmount) => {
      expect(() =>
        verifyProviderDelivery(
          movement,
          position,
          { ...candidate, expectedAmount },
          transaction(),
          sourceSlot
        )
      ).toThrow();
    }
  );

  it("requires the intended recipient account and token program", async () => {
    const { intent, holding, receipt, tx } = await delivery("withdrawal");
    expect(() =>
      verifyProviderDelivery(intent, holding, receipt, { ...tx, accountKeys: [] }, sourceSlot)
    ).toThrow("receipt");
    expect(() =>
      verifyProviderDelivery(intent, holding, receipt, { ...tx, instructions: [] }, sourceSlot)
    ).toThrow("receipt");
  });
});

describe("provider settlement reconciliation diagnostics", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function collaborators() {
    const client = executionRegistry.resolveEarnExecutionClient(
      env,
      "wisdomtree",
      createVaultDeadline()
    );
    if (client === null || !supportsProviderSettlement(client))
      throw new Error("Expected the WisdomTree settlement adapter");
    const ledger = movementRepositories.createPostgresEarnMovementsRepository(getDb(env));
    vi.spyOn(movementRepositories, "createPostgresEarnMovementsRepository").mockReturnValue(ledger);
    vi.spyOn(executionRegistry, "resolveEarnExecutionClient").mockImplementation(
      (_env, provider) => (provider === "wisdomtree" ? client : null)
    );
    const record: EarnMovementRow = {
      ...movement,
      id: "movement",
      provider: "wisdomtree",
      organization_id: "org",
      project_id: "project",
      environment: "production",
      position_id: "position",
      provider_data: {},
    };
    return {
      record,
      claim: vi
        .spyOn(ledger, "claimProviderOrderMovements")
        .mockResolvedValueOnce([record])
        .mockResolvedValue([]),
      read: vi.spyOn(client, "readProviderSettlement"),
      hold: vi.spyOn(ledger, "holdProviderOrderMovement").mockResolvedValue(record),
      advance: vi.spyOn(ledger, "advanceVaultMovement"),
      warn: vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined),
      error: vi.spyOn(getLogger(), "error").mockImplementation(() => undefined),
    };
  }

  it.each(EARN_PROVIDER_SETTLEMENT_MISMATCH_REASONS)(
    "logs and durably holds %s rather than polling or settling it",
    async (reason) => {
      const mocks = collaborators();
      const cause = new ProviderSettlementMismatchError(
        reason,
        "Provider evidence conflicts with recorded intent"
      );
      mocks.read.mockRejectedValue(cause);
      await reconcileEarnProviderOrders(env);
      expect(mocks.hold).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          movementId: "movement",
          organizationId: "org",
          projectId: "project",
          environment: "production",
          hold: expect.objectContaining({ reason, message: cause.message }),
        })
      );
      expect(mocks.error).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "earn_provider_settlement_mismatch",
          reason,
          error: cause,
        }),
        expect.any(String)
      );
      expect(mocks.advance).not.toHaveBeenCalled();
      expect(mocks.read).toHaveBeenCalledOnce();
    }
  );

  it.each([
    { reason: "not_visible" as const, httpStatus: 403 as const },
    { reason: "not_visible" as const, httpStatus: 404 as const },
    { reason: "unknown_status" as const, status: "A future provider state" },
  ])(
    "logs pending provider diagnostics %j without claiming a terminal outcome",
    async (observation) => {
      const mocks = collaborators();
      mocks.read.mockResolvedValue({ ...candidate, destinationSignature: null, observation });
      await reconcileEarnProviderOrders(env);
      expect(mocks.warn).toHaveBeenCalledWith(
        expect.objectContaining({ observation }),
        expect.any(String)
      );
      expect(mocks.hold).not.toHaveBeenCalled();
      expect(mocks.advance).not.toHaveBeenCalled();
    }
  );

  it("stops claiming after 45 seconds, before an order it checked first is due again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const mocks = collaborators();
    mocks.claim.mockResolvedValue([mocks.record]);
    const startedAt = Date.now();
    const readAtMs: number[] = [];
    mocks.read.mockImplementation(async () => {
      readAtMs.push(Date.now() - startedAt);
      vi.advanceTimersByTime(10_000);
      return {
        ...candidate,
        destinationSignature: null,
        observation: { reason: "not_visible", httpStatus: 404 },
      };
    });

    await reconcileEarnProviderOrders(env);

    expect(readAtMs).toEqual([0, 10_000, 20_000, 30_000, 40_000]);
  });
});
