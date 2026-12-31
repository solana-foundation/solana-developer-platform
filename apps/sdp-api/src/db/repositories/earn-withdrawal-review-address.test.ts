import type { Operation } from "@sdp/types/operations";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { runAsMoneyPrincipal } from "@/lib/money-principal";
import { OperationsService } from "@/services/operations.service";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import { createPostgresEarnVaultWithdrawalRequestsRepository } from "./earn-vault-withdrawal-requests.repository";
import { createOperationsRepository, type OperationScope } from "./operations.repository";

/** One wallet has one request address, so its delayed withdrawal reviews compete for it. */

const ORG = "org_withdrawal_review_address";
const USER = "usr_withdrawal_review_address";
const scope: OperationScope = {
  organizationId: ORG,
  projectId: `prj_${ORG}_sandbox`,
  environment: "sandbox",
};
const WALLET = "cwlt_withdrawal_review_address";
const OTHER_WALLET = "cwlt_withdrawal_review_address_other";
const OWNER = "7YfVedaQueueOwner111111111111111111111111111";
const VAULT = "8VfVedaQueueVault111111111111111111111111111";
const TOKEN_MINT = "9VfVedaQueueToken111111111111111111111111111";
const SHARE_MINT = "AVfVedaQueueShare111111111111111111111111111";
const REQUEST_ADDRESS = "ReviewedQueueRequestAddress1111111111111";
const LEASED = "Another queued withdrawal build already reserves this provider nonce";

const operations = () => createOperationsRepository(getDb(env));
const withdrawals = () => createPostgresEarnVaultWithdrawalRequestsRepository(getDb(env));
/** An SDP wallet's position, or the owner's own with `null`. */
const positionOf = (walletId: string | null) => `earn_position_${walletId ?? "owner"}`;

/** Build a delayed withdrawal the way preparation does: live until block 20,000. */
async function build(id: string, walletId: string | null = WALLET, currentBlockHeight = "10000") {
  await withdrawals().createWalletTransaction({
    ...scope,
    id,
    provider: "veda",
    positionId: positionOf(walletId),
    custodyWalletId: walletId,
    action: "request",
    ownerAddress: OWNER,
    vaultAddress: VAULT,
    tokenMint: TOKEN_MINT,
    shareMint: SHARE_MINT,
    requestAddress: REQUEST_ADDRESS,
    shares: "1",
    quotedAssets: "0.99",
    shareDecimals: 6,
    assetDecimals: 6,
    discountBps: 25,
    maturityTimestamp: "1700000060",
    deadlineTimestamp: "1700000120",
    unsignedTransaction: "AQ==",
    lastValidBlockHeight: "20000",
    currentBlockHeight,
    operationOnly: true,
    supersede: operations().supersedeBuildWithin,
  });
}

const reviewed = (buildId: string, kind = "earn.queued_transaction") => ({
  nextAction: { type: "submit" as const },
  terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
  buildRef: { kind, id: buildId },
});

/** Build a withdrawal and save its review. */
async function review(buildId: string, walletId: string | null = WALLET): Promise<Operation> {
  await build(buildId, walletId);
  const { record } = await operations().createOrReplay({
    ...scope,
    source: walletId === null ? { ownerAddress: OWNER } : { walletId },
    intent: {
      kind: "earn.withdraw",
      positionId: positionOf(walletId),
      amount: { kind: "shares", value: "1" },
    },
    principal: { kind: "member", userId: USER },
    requestKey: buildId,
    fingerprint: buildId,
    prepared:
      walletId === null
        ? {
            ...reviewed(buildId),
            nextAction: {
              type: "sign_transaction",
              transaction: "AQ==",
              lastValidBlockHeight: "20000",
              expiresAt: null,
            },
          }
        : reviewed(buildId),
  });
  return record.operation;
}

/** Refresh a review onto a build made for it. */
const refresh = (operation: Operation, buildId: string, kind?: string) =>
  operations().replacePreparedAction(scope, operation.id, operation, reviewed(buildId, kind), {
    kind: "never_dispatched",
  });

async function read(operation: Operation): Promise<Operation> {
  const record = await operations().get(scope, operation.id);
  if (record === null) throw new Error("Missing operation");
  return record.operation;
}

