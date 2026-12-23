import { runInClusterScope } from "@sdp/rpc/scope";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import type { EarnMovementDirection } from "@sdp/types/earn";
import {
  GENESIS_HASH_BY_CLUSTER,
  SPL_TOKEN_PROGRAMS,
  wellKnownMint,
} from "@sdp/types/well-known-tokens";
import { WISDOMTREE_FUNDS } from "@sdp/types/wisdomtree-programs";
import { getBase58Decoder } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { createPostgresEarnMovementsRepository } from "@/db/repositories/earn-movements.repository";
import { insertNetworkFee } from "@/db/repositories/earn-network-fees.repository";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import { getLogger } from "@/runtime/logger";
import { parseJsonRpcRequest } from "@/test/helpers/cluster-rpc";
import { seedEarnAttempt } from "@/test/helpers/earn";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { reconcileEarnProviderOrders } from "./provider-settlement.service";

const ORG = "org_wt_settlement";
const USER = "usr_wt_settlement";
const PROJECT = "prj_wt_settlement_production";
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOURCE = getBase58Decoder().decode(new Uint8Array(64).fill(1));
const DESTINATION = getBase58Decoder().decode(new Uint8Array(64).fill(2));
const INITIAL = getBase58Decoder().decode(new Uint8Array(64).fill(3));
const RECEIPT_MISMATCHES = [
  "recipient",
  "program",
  "balance_index",
  "zero_credit",
  "no_credit",
  "older",
  "same_slot",
] as const;

let sequence = 0;

