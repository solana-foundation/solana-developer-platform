import { runInClusterScope } from "@sdp/rpc/scope";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { createPostgresEarnVaultWithdrawalRequestsRepository } from "@/db/repositories/earn-vault-withdrawal-requests.repository";
import * as moneyPathEvents from "@/runtime/money-path-events";
import { type EarnAuthzTenant, seedEarnAuthzTenant } from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import {
  planStrategyWithdrawal,
  prepareQueuedStrategyWithdrawal,
  reviewedCancelRequestId,
  type StrategyWithdrawalSelection,
  selectStrategyWithdrawal,
} from "./strategy-queued-operations.service";

const { resolve, buildQueued } = vi.hoisted(() => ({
  resolve: vi.fn(),
  buildQueued: vi.fn(),
}));
vi.mock("./execution-registry", async (original) => ({
  ...(await original<typeof import("./execution-registry")>()),
  resolveEarnExecutionClient: resolve,
}));
vi.mock("./vault-queued-withdraw.service", async (original) => ({
  ...(await original<typeof import("./vault-queued-withdraw.service")>()),
  buildWalletQueuedWithdrawalRequest: buildQueued,
  submitWalletQueuedWithdrawalAction: vi.fn(),
}));

const position = {
  id: "position",
  provider: "veda",
  vaultAddress: "strategy-reference",
  tokenMint: "token",
  shareMint: "shares",
  ownerAddress: "owner",
};
const direct = {
  buildVaultDeposit: vi.fn(),
  readVaultPositions: vi.fn(),
  sponsoredPrograms: vi.fn(),
  buildVaultWithdrawal: vi.fn(),
  quoteVaultWithdrawal: vi.fn(async () => ({
    assetsOut: "10",
    assetDecimals: 6,
    blockingIssues: [],
  })),
};
const queueQuote = {
  assetMint: "token",
  shares: "2",
  shareDecimals: 9,
  assets: "9.975",
  assetDecimals: 6,
  discountBps: 25,
  maturityTimestamp: "2000000000",
  deadlineTimestamp: "2000000120",
  blockingIssues: [],
};
const parQuote = {
  shares: "0",
  shareDecimals: 9,
  intermediateMint: "intermediate",
  intermediateAmount: "2000",
  assetMint: "token",
  assets: "2000",
  assetDecimals: 6,
  blockingIssues: [],
};
const blockingIssues = [{ code: "PAUSED", message: "Withdrawals are paused." }];
const queued = {
  ...direct,
  getWithdrawalOptions: vi.fn(async () => ({
    instant: true,
    queued: true,
    providerOrder: false,
    withdrawAuthority: null,
    queueState: null,
    parRedemption: null,
    queueAsset: {
      assetMint: "token",
      allowWithdrawals: true,
      secondsToMaturity: 600,
      minimumSecondsToDeadline: 120,
      maximumSecondsToDeadline: 3600,
      minimumDiscountBps: 25,
      maximumDiscountBps: 100,
      minimumShares: "1",
      shareDecimals: 6,
    },
  })),
  quoteQueuedWithdrawal: vi.fn(async () => queueQuote),
  buildQueuedWithdrawalRequest: vi.fn(),
  buildQueuedWithdrawalCancel: vi.fn(),
  readQueuedWithdrawalRequests: vi.fn(),
  readQueuedWithdrawalRequest: vi.fn(),
  decodeQueuedWithdrawalLifecycleEvents: vi.fn(),
};
const par = {
  ...direct,
  getParRedemptionOptions: vi.fn(async () => ({
    intermediateMint: "intermediate",
    assetMint: "token",
    minimumShares: "1",
    minimumIntermediateAmount: "1000",
    shareDecimals: 6,
    assetDecimals: 6,
    cancelable: true,
    operatorSettled: true,
  })),
  quoteParRedemption: vi.fn(async () => parQuote),
  buildParRedemptionRequest: vi.fn(),
  buildParRedemptionCancel: vi.fn(),
  readParRedemptionRequest: vi.fn(),
  decodeParRedemptionLifecycleEvents: vi.fn(),
};
function plan(input: Parameters<typeof planStrategyWithdrawal>[1]) {
  return runInClusterScope({ projectId: "project", environment: "sandbox" }, () =>
    planStrategyWithdrawal(env, input)
  );
}