/** The build that holds the wallet's request address, and every build with a reservation. */
async function holders() {
  const db = getDb(env);
  const lease = await db.queryOne<{ lease_token: string }>(
    "SELECT lease_token FROM earn_vault_withdrawal_request_pda_leases WHERE request_address = ?",
    [REQUEST_ADDRESS]
  );
  const reservations = await db.queryMany<{ id: string }>(
    "SELECT id FROM earn_vault_withdrawal_request_reservations ORDER BY id"
  );
  return { lease: lease?.lease_token ?? null, reservations: reservations.map(({ id }) => id) };
}

describe("a delayed withdrawal review's request address", () => {
  beforeAll(async () => {
    await seedTestDatabase(env);
    const db = getDb(env);
    await db.execute(
      "INSERT INTO users (id, email, email_verified, status) VALUES (?, 'review-address@example.com', 1, 'active')",
      [USER]
    );
    await db.execute(
      "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, 'Review address', 'review-address', 'enterprise', 'active')",
      [ORG]
    );
    await seedDefaultProjects(db, { organizationId: ORG, createdBy: USER, members: [] });
    for (const walletId of [WALLET, OTHER_WALLET])
      await seedManagedCustodyWallet(db, {
        ...scope,
        provider: walletId === WALLET ? "privy" : "local",
        id: walletId,
        walletId,
        publicKey: OWNER,
      });
    for (const walletId of [WALLET, OTHER_WALLET, null])
      await db.execute(
        `INSERT INTO earn_positions (id, organization_id, project_id, environment, provider, kind,
           custody_wallet_id, owner_address, vault_address, share_mint, token_mint, label, activated_at)
         VALUES (?, ?, ?, ?, 'veda', 'vault_direct', ?, ?, ?, ?, ?, 'Holding', sdp_iso_now())`,
        [
          positionOf(walletId),
          ...Object.values(scope),
          walletId,
          walletId === null ? OWNER : null,
          VAULT,
          SHARE_MINT,
          TOKEN_MINT,
        ]
      );
  });

  beforeEach(async () => {
    for (const table of [
      "operation_attempts",
      "operations",
      "earn_vault_withdrawal_request_reservations",
      "earn_vault_withdrawal_request_pda_leases",
      "earn_wallet_withdrawal_request_transactions",
    ])
      await getDb(env).execute(`DELETE FROM ${table}`);
  });

  afterAll(async () => {
    await seedTestDatabase(env);
  });

  it("goes to the wallet's newest review, and the replaced one asks for a refresh", async () => {
    const first = await review("build_first");
    const second = await review("build_second");

    expect(await read(first)).toMatchObject({
      status: "prepared",
      nextAction: { type: "refresh" },
      canCancel: true,
      actionId: first.actionId,
      version: first.version,
    });
    expect(await holders()).toEqual({ lease: "build_second", reservations: ["build_second"] });
    // It can't be submitted any more, and a refresh takes the address back.
    const { actionId, version } = first;
    const submit = runAsMoneyPrincipal({ kind: "member", userId: USER }, () =>
      new OperationsService(operations()).claimSubmission(scope, first.id, { actionId, version })
    );
    await expect(submit).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "stale_operation_action" },
    });
    await build("build_first_again");
    const again = await refresh(first, "build_first_again");
    expect(again).toMatchObject({ nextAction: { type: "submit" }, version: first.version + 1 });
    expect((await read(second)).nextAction).toEqual({ type: "refresh" });
    expect((await holders()).lease).toBe("build_first_again");
  });

  it("stays with a review being submitted, and with one accepted before its status moves", async () => {
    const operation = await review("build_submitted");
    const claim = await operations().claimAction(scope, operation.id, operation);
    await expect(build("build_late")).rejects.toThrow(LEASED);

    await operations().requestExecution(scope, claim);
    await operations().release(scope, claim);
    expect(await read(operation)).toMatchObject({
      status: "prepared",
      nextAction: { type: "submit" },
    });
    await expect(build("build_later")).rejects.toThrow(LEASED);
    expect(await holders()).toEqual({
      lease: "build_submitted",
      reservations: ["build_submitted"],
    });
  });

  it.each(["released", "expired"])(
    "leaves nothing to submit after an unaccepted claim was %s",
    async (end) => {
      const operation = await review("build_first");
      const claim = await operations().claimAction(scope, operation.id, operation);
      if (end === "released") await operations().release(scope, claim);
      else
        await getDb(env).execute(
          "UPDATE operations SET claim_until = now() - interval '1 second' WHERE id = ?",
          [operation.id]
        );
      await build("build_second");

      await expect(operations().requestExecution(scope, claim)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await expect(operations().claimAction(scope, operation.id, operation)).rejects.toMatchObject({
        details: { reason: "stale_operation_action" },
      });
      expect((await holders()).lease).toBe("build_second");
    }
  );

  it("goes to exactly one side when a submit and a new review race", async () => {
    let current = await review("build_race_0");
    for (let round = 1; round <= 12; round += 1) {
      const submit = operations()
        .claimAction(scope, current.id, current)
        .then((claim) => operations().requestExecution(scope, claim));
      const [submitted, replaced] = await Promise.allSettled([
        submit,
        build(`build_race_${round}`),
      ]);
      expect([submitted.status, replaced.status].sort()).toEqual(["fulfilled", "rejected"]);
      const winner = submitted.status === "fulfilled" ? round - 1 : round;
      expect((await holders()).lease).toBe(`build_race_${winner}`);
      if (submitted.status === "fulfilled") return;
      current = await refresh(current, `build_race_${round}`);
    }
  });

  it("frees up when its review is cancelled, or refreshed onto a route that doesn't use it", async () => {
    const cancelled = await review("build_cancelled");
    expect(await operations().cancelPreparation(scope, cancelled.id)).toMatchObject({
      status: "cancelled",
    });
    expect(await holders()).toEqual({ lease: null, reservations: [] });

    const switched = await review("build_switched");
    await refresh(switched, "build_direct", "earn.strategy_transaction");
    expect(await holders()).toEqual({ lease: null, reservations: [] });
  });

  it("frees up when a cancel lands between a refresh's build and its review", async () => {
    const operation = await review("build_first");
    await build("build_second");
    await operations().cancelPreparation(scope, operation.id);
    await expect(refresh(operation, "build_second")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await holders()).toEqual({ lease: null, reservations: [] });

    await review("build_third");
    expect((await holders()).lease).toBe("build_third");
  });

  it("frees up when a build that never became a review expires", async () => {
    await build("build_orphaned");
    await expect(build("build_early", WALLET, "20000")).rejects.toThrow(LEASED);
    await build("build_after", WALLET, "20001");
    expect(await holders()).toEqual({ lease: "build_after", reservations: ["build_after"] });
  });

  it("stays with a saved review when the refresh that saved it runs again", async () => {
    const operation = await review("build_first");
    await build("build_second");
    await refresh(operation, "build_second");
    await expect(refresh(operation, "build_second")).rejects.toMatchObject({
      details: { reason: "stale_operation_action" },
    });
    expect(await holders()).toEqual({ lease: "build_second", reservations: ["build_second"] });
  });

  it("can be given up by a superseded review without disturbing its new holder", async () => {
    const first = await review("build_first");
    await review("build_second");
    expect(await operations().cancelPreparation(scope, first.id)).toMatchObject({
      status: "cancelled",
      canCancel: false,
    });
    expect(await holders()).toEqual({ lease: "build_second", reservations: ["build_second"] });
  });

  it.each([
    ["an owner's own", null],
    ["another wallet's", OTHER_WALLET],
  ])("is never taken from %s review", async (_, walletId) => {
    const operation = await review("build_kept", walletId);
    await expect(build("build_refused")).rejects.toThrow(LEASED);
    expect(await read(operation)).toEqual(operation);
    expect(await holders()).toEqual({ lease: "build_kept", reservations: ["build_kept"] });
  });

  it("is never taken by an owner's own review", async () => {
    const operation = await review("build_kept");
    await expect(build("build_refused", null)).rejects.toThrow(LEASED);
    expect(await read(operation)).toEqual(operation);
  });
});
