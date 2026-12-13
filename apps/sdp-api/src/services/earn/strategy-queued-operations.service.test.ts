import { runInClusterScope } from "@sdp/rpc/scope";
import type { OperationOption } from "@sdp/types/operations";
import { EARN_WITHDRAWAL_ROUTE_BY_ID } from "@sdp/types/earn-withdrawal-routes";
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
  type PlannedWithdrawalExit,
  type PlannedWithdrawalExitOutcome,
  type PreparedStrategyWithdrawalChoice,
  type StrategyWithdrawalPlan,
  type StrategyWithdrawalSelection,
  selectStrategyWithdrawal,
} from "./strategy-queued-operations.service";
import { StrategyWithdrawalRecoveryDeferredError } from "./strategy-withdrawal-recovery.service";

const { resolve, buildQueued, readRecoveries } = vi.hoisted(() => ({
  resolve: vi.fn(),
  buildQueued: vi.fn(),
  readRecoveries: vi.fn(),
}));
vi.mock("./strategy-withdrawal-recovery.service", async (original) => {
  const actual = await original<typeof import("./strategy-withdrawal-recovery.service")>();
  readRecoveries.mockImplementation(actual.readExpiredStrategyWithdrawalRecoveries);
  return { ...actual, readExpiredStrategyWithdrawalRecoveries: readRecoveries };
});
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
  quoteQueuedWithdrawal: vi.fn(async () => ({
    assetMint: "token",
    shares: "2",
    shareDecimals: 6,
    assets: "9.975",
    assetDecimals: 6,
    discountBps: 25,
    maturityTimestamp: "2000000000",
    deadlineTimestamp: "2000000120",
    blockingIssues: [],
  })),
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
  quoteParRedemption: vi.fn(async () => ({
    shares: "0",
    shareDecimals: 6,
    intermediateMint: "intermediate",
    intermediateAmount: "2000",
    assetMint: "token",
    assets: "2000",
    assetDecimals: 6,
    blockingIssues: [],
  })),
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

function prepared(selection: StrategyWithdrawalSelection) {
  if (selection.kind !== "prepare")
    throw new Error(`Expected a prepared route, got ${selection.kind}`);
  return selection;
}

const optionIds = (selection: StrategyWithdrawalSelection) =>
  selection.options.map((option) => option.id);

beforeEach(() => {
  vi.clearAllMocks();
  resolve.mockReturnValue(queued);
});