/** What the API prepares for a withdrawal: the plan, then SDP's routing rule. */
async function route(
  input: Parameters<typeof planStrategyWithdrawal>[1],
  wanted?: Parameters<typeof selectStrategyWithdrawal>[1]
): Promise<StrategyWithdrawalSelection> {
  return selectStrategyWithdrawal(await plan(input), wanted);
}

const optionIds = (selection: StrategyWithdrawalSelection) =>
  selection.options.map((option) => option.id);

beforeEach(() => {
  vi.clearAllMocks();
  resolve.mockReturnValue(queued);
});

describe("shared strategy withdrawal routes", () => {
  it("prepares the instant exit and lists the queue beside it, quoting each once", async () => {
    const selection = await route({ position, shares: "2" });
    expect(selection.choice.option.mechanism).toBe("direct");
    expect(selection.options).toEqual([
      expect.objectContaining({
        id: "direct",
        label: "Instant withdrawal",
        settlement: "instant",
        mechanism: "direct",
        amount: { mint: "token", value: "10" },
      }),
      expect.objectContaining({
        id: "solver_queue",
        label: "Queued withdrawal",
        settlement: "delayed",
        // A solver may fill the request once it matures.
        estimatedSeconds: 600,
        mechanism: "solver_queue",
        amount: { mint: "token", value: "9.975" },
        minimum: null,
        // The request's own terms, the ones its build commits to.
        discountBps: 25,
        fillWindowSeconds: 3600,
      }),
    ]);
    expect(selection.options[0]).not.toHaveProperty("discountBps");
    expect(selection.options[0]).not.toHaveProperty("fillWindowSeconds");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(queued.getWithdrawalOptions).toHaveBeenCalledTimes(1);
    expect(queued.quoteQueuedWithdrawal).toHaveBeenCalledTimes(1);
    expect(direct.quoteVaultWithdrawal).toHaveBeenCalledTimes(1);
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it.each([
    ["a request's route id", { id: "solver_queue" }],
    ["a reviewed option", { id: "solver_queue", mechanism: "solver_queue" }],
    ["an option stored before route ids", { id: "solver_queue:25:120", mechanism: "solver_queue" }],
  ])("prepares the queue when %s names it", async (_, wanted) => {
    const selection = await route({ position, shares: "2" }, wanted);
    expect(selection.choice.minimumRemainingShares).toBe("1");
    expect(selection.choice.queued).toEqual({
      terms: {
        mechanism: "solver_queue",
        shares: "2",
        discountBps: 25,
        // Three days for solvers, cut to the most this queue accepts.
        deadlineSeconds: 3600,
      },
      scale: { shareDecimals: 9, assetDecimals: 6 },
    });
    expect(optionIds(selection)).toEqual(["solver_queue", "direct"]);
  });

  it("gives solvers three days to fill a request, never the queue's minimum", async () => {
    queued.getWithdrawalOptions.mockResolvedValueOnce({
      instant: true,
      queued: true,
      providerOrder: false,
      withdrawAuthority: null,
      queueState: null,
      parRedemption: null,
      queueAsset: {
        assetMint: "token",
        allowWithdrawals: true,
        secondsToMaturity: 86400,
        minimumSecondsToDeadline: 60,
        maximumSecondsToDeadline: 30 * 86400,
        minimumDiscountBps: 25,
        maximumDiscountBps: 100,
        minimumShares: "1",
        shareDecimals: 6,
      },
    });
    const selection = await route({ position, shares: "2" }, { id: "solver_queue" });
    expect(selection.choice.queued).toMatchObject({ terms: { deadlineSeconds: 3 * 86400 } });
    // The option tells the reviewer the same window the request commits to.
    expect(selection.choice.option.fillWindowSeconds).toBe(3 * 86400);
  });

  it("keeps direct-only exits available without queue capabilities", async () => {
    resolve.mockReturnValue(direct);
    const selection = await route({ position, shares: "2" });
    expect(selection.options).toEqual([
      expect.objectContaining({ id: "direct", settlement: "instant", mechanism: "direct" }),
    ]);
    expect(queued.getWithdrawalOptions).not.toHaveBeenCalled();
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it("reports a provider redemption order as delayed without promising payout time", async () => {
    resolve.mockReturnValue({ ...direct, vaultWithdrawalSettlement: "provider_order" });
    const selection = await route({ position, shares: "2" });
    expect(selection.options).toEqual([
      expect.objectContaining({
        id: "provider_order",
        settlement: "delayed",
        estimatedSeconds: null,
        mechanism: "provider_order",
      }),
    ]);
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it("takes the queue, and logs why, when the vault closes instant withdrawals", async () => {
    const log = vi.spyOn(moneyPathEvents, "logEvent");
    const original = queued.getWithdrawalOptions.getMockImplementation();
    if (!original) throw new Error("Missing provider option fixture");
    queued.getWithdrawalOptions.mockImplementationOnce(async () => ({
      ...(await original()),
      instant: false,
    }));
    const selection = await route({ position, shares: "2" });
    expect(selection.choice.option.mechanism).toBe("solver_queue");
    expect(optionIds(selection)).toEqual(["solver_queue"]);
    expect(direct.quoteVaultWithdrawal).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("info", {
      event: "sdp_api_earn_withdrawal_route_closed",
      provider: "veda",
      route: "direct",
      reason: "Instant withdrawals are unavailable.",
    });
    // Still closed, the instant exit a caller names answers its reason; SDP never swaps it.
    queued.getWithdrawalOptions.mockImplementationOnce(async () => ({
      ...(await original()),
      instant: false,
    }));
    await expect(route({ position, shares: "2" }, { id: "direct" })).rejects.toMatchObject({
      statusCode: 400,
      message: "Instant withdrawals are unavailable.",
      details: {
        reason: "withdrawal_route_unavailable",
        route: "direct",
        routes: ["solver_queue"],
      },
    });
  });

  it("names only the open instant exit when the requested queue is closed", async () => {
    const original = queued.getWithdrawalOptions.getMockImplementation();
    if (!original) throw new Error("Missing provider option fixture");
    queued.getWithdrawalOptions.mockImplementationOnce(async () => ({
      ...(await original()),
      queued: false,
    }));
    await expect(route({ position, shares: "2" }, { id: "solver_queue" })).rejects.toMatchObject({
      statusCode: 400,
      message: "The withdrawal queue is closed.",
      details: {
        reason: "withdrawal_route_unavailable",
        route: "solver_queue",
        routes: ["direct"],
      },
    });
  });

  it("returns a single withdrawal limit directly on both automatic and named routes", async () => {
    const message = "Withdraw more than 0.001 USDC after fees.";
    resolve.mockReturnValue({
      ...direct,
      quoteVaultWithdrawal: async () => ({
        assetsOut: "0.001",
        assetDecimals: 6,
        blockingIssues: [{ code: "BELOW_MINIMUM_WITHDRAWAL", message }],
      }),
    });
    const planned = await plan({ position: { ...position, provider: "kamino" }, shares: "0.0019" });
    for (const wanted of [undefined, { id: "direct" }]) {
      expect(() => selectStrategyWithdrawal(planned, wanted)).toThrow(
        expect.objectContaining({ statusCode: 400, message })
      );
    }
    expect(direct.buildVaultWithdrawal).not.toHaveBeenCalled();
  });

  it("retains a typed position shortfall when a provider refuses the withdrawal quote", async () => {
    resolve.mockReturnValue({
      ...direct,
      quoteVaultWithdrawal: async () => {
        throw Object.assign(new Error("Withdraw less."), { code: "WITHDRAWAL_LIMIT_EXCEEDED" });
      },
    });
    await expect(route({ position, shares: "20" })).rejects.toMatchObject({
      statusCode: 400,
      details: { reason: "withdrawal_limit_exceeded" },
    });
  });

  it("reports liquidity with only the other open exits and preserves automatic selection", async () => {
    resolve.mockReturnValue({
      ...queued,
      quoteVaultWithdrawal: async () => ({
        assetsOut: "10",
        assetDecimals: 6,
        blockingIssues: [{ code: "INSUFFICIENT_WITHDRAWAL_LIQUIDITY", message: "Withdraw less." }],
      }),
    });
    const planned = await plan({ position, shares: "2" });
    expect(() => selectStrategyWithdrawal(planned, { id: "direct" })).toThrow(
      expect.objectContaining({
        message: "Withdraw less.",
        details: {
          reason: "withdrawal_route_unavailable",
          route: "direct",
          routes: ["solver_queue"],
        },
      })
    );
    expect(selectStrategyWithdrawal(planned).choice.id).toBe("solver_queue");
    const onlyDirect = {
      ...planned,
      exits: planned.exits.filter((exit) => exit.route.id === "direct"),
    };
    expect(() => selectStrategyWithdrawal(onlyDirect)).toThrow(
      expect.objectContaining({
        details: { reason: "withdrawal_route_unavailable", route: "direct", routes: [] },
      })
    );
  });

  it("reports the minimum for the requested redemption unit", async () => {
    resolve.mockReturnValue(par);
    const routeId = { id: "operator_redemption" };
    await expect(route({ position, shares: "0.9" }, routeId)).rejects.toThrow(
      "Redeem at least 1 share."
    );
    await expect(route({ position, intermediateAmount: "999" }, routeId)).rejects.toThrow(
      "Redeem at least 1000 intermediate tokens."
    );
    expect(par.quoteParRedemption).not.toHaveBeenCalled();
  });

  it("uses the explained exit's details and omits a conflicting remedy", async () => {
    const planned = await plan({ position, shares: "2" });
    const select = (reason: string | null) =>
      selectStrategyWithdrawal({
        ...planned,
        exits: planned.exits.map(({ route }) => ({
          route,
          outcome:
            route.id === "direct"
              ? { status: "closed", reason, refusal: "withdrawal_route_unavailable" }
              : {
                  status: "closed",
                  reason: "Withdraw less.",
                  refusal: "withdrawal_limit_exceeded",
                },
        })),
      });
    expect(() => select(null)).toThrow(
      expect.objectContaining({
        message: "Withdraw less.",
        details: { reason: "withdrawal_limit_exceeded" },
      })
    );
    expect(() => select("No liquidity.")).toThrow(
      expect.objectContaining({
        message: "No liquidity. Withdraw less.",
        details: undefined,
      })
    );
  });

  it("answers every route's reason when none is open", async () => {
    const original = queued.getWithdrawalOptions.getMockImplementation();
    if (!original) throw new Error("Missing provider option fixture");
    queued.getWithdrawalOptions.mockImplementationOnce(async () => ({
      ...(await original()),
      instant: false,
      queued: false,
    }));
    await expect(route({ position, shares: "2" })).rejects.toMatchObject({
      message: "Instant withdrawals are unavailable. The withdrawal queue is closed.",
      details: { reason: "withdrawal_route_unavailable", route: "direct", routes: [] },
    });
    expect(direct.quoteVaultWithdrawal).not.toHaveBeenCalled();
    expect(queued.quoteQueuedWithdrawal).not.toHaveBeenCalled();
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it.each([
    [
      "solver_queue",
      { ...queued, quoteQueuedWithdrawal: async () => ({ ...queueQuote, blockingIssues }) },
    ],
    [
      "operator_redemption",
      { ...par, quoteParRedemption: async () => ({ ...parQuote, blockingIssues }) },
    ],
  ])("closes %s when its quote reports a blocker", async (id, client) => {
    resolve.mockReturnValue(client);
    await expect(route({ position, shares: "2" }, { id })).rejects.toMatchObject({
      statusCode: 400,
      message: "Withdrawals are paused.",
      details: { reason: "provider_refused" },
    });
  });

  it("answers a closed route a caller names with its own reason", async () => {
    await expect(route({ position, shares: "0.5" }, { id: "solver_queue" })).rejects.toThrow(
      "Queued withdrawals require at least 1 share."
    );
    await expect(route({ position, shares: "2" }, { id: "operator_redemption" })).rejects.toThrow(
      "This strategy has no redemption at par route"
    );
  });

  it("keeps held intermediate exits independent from redeemable shares", async () => {
    resolve.mockReturnValue(par);
    const selection = await route({ position, intermediateAmount: "2000" });
    expect(optionIds(selection)).toEqual(["operator_redemption"]);
    expect(selection.choice.minimumRemainingShares).toBeUndefined();
    expect(selection.choice.queued).toEqual({
      terms: { mechanism: "operator_redemption", intermediateAmount: "2000" },
      scale: { shareDecimals: 9, assetDecimals: 6 },
    });
    expect(par.quoteParRedemption).toHaveBeenCalledWith(expect.anything(), {
      providerReference: position.vaultAddress,
      intermediateAmount: "2000",
    });
    expect(direct.quoteVaultWithdrawal).not.toHaveBeenCalled();
  });

  it("keeps Hastra direct exit disabled while preserving operator redemption", async () => {
    resolve.mockReturnValue(par);
    const selection = await route({ position: { ...position, provider: "hastra" }, shares: "2" });
    expect(optionIds(selection)).toEqual(["operator_redemption"]);
    expect(selection.choice.minimumRemainingShares).toBe("1");
    expect(direct.quoteVaultWithdrawal).not.toHaveBeenCalled();
  });

  it("does not offer a queue whose minimum exceeds the requested holding", async () => {
    const selection = await route({ position, shares: "0.5" });
    expect(optionIds(selection)).toEqual(["direct"]);
    expect(queued.quoteQueuedWithdrawal).not.toHaveBeenCalled();
  });

  it("can compare a small share request at any supported input length", async () => {
    const planned = await plan({ position, shares: `0.${"0".repeat(100)}1` });
    expect(() => selectStrategyWithdrawal(planned, { id: "solver_queue" })).toThrow(
      expect.objectContaining({
        statusCode: 400,
        message: "Queued withdrawals require at least 1 share.",
      })
    );
    expect(queued.quoteQueuedWithdrawal).not.toHaveBeenCalled();
  });

  it("keeps the queue open if the requested direct minimum rounds to zero", async () => {
    direct.quoteVaultWithdrawal.mockResolvedValueOnce({
      assetsOut: "0.000001",
      assetDecimals: 6,
      blockingIssues: [],
    });
    const planned = await plan({ position, shares: "2", slippageBps: 10 });
    expect(optionIds(selectStrategyWithdrawal(planned))).toEqual(["solver_queue"]);
    expect(() => selectStrategyWithdrawal(planned, { id: "direct" })).toThrow(
      expect.objectContaining({
        statusCode: 400,
        message: "Use a larger amount for slippage protection.",
      })
    );
  });

  it("answers 503 rather than default to par while the instant swap is unreadable", async () => {
    resolve.mockReturnValue(par);
    direct.quoteVaultWithdrawal.mockRejectedValueOnce(
      Object.assign(new Error("Jupiter returned an invalid quote."), { code: "SWAP_UNAVAILABLE" })
    );
    const planned = await plan({ position, shares: "2" });
    expect(() => selectStrategyWithdrawal(planned)).toThrow(
      expect.objectContaining({ code: "PROVIDER_UNAVAILABLE" })
    );
    // A caller who asks for par by name still gets it.
    expect(selectStrategyWithdrawal(planned, { id: "operator_redemption" }).choice.id).toBe(
      "operator_redemption"
    );
    expect(par.quoteParRedemption).toHaveBeenCalledTimes(1);
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it("passes over a swap Jupiter won't route and redeems at par", async () => {
    resolve.mockReturnValue(par);
    direct.quoteVaultWithdrawal.mockRejectedValueOnce(
      Object.assign(new Error("Jupiter can't route this swap right now."), { code: "SWAP_REFUSED" })
    );
    const selection = await route({ position, shares: "2" });
    expect(selection.choice.option.mechanism).toBe("operator_redemption");
  });

  it("answers a provider outage with 503, not a missing route", async () => {
    queued.getWithdrawalOptions.mockRejectedValueOnce(
      Object.assign(new Error("Vault state is unreadable"), { code: "VAULT_UNREADABLE" })
    );
    await expect(route({ position, shares: "2" })).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
  });

  it("answers an unusable swap quote with 503 when no other route survives", async () => {
    resolve.mockReturnValue(direct);
    direct.quoteVaultWithdrawal.mockRejectedValueOnce(
      Object.assign(new Error("Jupiter returned an invalid wYLDS quote."), {
        code: "SWAP_UNAVAILABLE",
      })
    );
    await expect(route({ position, shares: "2" })).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
  });

  it("surfaces an unexplained route read failure instead of passing the route over", async () => {
    const failure = new Error("Unexpected provider failure");
    queued.getWithdrawalOptions.mockRejectedValueOnce(failure);
    await expect(route({ position, shares: "2" })).rejects.toBe(failure);
    expect(queued.quoteQueuedWithdrawal).not.toHaveBeenCalled();
  });

  it("rejects incompatible custody sources before building", async () => {
    await expect(
      prepareQueuedStrategyWithdrawal(env, {
        actor: { organizationId: "organization", projectId: "project" },
        position: { ...position, custodyWalletId: "actual-wallet" },
        custodyWalletId: "different-wallet",
        terms: { mechanism: "solver_queue", shares: "2", discountBps: 25, deadlineSeconds: 120 },
        scale: { shareDecimals: 6, assetDecimals: 6 },
      })
    ).rejects.toThrow("authorized position");
    expect(buildQueued).not.toHaveBeenCalled();
  });
});

describe("the request a reviewed cancellation takes back", () => {
  let tenant: EarnAuthzTenant;
  const owner = "11111111111111111111111111111111";
  const build = (id: string) => ({ kind: "earn.queued_transaction", id });
  /** The stored build a cancellation's review shows. */
  const seedCancelBuild = (
    id: string,
    names: { withdrawalRequestId: string } | { releaseCreationSignature: string }
  ) => {
    const redemption = "releaseCreationSignature" in names;
    return createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env)).createWalletTransaction({
      id,
      organizationId: tenant.org.id,
      projectId: tenant.project.id,
      environment: "sandbox",
      provider: "hastra",
      positionId: position.id,
      action: "cancel",
      operationOnly: true,
      mechanism: redemption ? "operator_redemption" : "solver_queue",
      ownerAddress: owner,
      vaultAddress: position.vaultAddress,
      tokenMint: position.tokenMint,
      shareMint: position.shareMint,
      requestAddress: "owner_request",
      unsignedTransaction: "AQ==",
      lastValidBlockHeight: "1000",
      shareDecimals: redemption ? 6 : null,
      assetDecimals: redemption ? 6 : null,
      intermediateMint: redemption ? "8fr7WGTVFszfyNWRMXj6fRjZZAnDwmXwEpCrtzmUkdih" : null,
      ...names,
    });
  };
  const resolveRequest = (
    reviewed: Parameters<typeof reviewedCancelRequestId>[2],
    from: { projectId?: string; ownerAddress?: string; custodyWalletId?: string } = {}
  ) =>
    runInClusterScope({ projectId: tenant.project.id, environment: "sandbox" }, () =>
      reviewedCancelRequestId(
        env,
        {
          actor: {
            organizationId: tenant.org.id,
            projectId: from.projectId ?? tenant.project.id,
          },
          position: {
            ...position,
            provider: "hastra",
            ownerAddress: from.ownerAddress ?? owner,
            custodyWalletId: from.custodyWalletId,
          },
        },
        reviewed
      )
    );
  async function seedPendingRequest(id: string) {
    await getDb(env).execute(
      `INSERT INTO earn_vault_withdrawal_requests (
       id, organization_id, project_id, environment, provider, position_id,
       owner_address, vault_address, token_mint, share_mint, request_address,
       status, mechanism, shares, quoted_assets, share_decimals, asset_decimals,
       intermediate_mint, intermediate_amount, client_request_id,
       idempotency_fingerprint, creation_signature, provider_state_observed)
       VALUES (?, ?, ?, 'sandbox', 'hastra', ?, ?, ?, ?, ?, 'owner_request',
               'pending', 'operator_redemption', '0', '2000', 6, 6,
               '8fr7WGTVFszfyNWRMXj6fRjZZAnDwmXwEpCrtzmUkdih', '2000', ?, ?, ?, TRUE)`,
      [
        id,
        tenant.org.id,
        tenant.project.id,
        position.id,
        owner,
        position.vaultAddress,
        position.tokenMint,
        position.shareMint,
        id,
        `${id}_fingerprint`,
        `${id}_signature`,
      ]
    );
  }
  const complete = (id: string) =>
    getDb(env).execute(
      "UPDATE earn_vault_withdrawal_requests SET status = 'fulfilled', fulfilled_at = sdp_iso_now(), closing_signature = 'paid' WHERE id = ?",
      [id]
    );

  beforeEach(async () => {
    await seedTestDatabase(env);
    tenant = await seedEarnAuthzTenant(env, "cancel_target", { environment: "sandbox" });
    await getDb(env).execute(
      `INSERT INTO earn_positions (
       id, organization_id, project_id, environment, provider, kind, owner_address,
       vault_address, token_mint, share_mint, label, activated_at)
       VALUES (?, ?, ?, 'sandbox', 'hastra', 'vault_direct', ?, ?, ?, ?,
               'Hastra holding', sdp_iso_now())`,
      [
        position.id,
        tenant.org.id,
        tenant.project.id,
        owner,
        position.vaultAddress,
        position.tokenMint,
        position.shareMint,
      ]
    );
  });

  const refused = { code: "CONFLICT", details: { reason: "operation_not_cancellable" } };

  it("is the queued request its build names", async () => {
    await seedPendingRequest("escrowed");
    await seedCancelBuild("build", { withdrawalRequestId: "escrowed" });
    await expect(resolveRequest(build("build"))).resolves.toBe("escrowed");
  });

  it("is the redemption its build was reviewed against, never a newer one", async () => {
    await seedPendingRequest("redemption_a");
    await seedCancelBuild("build_a", { releaseCreationSignature: "redemption_a_signature" });
    await expect(resolveRequest(build("build_a"))).resolves.toBe("redemption_a");
    await complete("redemption_a");
    await seedPendingRequest("redemption_b");
    await expect(resolveRequest(build("build_a"))).rejects.toMatchObject(refused);
  });

  it.each([null, { kind: "earn.strategy_transaction", id: "build" }])(
    "is none for a review that cancels nothing: %j",
    async (reviewed) => {
      await expect(resolveRequest(reviewed)).rejects.toMatchObject(refused);
    }
  );

  it.each([
    [{ projectId: "prj_cancel_target_production" }, "NOT_FOUND"],
    [{ custodyWalletId: "another_wallet" }, "NOT_FOUND"],
    [{ ownerAddress: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" }, "CONFLICT"],
  ])("is never another source's redemption: %j", async (from, code) => {
    await seedPendingRequest("redemption_a");
    await seedCancelBuild("build_a", { releaseCreationSignature: "redemption_a_signature" });
    await expect(resolveRequest(build("build_a"), from)).rejects.toMatchObject({ code });
  });
});

describe("instant exit payout minimum", () => {
  const hastraDexEnv = {
    ...env,
    EARN_HASTRA_DEX_EXIT_ENABLED: "true",
    JUPITER_SWAP_API_KEY: "jup_test_key",
  };
  async function directOption(provider: string, slippageBps?: number) {
    resolve.mockReturnValue(direct);
    const planned = await runInClusterScope({ projectId: "project", environment: "sandbox" }, () =>
      planStrategyWithdrawal(hastraDexEnv, {
        position: { ...position, provider },
        shares: "2",
        slippageBps,
      })
    );
    return selectStrategyWithdrawal(planned).choice.option;
  }

  // A vault's exit rate can fall between preparation and signing (bad debt, a
  // run), so a default floor would fail exits exactly when holders need out.
  it.each(["veda", "jupiter_lend"])("%s carries no minimum unless the caller asks", async (p) => {
    expect((await directOption(p)).minimum).toBeNull();
    expect((await directOption(p, 100)).minimum).toEqual({ mint: "token", value: "9.9" });
    expect((await directOption(p, 0)).minimum).toEqual({ mint: "token", value: "10" });
  });

  // A market swap can be sandwiched, so it keeps its default floor.
  it.each(["ondo", "hastra"])("%s keeps its 50 bps swap floor by default", async (p) => {
    expect((await directOption(p)).minimum).toEqual({ mint: "token", value: "9.95" });
    expect((await directOption(p, 100)).minimum).toEqual({ mint: "token", value: "9.9" });
  });

  it("kamino cannot enforce a minimum, whatever the caller asks", async () => {
    expect((await directOption("kamino", 100)).minimum).toBeNull();
  });
});