beforeEach(async () => {
  await seedTestDatabase(env);
  const db = getDb(env);
  await db.batch([
    db
      .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
      .bind(ORG, "WT settlement", "wt-settlement", "enterprise", "active"),
    db
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
      .bind(USER, "wt-settlement@example.com"),
  ]);
  await seedDefaultProjects(db, {
    organizationId: ORG,
    createdBy: USER,
    members: [],
    ids: { sandbox: "prj_wt_settlement_sandbox", production: PROJECT },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function scenario(direction: EarnMovementDirection) {
  const fund = WISDOMTREE_FUNDS[0];
  const usdc = wellKnownMint("USDC", "mainnet-beta");
  if (fund === undefined || usdc === undefined) throw new Error("Expected mainnet fund and USDC");
  const ledger = createPostgresEarnMovementsRepository(getDb(env));
  const purchase = direction === "deposit";
  const builds = createPostgresEarnWalletTransactionsRepository(getDb(env));
  const build = async (buildDirection: EarnMovementDirection, positionId?: string) => {
    return builds.create({
      id: `wt-build-${crypto.randomUUID()}`,
      organizationId: ORG,
      projectId: PROJECT,
      environment: "production",
      provider: "wisdomtree",
      direction: buildDirection,
      ownerAddress: OWNER,
      vaultAddress: fund.mint,
      tokenMint: usdc,
      shareMint: fund.mint,
      label: fund.name,
      positionId,
      denomination: buildDirection === "deposit" ? usdc : fund.mint,
      amountRequested: buildDirection === "deposit" ? "100" : "2.5",
      createsShareAccount: false,
      unsignedTransaction: "AQID",
      lastValidBlockHeight: "100",
    });
  };
  const depositBuild = await build("deposit");
  const deposit = await ledger.createSignedWalletDepositIntent({
    organizationId: ORG,
    projectId: PROJECT,
    environment: "production",
    provider: "wisdomtree",
    vaultAddress: fund.mint,
    ownerAddress: OWNER,
    walletTransactionId: depositBuild.id,
    shareMint: fund.mint,
    tokenMint: usdc,
    label: fund.name,
    requestedAmount: "100",
    signature: purchase ? SOURCE : INITIAL,
    signedTransaction: "AQID",
    lastValidBlockHeight: "100",
    requestId: crypto.randomUUID(),
    idempotencyFingerprint: crypto.randomUUID(),
  });
  let movement = deposit.movement;
  if (!purchase) {
    await ledger.advanceVaultMovement({
      movementId: movement.id,
      organizationId: ORG,
      toStatus: "failed",
      failureReason: "Independent existing holding",
    });
    const withdrawalBuild = await build("withdrawal", deposit.position.id);
    const withdrawal = await ledger.createSignedWalletWithdrawalIntent({
      organizationId: ORG,
      projectId: PROJECT,
      environment: "production",
      provider: "wisdomtree",
      positionId: deposit.position.id,
      vaultAddress: fund.mint,
      ownerAddress: OWNER,
      walletTransactionId: withdrawalBuild.id,
      shareMint: fund.mint,
      requestedShares: "2.5",
      signature: SOURCE,
      signedTransaction: "BAUG",
      lastValidBlockHeight: "100",
      requestId: crypto.randomUUID(),
      idempotencyFingerprint: crypto.randomUUID(),
    });
    movement = withdrawal.movement;
  }
  const observedAt = new Date().toISOString();
  await ledger.advanceVaultMovement({
    movementId: movement.id,
    organizationId: ORG,
    toStatus: "confirmed",
    confirmedAt: observedAt,
  });
  await ledger.recordVaultMovementChainFinalization({
    movementId: movement.id,
    organizationId: ORG,
    observedAt,
  });

  sequence += 1;
  const rpcUrl = `https://wt-settlement-${sequence}.rpc.test`;
  vi.stubEnv("SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL", rpcUrl);
  const corroboratingUrl = `https://wt-second-${sequence}.rpc.test`;
  vi.stubEnv("SOLANA_RPC_HELIUS_MAINNET_API_KEY_URL", corroboratingUrl);
  const tokenMint = purchase ? fund.mint : usdc;
  const tokenProgram = purchase
    ? SPL_TOKEN_PROGRAMS["token-2022"]
    : SPL_TOKEN_PROGRAMS["spl-token"];
  const recipient = await deriveAssociatedTokenAddress(OWNER, tokenMint, tokenProgram);
  const amount = purchase ? "2500000000" : "2490000";
  const decimals = purchase ? fund.decimals : 6;
  let destinationVisible = false;
  let destinationSignature = DESTINATION;
  let destinationAtoms = amount;
  let destinationSlot = 42;
  let balanceAccountIndex = 0;
  let hasRecipient = true;
  let hasProgram = true;
  let sourceVisible = true;
  let ownerVisible = true;
  let balancesVisible = true;
  let creditVisible = true;
  let providerIdentityValid = true;
  let providerAmount = "2.5";
  const rpcReads: string[] = [];
  const calls: { method: string; path: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname });
    if (url.pathname === "/o/token/")
      return Response.json({ access_token: "test-wt-settlement", expires_in: 300 });
    if (url.pathname === `/api/orders/hash/${SOURCE}`)
      return Response.json({
        exchange_code: providerIdentityValid ? fund.exchangeCode : "OTHER",
        token_contract_address: fund.mint,
        blockchain: "Solana",
        trade_type: purchase ? "Purchase" : "Sale",
        order_type: "Primary",
        settlement_currency: "2",
        settlement_currency_name: "USDC",
        settlement_wallet_address: OWNER,
        status: "Settled",
        conversion_order_hash: purchase ? SOURCE : DESTINATION,
        deposit_hash: SOURCE,
        issuer_order_hash: purchase ? DESTINATION : null,
        token_amount: providerAmount,
        net_value: "2.49",
      });
    if ([rpcUrl, corroboratingUrl].includes(url.origin)) {
      const request = parseJsonRpcRequest(init);
      if (request.method === "getGenesisHash")
        return Response.json({
          jsonrpc: "2.0",
          id: request.id,
          result: GENESIS_HASH_BY_CLUSTER["mainnet-beta"],
        });
      if (request.method === "getTransaction" && request.params[0] === SOURCE) {
        rpcReads.push("source");
        return Response.json({
          jsonrpc: "2.0",
          id: request.id,
          result: sourceVisible
            ? {
                slot: 41,
                blockTime: 1_789_999_000,
                transaction: {
                  signatures: [SOURCE],
                  message: {
                    accountKeys: [{ pubkey: OWNER, signer: true, writable: true }],
                    instructions: [],
                    recentBlockhash: OWNER,
                  },
                },
                meta: { err: null, fee: 5000, preBalances: [], postBalances: [] },
              }
            : null,
        });
      }
      if (request.method === "getTransaction") {
        rpcReads.push("destination");
        return Response.json({
          jsonrpc: "2.0",
          id: request.id,
          result: destinationVisible
            ? {
                slot: destinationSlot,
                blockTime: 1790000000,
                transaction: {
                  signatures: [destinationSignature],
                  message: {
                    recentBlockhash: OWNER,
                    accountKeys: [
                      { pubkey: hasRecipient ? recipient : OWNER, signer: false, writable: true },
                    ],
                    instructions: [
                      {
                        programId: hasProgram ? tokenProgram : OWNER,
                        parsed: { type: purchase ? "mintToChecked" : "transfer", info: {} },
                      },
                    ],
                  },
                },
                meta: {
                  err: null,
                  fee: 5000,
                  preBalances: [0],
                  postBalances: [0],
                  preTokenBalances: balancesVisible ? [] : undefined,
                  postTokenBalances: balancesVisible
                    ? creditVisible
                      ? [
                          {
                            accountIndex: balanceAccountIndex,
                            mint: tokenMint,
                            owner: ownerVisible ? OWNER : undefined,
                            uiTokenAmount: {
                              amount: destinationAtoms,
                              decimals,
                              uiAmount: null,
                              uiAmountString: purchase ? "2.5" : "2.49",
                            },
                          },
                        ]
                      : []
                    : undefined,
                  innerInstructions: [],
                },
              }
            : null,
        });
      }
    }
    throw new Error(`Unexpected settlement request ${method} ${url.pathname}`);
  });
  const runtimeEnv = {
    ...env,
    WISDOMTREE_API_KEY: JSON.stringify({
      clientId: "wt-settlement-test",
      clientSecret: "test-only",
      username: `reader-${sequence}`,
      password: "test-only",
    }),
  };
  const poll = () =>
    runInClusterScope({ projectId: null, environment: "production" }, () =>
      reconcileEarnProviderOrders(runtimeEnv)
    );
  const read = () => ledger.getMovementById({ organizationId: ORG, movementId: movement.id });
  const allowRetry = () =>
    getDb(env)
      .prepare("UPDATE earn_movements SET reconciliation_attempted_at = NULL WHERE id = ?")
      .bind(movement.id)
      .run();
  return {
    poll,
    read,
    allowRetry,
    calls,
    rpcReads,
    invalidate: (mode: (typeof RECEIPT_MISMATCHES)[number]) => {
      destinationVisible = true;
      if (mode === "recipient") hasRecipient = false;
      if (mode === "program") hasProgram = false;
      if (mode === "balance_index") balanceAccountIndex = 1;
      if (mode === "zero_credit") destinationAtoms = "0";
      if (mode === "no_credit") creditVisible = false;
      if (mode === "older") destinationSlot = 40;
      if (mode === "same_slot") destinationSlot = 41;
    },
    withoutBalances: () => {
      destinationVisible = true;
      balancesVisible = false;
    },
    restoreBalances: () => {
      balancesVisible = true;
    },
    providerIdentity: (valid: boolean) => {
      providerIdentityValid = valid;
    },
    providerOutput: (amount: string) => {
      providerAmount = amount;
    },
    hideSource: () => {
      sourceVisible = false;
    },
    showSource: () => {
      sourceVisible = true;
    },
    deliverWithoutOwner: () => {
      destinationVisible = true;
      ownerVisible = false;
    },
    deliver: (signature = DESTINATION) => {
      destinationVisible = true;
      destinationSignature = signature;
      ownerVisible = true;
    },
    deliverAggregate: () => {
      destinationVisible = true;
      destinationAtoms = (BigInt(amount) * 2n).toString();
    },
  };
}

describe("WisdomTree through shared provider reconciliation", () => {
  it.each(RECEIPT_MISMATCHES)(
    "holds an immutable %s mismatch and stops provider and RPC reads",
    async (mode) => {
      const flow = await scenario("deposit");
      flow.invalidate(mode);
      await flow.poll();
      expect(await flow.read()).toMatchObject({
        status: "confirmed",
        settled_at: null,
        provider_data: { providerSettlementHold: { reason: "identity_mismatch" } },
      });
      const calls = flow.calls.length;
      await flow.allowRetry();
      await flow.poll();
      expect(flow.calls).toHaveLength(calls);
      expect(flow.rpcReads).toEqual(["destination", "destination", "source", "source"]);
    }
  );
  it("retries missing RPC balance owners and settles once ownership is observable", async () => {
    const flow = await scenario("deposit");
    flow.deliverWithoutOwner();
    await flow.poll();
    expect(await flow.read()).toMatchObject({ status: "confirmed", settled_at: null });
    expect((await flow.read())?.provider_data.providerSettlementHold).toBeUndefined();
    await flow.allowRetry();
    flow.deliver();
    await flow.poll();
    expect(await flow.read()).toMatchObject({ status: "finalized", shares_out: "2.5" });
  });
  it("retries a rejected destination signature without settling or holding the order", async () => {
    const flow = await scenario("deposit");
    flow.deliver(INITIAL);
    await expect(flow.poll()).rejects.toThrow("Earn provider settlement reconciliation failed");
    expect(flow.rpcReads).toEqual(["destination", "destination"]);
    expect(await flow.read()).toMatchObject({ status: "confirmed", settled_at: null });
    expect((await flow.read())?.provider_data.providerSettlementHold).toBeUndefined();
    await flow.allowRetry();
    flow.deliver();
    await flow.poll();
    expect(await flow.read()).toMatchObject({ status: "finalized", shares_out: "2.5" });
  });
  it("dates the order's fee from the source read that orders the two legs", async () => {
    const flow = await scenario("deposit");
    const db = getDb(env);
    const movement = required(await flow.read());
    const attemptId = required(movement.request_id);
    const build = await db.queryOne<{ id: string }>(
      "SELECT id FROM earn_wallet_transactions WHERE movement_id = ?",
      [movement.id]
    );
    await seedEarnAttempt(db, {
      organizationId: ORG,
      projectId: PROJECT,
      environment: "production",
      id: attemptId,
      buildRef: { kind: "earn.strategy_transaction", id: required(build).id },
    });
    await insertNetworkFee(db, {
      attemptId,
      organizationId: ORG,
      lamports: "5000",
      feePayer: OWNER,
      blockTime: null,
    });
    flow.deliver();
    await flow.poll();
    expect(await flow.read()).toMatchObject({ status: "finalized" });
    expect(
      await db.queryMany(
        "SELECT attempt_id, lamports, landed_at FROM operation_attempt_network_fees"
      )
    ).toEqual([{ attempt_id: attemptId, lamports: 5_000, landed_at: new Date(1_789_999_000_000) }]);
  });
  it("keeps unavailable source history pending and settles once it is visible", async () => {
    const flow = await scenario("deposit");
    flow.deliver();
    flow.hideSource();
    const warn = vi.spyOn(getLogger(), "warn");
    await flow.poll();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "source_status_missing", movementId: expect.any(String) }),
      expect.any(String)
    );
    expect(await flow.read()).toMatchObject({ status: "confirmed", settled_at: null });
    expect((await flow.read())?.provider_data.providerSettlementHold).toBeUndefined();
    await flow.allowRetry();
    flow.showSource();
    await flow.poll();
    expect(await flow.read()).toMatchObject({ status: "finalized" });
  });

  it("retries missing RPC token metadata without holding a complete empty receipt", async () => {
    const flow = await scenario("deposit");
    flow.withoutBalances();
    await flow.poll();
    expect((await flow.read())?.provider_data.providerSettlementHold).toBeUndefined();
    await flow.allowRetry();
    flow.restoreBalances();
    await flow.poll();
    expect(await flow.read()).toMatchObject({ status: "finalized" });
  });
  it.each(["identity", "amount"])(
    "retries a corrected provider %s report without operator release",
    async (field) => {
      const flow = await scenario("deposit");
      flow.deliver();
      if (field === "identity") flow.providerIdentity(false);
      else flow.providerOutput("3");
      await flow.poll();
      expect((await flow.read())?.provider_data.providerSettlementHold).toBeUndefined();
      expect(await flow.read()).toMatchObject({ status: "confirmed", settled_at: null });
      await flow.allowRetry();
      flow.providerIdentity(true);
      flow.providerOutput("2.5");
      await flow.poll();
      expect(await flow.read()).toMatchObject({ status: "finalized", shares_out: "2.5" });
    }
  );

  it("keeps a combined credit pending instead of attributing it to one order", async () => {
    const flow = await scenario("deposit");
    flow.deliverAggregate();
    await flow.poll();
    expect(await flow.read()).toMatchObject({ status: "confirmed", settled_at: null });
  });

  it.each(["deposit", "withdrawal"] as const)(
    "keeps a finalized %s pending until its exact destination delivery is visible",
    async (direction) => {
      const flow = await scenario(direction);
      await flow.poll();
      expect(await flow.read()).toMatchObject({ status: "confirmed", settled_at: null });
      await flow.allowRetry();
      flow.deliver();
      await flow.poll();
      const settled = await flow.read();
      expect(settled).toMatchObject({ status: "finalized" });
      expect(settled?.settled_at).not.toBeNull();
      if (direction === "deposit") expect(settled?.shares_out).toBe("2.5");
      else expect(settled?.token_amount_settled).toBe("2.49");
      const observations = flow.calls.filter((call) => call.path.startsWith("/api/orders/"));
      expect(observations).toEqual([
        { method: "GET", path: `/api/orders/hash/${SOURCE}` },
        { method: "GET", path: `/api/orders/hash/${SOURCE}` },
      ]);
      expect(flow.rpcReads).toEqual([
        "destination",
        "destination",
        "destination",
        "destination",
        "source",
        "source",
      ]);
      await flow.poll();
      expect(flow.calls.filter((call) => call.path.startsWith("/api/orders/"))).toHaveLength(2);
      expect(flow.calls.filter((call) => call.method === "POST" && call.path !== "/")).toEqual([
        { method: "POST", path: "/o/token/" },
      ]);
    }
  );
});