describe("shared strategy withdrawal routes", () => {
  it("prepares the instant exit and lists the queue beside it, quoting each once", async () => {
    const selection = prepared(await route({ position, shares: "2" }));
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
    const selection = prepared(await route({ position, shares: "2" }, wanted));
    expect(selection.choice.terms).toEqual({
      mechanism: "solver_queue",
      shares: "2",
      discountBps: 25,
      // Three days for solvers, cut to the most this queue accepts.
      deadlineSeconds: 3600,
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
    const selection = prepared(await route({ position, shares: "2" }, { id: "solver_queue" }));
    expect(selection.choice.terms).toMatchObject({ deadlineSeconds: 3 * 86400 });
    // The option tells the reviewer the same window the request commits to.
    expect(selection.choice.option.fillWindowSeconds).toBe(3 * 86400);
  });

  it("keeps direct-only exits available without queue capabilities", async () => {
    resolve.mockReturnValue(direct);
    const selection = prepared(await route({ position, shares: "2" }));
    expect(selection.options).toEqual([
      expect.objectContaining({ id: "direct", settlement: "instant", mechanism: "direct" }),
    ]);
    expect(queued.getWithdrawalOptions).not.toHaveBeenCalled();
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it("reports a provider redemption order as delayed without promising payout time", async () => {
    resolve.mockReturnValue({ ...direct, vaultWithdrawalSettlement: "provider_order" });
    const selection = prepared(await route({ position, shares: "2" }));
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
    const selection = prepared(await route({ position, shares: "2" }));
    expect(selection.choice.option.mechanism).toBe("solver_queue");
    expect(optionIds(selection)).toEqual(["solver_queue"]);
    expect(direct.quoteVaultWithdrawal).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("info", {
      event: "sdp_api_earn_withdrawal_route_closed",
      provider: "veda",
      route: "direct",
      reason: "The vault isn't taking instant withdrawals right now",
    });
    // Still closed, the instant exit a caller names answers its reason; SDP never swaps it.
    queued.getWithdrawalOptions.mockImplementationOnce(async () => ({
      ...(await original()),
      instant: false,
    }));
    await expect(route({ position, shares: "2" }, { id: "direct" })).rejects.toMatchObject({
      statusCode: 400,
      message: "The vault isn't taking instant withdrawals right now",
    });
  });

  it("answers every route's reason when none is open", async () => {
    const original = queued.getWithdrawalOptions.getMockImplementation();
    if (!original) throw new Error("Missing provider option fixture");
    queued.getWithdrawalOptions.mockImplementationOnce(async () => ({
      ...(await original()),
      instant: false,
      queued: false,
    }));
    await expect(route({ position, shares: "2" })).rejects.toThrow(
      "No supported withdrawal route is currently available: The vault isn't taking instant withdrawals right now; The vault's withdrawal queue is closed right now"
    );
    expect(direct.quoteVaultWithdrawal).not.toHaveBeenCalled();
    expect(queued.quoteQueuedWithdrawal).not.toHaveBeenCalled();
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it("answers a closed route a caller names with its own reason", async () => {
    await expect(route({ position, shares: "0.5" }, { id: "solver_queue" })).rejects.toThrow(
      "The withdrawal queue takes at least 1 shares"
    );
    await expect(route({ position, shares: "2" }, { id: "operator_redemption" })).rejects.toThrow(
      "This strategy has no redemption at par route"
    );
  });

  it("keeps held intermediate exits independent from redeemable shares", async () => {
    resolve.mockReturnValue(par);
    const selection = prepared(await route({ position, intermediateAmount: "2000" }));
    expect(optionIds(selection)).toEqual(["operator_redemption"]);
    expect(selection.choice.terms).toEqual({
      mechanism: "operator_redemption",
      intermediateAmount: "2000",
    });
    expect(par.quoteParRedemption).toHaveBeenCalledWith(expect.anything(), {
      providerReference: position.vaultAddress,
      intermediateAmount: "2000",
    });
    expect(direct.quoteVaultWithdrawal).not.toHaveBeenCalled();
  });

  it("keeps Hastra direct exit disabled while preserving operator redemption", async () => {
    resolve.mockReturnValue(par);
    const selection = prepared(
      await route({ position: { ...position, provider: "hastra" }, shares: "2" })
    );
    expect(optionIds(selection)).toEqual(["operator_redemption"]);
    expect(direct.quoteVaultWithdrawal).not.toHaveBeenCalled();
  });

  it("does not offer a queue whose minimum exceeds the requested holding", async () => {
    const selection = prepared(await route({ position, shares: "0.5" }));
    expect(optionIds(selection)).toEqual(["direct"]);
    expect(queued.quoteQueuedWithdrawal).not.toHaveBeenCalled();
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
    expect(selectStrategyWithdrawal(planned, { id: "operator_redemption" })).toMatchObject({
      kind: "prepare",
      choice: { id: "operator_redemption" },
    });
    expect(par.quoteParRedemption).toHaveBeenCalledTimes(1);
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it("passes over a swap Jupiter won't route and redeems at par", async () => {
    resolve.mockReturnValue(par);
    direct.quoteVaultWithdrawal.mockRejectedValueOnce(
      Object.assign(new Error("Jupiter can't route this swap right now."), { code: "SWAP_REFUSED" })
    );
    const selection = prepared(await route({ position, shares: "2" }));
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

  it("fails closed with 503 when a recorded expired escrow can't be read", async () => {
    readRecoveries.mockRejectedValueOnce(
      Object.assign(new Error("Withdrawal request is unreadable"), { code: "REQUEST_UNREADABLE" })
    );
    await expect(
      plan({
        position,
        shares: "2",
        recovery: { actor: { organizationId: "organization", projectId: "project" } },
      })
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it("rejects incompatible custody sources before building", async () => {
    await expect(
      prepareQueuedStrategyWithdrawal(env, {
        actor: { organizationId: "organization", projectId: "project" },
        position: { ...position, custodyWalletId: "actual-wallet" },
        custodyWalletId: "different-wallet",
        terms: { mechanism: "solver_queue", shares: "2", discountBps: 25, deadlineSeconds: 120 },
      })
    ).rejects.toThrow("authorized position");
    expect(buildQueued).not.toHaveBeenCalled();
  });
});

describe("current Hastra redemption release choices", () => {
  let tenant: EarnAuthzTenant;
  const hastraPosition = {
    ...position,
    provider: "hastra",
    ownerAddress: "11111111111111111111111111111111",
    custodyWalletId: undefined as string | undefined,
  };
  const plan = {
    cluster: "devnet",
    instructions: [],
    lookupTables: [],
    assetIdentity: { depositTokenMint: position.tokenMint, shareMint: position.shareMint },
  };
  const actor = () => ({ organizationId: tenant.org.id, projectId: tenant.project.id });
  /** The routes a withdraw-all would offer: a release on record waits for the caller. */
  const prepare = async (
    overrides: Partial<typeof hastraPosition> = {},
    actorOverrides: Partial<ReturnType<typeof actor>> = {}
  ) => {
    const planned = await runInClusterScope(
      { projectId: tenant.project.id, environment: "sandbox" },
      () =>
        planStrategyWithdrawal(env, {
          position: { ...hastraPosition, ...overrides },
          recovery: { actor: { ...actor(), ...actorOverrides } },
        })
    );
    const selection = selectStrategyWithdrawal(planned);
    expect(selection.kind).toBe("choose");
    return { options: selection.options, choices: planned.recoveries };
  };
  async function seedPendingRequest(id = "pending_redemption") {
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
        hastraPosition.ownerAddress,
        position.vaultAddress,
        position.tokenMint,
        position.shareMint,
        id,
        `${id}_fingerprint`,
        `${id}_signature`,
      ]
    );
  }
  beforeEach(async () => {
    await seedTestDatabase(env);
    tenant = await seedEarnAuthzTenant(env, "release_choices", { environment: "sandbox" });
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
        hastraPosition.ownerAddress,
        position.vaultAddress,
        position.tokenMint,
        position.shareMint,
      ]
    );
    resolve.mockReturnValue(par);
    par.buildParRedemptionCancel.mockResolvedValue(plan);
  });

  it("offers release without free PRIME or undelegated wYLDS and promises no amount", async () => {
    await seedPendingRequest();
    const prepared = await prepare();
    expect(prepared.options).toEqual([
      {
        id: "release_current_redemption",
        label: "Release current pending redemption",
        settlement: "instant",
        estimatedSeconds: null,
        mechanism: "release_current_redemption",
        minimum: null,
      },
    ]);
    expect(prepared.options[0]).not.toHaveProperty("amount");
    expect(prepared.choices[0]).toMatchObject({
      kind: "recovery",
      currentRedemptionRelease: { request: { id: "pending_redemption" }, plan },
    });
    expect(par.buildParRedemptionCancel).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      providerReference: position.vaultAddress,
      owner: hastraPosition.ownerAddress,
      requestAddress: "owner_request",
    });
    expect(par.getParRedemptionOptions).not.toHaveBeenCalled();
    expect(par.quoteParRedemption).not.toHaveBeenCalled();
    expect(par.readParRedemptionRequest).not.toHaveBeenCalled();
    expect(buildQueued).not.toHaveBeenCalled();
  });

  it.each([
    "none",
    "fulfilled",
    "other_project",
    "other_organization",
    "other_owner",
    "other_wallet",
  ] as const)("does not read provider state for a %s pending context", async (context) => {
    if (context !== "none") await seedPendingRequest();
    if (context === "fulfilled") {
      await getDb(env).execute(
        "UPDATE earn_vault_withdrawal_requests SET status = 'fulfilled', fulfilled_at = sdp_iso_now()"
      );
    }
    await expect(
      prepare(
        context === "other_wallet"
          ? { custodyWalletId: "another_wallet" }
          : context === "other_owner"
            ? { ownerAddress: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" }
            : {},
        context === "other_project"
          ? { projectId: "prj_release_choices_production" }
          : context === "other_organization"
            ? { organizationId: "another_organization" }
            : {}
      )
    ).rejects.toThrow("No supported withdrawal route");
    expect(par.buildParRedemptionCancel).not.toHaveBeenCalled();
    expect(par.readParRedemptionRequest).not.toHaveBeenCalled();
    expect(par.quoteParRedemption).not.toHaveBeenCalled();
  });

  it("rejects mismatched strategy assets before preparing a release", async () => {
    await seedPendingRequest();
    await getDb(env).execute(
      "UPDATE earn_vault_withdrawal_requests SET token_mint = 'another_mint'"
    );
    await expect(prepare()).rejects.toThrow("does not match the withdrawal strategy");
    expect(par.buildParRedemptionCancel).not.toHaveBeenCalled();
  });

  it("uses replacement context without rewriting the completed historical request", async () => {
    await seedPendingRequest("redemption_a");
    await getDb(env).execute(
      "UPDATE earn_vault_withdrawal_requests SET status = 'fulfilled', fulfilled_at = sdp_iso_now(), closing_signature = 'fulfilled_a' WHERE id = 'redemption_a'"
    );
    await seedPendingRequest("redemption_b");
    const repository = createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env));
    const readA = () =>
      repository.getById({
        organizationId: tenant.org.id,
        environment: "sandbox",
        withdrawalRequestId: "redemption_a",
      });
    const originalA = await readA();
    const prepared = await prepare();
    expect(prepared.choices[0]?.currentRedemptionRelease?.request.id).toBe("redemption_b");
    expect(prepared.options[0]).toMatchObject({
      id: "release_current_redemption",
      minimum: null,
    });
    expect(prepared.options[0]).not.toHaveProperty("amount");
    expect(await readA()).toEqual(originalA);
    expect(par.buildParRedemptionCancel).toHaveBeenCalledTimes(1);
  });

  it("does not offer release when the provider proves the request is no longer pending", async () => {
    await seedPendingRequest();
    par.buildParRedemptionCancel.mockRejectedValueOnce(
      Object.assign(new Error("No current pending redemption"), { code: "REDEMPTION_REFUSED" })
    );
    await expect(prepare()).rejects.toThrow("No supported withdrawal route");
    expect(par.buildParRedemptionCancel).toHaveBeenCalledTimes(1);
  });

  it("keeps a provider read failure unresolved instead of advertising release", async () => {
    await seedPendingRequest();
    par.buildParRedemptionCancel.mockRejectedValueOnce(new Error("RPC unavailable"));
    await expect(prepare()).rejects.toThrow();
    expect(par.buildParRedemptionCancel).toHaveBeenCalledTimes(1);
    expect(buildQueued).not.toHaveBeenCalled();
  });
});

describe("withdrawal routing decisions over hand-built plans", () => {
  /** Minimal fixtures: the routing rule only reads ids, options and outcomes. */
  const exitRoute = EARN_WITHDRAWAL_ROUTE_BY_ID;
  const option = (id: string): OperationOption => ({ id }) as OperationOption;
  const exitChoice = (id: string): PreparedStrategyWithdrawalChoice => ({
    id,
    kind: "direct",
    option: option(id),
  });
  const exitOf = (routeId: keyof typeof exitRoute, outcome: PlannedWithdrawalExitOutcome) =>
    ({ route: exitRoute[routeId], outcome }) as PlannedWithdrawalExit;
  const handPlan = (
    exits: readonly PlannedWithdrawalExit[],
    {
      recoveries = [],
      deferred = null,
    }: {
      recoveries?: readonly PreparedStrategyWithdrawalChoice[];
      deferred?: StrategyWithdrawalPlan["deferred"];
    } = {}
  ): StrategyWithdrawalPlan => ({ provider: "veda", exits, recoveries, deferred });

  it("prepares the first open exit with the closed ones logged", async () => {
    const log = vi.spyOn(moneyPathEvents, "logEvent");
    const selection = prepared(
      selectStrategyWithdrawal(
        handPlan([
          exitOf("direct", { status: "closed", reason: "Withdrawals are paused" }),
          exitOf("provider_order", { status: "open", choice: exitChoice("provider_order") }),
          exitOf("solver_queue", { status: "open", choice: exitChoice("solver_queue") }),
        ])
      )
    );
    expect(selection.choice.id).toBe("provider_order");
    expect(optionIds(selection)).toEqual(["provider_order", "solver_queue"]);
    expect(log).toHaveBeenCalledWith("info", {
      event: "sdp_api_earn_withdrawal_route_closed",
      provider: "veda",
      route: "direct",
      reason: "Withdrawals are paused",
    });
  });

  it("answers 503 at the unreadable exit, never past it", () => {
    const cause = Object.assign(new Error("Vault state is unreadable"), { code: "VAULT_UNREADABLE" });
    expect(() =>
      selectStrategyWithdrawal(
        handPlan([
          exitOf("direct", { status: "closed", reason: null }),
          exitOf("provider_order", { status: "unreadable", cause }),
          exitOf("solver_queue", { status: "open", choice: exitChoice("solver_queue") }),
        ])
      )
    ).toThrow(expect.objectContaining({ statusCode: 503, code: "PROVIDER_UNAVAILABLE" }));
  });

  it("offers open exits beside the recoveries instead of picking one", () => {
    const recoveries = [exitChoice("recover_expired_escrow:1")];
    const selection = selectStrategyWithdrawal(
      handPlan(
        [exitOf("direct", { status: "closed", reason: "Withdrawals are paused" }), exitOf("solver_queue", { status: "open", choice: exitChoice("solver_queue") })],
        { recoveries }
      )
    );
    expect(selection).toMatchObject({ kind: "choose" });
    expect(optionIds(selection)).toEqual(["solver_queue", "recover_expired_escrow:1"]);
  });

  it("refuses with every route's reason unless a recovery read is deferred", () => {
    const allClosed = [
      exitOf("direct", { status: "closed", reason: "Withdrawals are paused" }),
      exitOf("solver_queue", { status: "closed", reason: "Below the queue minimum" }),
    ];
    expect(() => selectStrategyWithdrawal(handPlan(allClosed))).toThrow(
      "No supported withdrawal route is currently available: Withdrawals are paused; Below the queue minimum"
    );
    // A recovery SDP couldn't confirm outranks the refusal: retryable 503, not a 400.
    const deferred = new StrategyWithdrawalRecoveryDeferredError();
    let caught: unknown = null;
    try {
      selectStrategyWithdrawal(handPlan(allClosed, { deferred }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(deferred);
  });

  it("keeps the menu free of a closed route's option", () => {
    const selection = prepared(
      selectStrategyWithdrawal(
        handPlan([
          exitOf("direct", { status: "open", choice: exitChoice("direct") }),
          exitOf("provider_order", { status: "closed", reason: "Below the redemption minimum" }),
          exitOf("solver_queue", { status: "open", choice: exitChoice("solver_queue") }),
        ])
      )
    );
    expect(optionIds(selection)).toEqual(["direct", "solver_queue"]);
  });
});
