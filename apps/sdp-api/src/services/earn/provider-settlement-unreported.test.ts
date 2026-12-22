import { resetWisdomTreeTokenCache } from "@sdp/earn/providers/wisdomtree/connect";
import { runInClusterScope } from "@sdp/rpc/scope";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import type { EarnMovementDirection } from "@sdp/types/earn";
import { providerReportStatusFromData } from "@sdp/types/earn-provider-orders";
import { SPL_TOKEN_PROGRAMS, wellKnownMint } from "@sdp/types/well-known-tokens";
import { WISDOMTREE_FUNDS } from "@sdp/types/wisdomtree-programs";
import { getBase58Decoder } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { createPostgresEarnMovementsRepository } from "@/db/repositories/earn-movements.repository";
import { createPostgresEarnWalletTransactionsRepository } from "@/db/repositories/earn-wallet-transactions.repository";
import { getLogger } from "@/runtime/logger";
import {
  enableCorroboratingTestRpc,
  installClusterRpcResponder,
  type JsonRpcResult,
} from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import { reconcileEarnProviderOrders } from "./provider-settlement.service";

const ORG = "org_wt_unreported";
const USER = "usr_wt_unreported";
const PROJECT = "prj_wt_unreported_production";
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const CONNECT = "https://api.wisdomtreeconnect.com";
const FUND = WISDOMTREE_FUNDS[0];
const USDC = mainnetUsdc();

const signatureOf = (byte: number) => getBase58Decoder().decode(new Uint8Array(64).fill(byte));
const SOURCE = signatureOf(1);
const DELIVERY = signatureOf(2);
const SECOND_SOURCE = signatureOf(3);
const SECOND_DELIVERY = signatureOf(4);
/** A credit to the same wallet that no SDP order paid for. */
const UNRELATED = signatureOf(5);
const SETUP = signatureOf(6);

/** What each direction delivers to the owner, and through which token program. */
const DELIVERED = {
  deposit: { mint: FUND.mint, decimals: FUND.decimals, program: SPL_TOKEN_PROGRAMS["token-2022"] },
  withdrawal: { mint: USDC, decimals: 6, program: SPL_TOKEN_PROGRAMS["spl-token"] },
} as const;

function mainnetUsdc(): string {
  const mint = wellKnownMint("USDC", "mainnet-beta");
  if (mint === undefined) throw new Error("Expected mainnet USDC");
  return mint;
}

const rpc = installClusterRpcResponder();
/** Connect's answer per source hash. A hash without one is a 404, as for another tenant's order. */
const orders = new Map<string, { status: number; body: Record<string, string | null> }>();
const orderReads: string[] = [];
const receipts = new Map<string, JsonRpcResult>();

beforeEach(async () => {
  resetWisdomTreeTokenCache();
  orders.clear();
  receipts.clear();
  orderReads.length = 0;
  enableCorroboratingTestRpc();
  rpc.respond("getTransaction", ({ params }) => ({
    result: receipts.get(String(params[0])) ?? null,
  }));
  const solana = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== CONNECT) return solana(input, init);
    if (url.pathname === "/o/token/")
      return Response.json({ access_token: "test-only", expires_in: 300 });
    orderReads.push(`${init?.method} ${url.pathname}`);
    const answer = orders.get(url.pathname.replace("/api/orders/hash/", ""));
    return Response.json(answer?.body ?? { message: "No matching order" }, {
      status: answer?.status ?? 404,
    });
  };

  await seedTestDatabase(env);
  const db = getDb(env);
  await db.batch([
    db
      .prepare("INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, ?, ?)")
      .bind(ORG, "WT unreported", "wt-unreported", "enterprise", "active"),
    db
      .prepare("INSERT INTO users (id, email, email_verified, status) VALUES (?, ?, 1, 'active')")
      .bind(USER, "wt-unreported@example.com"),
  ]);
  await seedDefaultProjects(db, {
    organizationId: ORG,
    createdBy: USER,
    members: [],
    ids: { sandbox: "prj_wt_unreported_sandbox", production: PROJECT },
  });
});

afterEach(() => vi.restoreAllMocks());

/** An order whose source transaction is final and whose delivery SDP has not seen. */
async function openOrder(direction: EarnMovementDirection, source = SOURCE) {
  const ledger = createPostgresEarnMovementsRepository(getDb(env));
  const builds = createPostgresEarnWalletTransactionsRepository(getDb(env));
  const scope = {
    organizationId: ORG,
    projectId: PROJECT,
    environment: "production" as const,
    provider: "wisdomtree",
    vaultAddress: FUND.mint,
    ownerAddress: OWNER,
    shareMint: FUND.mint,
  };
  const signed = async (kind: EarnMovementDirection, signature: string, positionId?: string) => {
    const build = await builds.create({
      ...scope,
      id: `wt-build-${crypto.randomUUID()}`,
      direction: kind,
      tokenMint: USDC,
      label: FUND.name,
      positionId,
      denomination: kind === "deposit" ? USDC : FUND.mint,
      amountRequested: "100",
      createsShareAccount: false,
      unsignedTransaction: "AQID",
      lastValidBlockHeight: "100",
    });
    return {
      ...scope,
      walletTransactionId: build.id,
      signature,
      signedTransaction: "AQID",
      lastValidBlockHeight: "100",
      requestId: crypto.randomUUID(),
      idempotencyFingerprint: crypto.randomUUID(),
    };
  };
  const deposit = await ledger.createSignedWalletDepositIntent({
    ...(await signed("deposit", direction === "deposit" ? source : SETUP)),
    tokenMint: USDC,
    label: FUND.name,
    requestedAmount: "100",
  });
  let { movement } = deposit;
  if (direction === "withdrawal") {
    await ledger.advanceVaultMovement({
      movementId: movement.id,
      organizationId: ORG,
      toStatus: "failed",
      failureReason: "Independent existing holding",
    });
    ({ movement } = await ledger.createSignedWalletWithdrawalIntent({
      ...(await signed("withdrawal", source, deposit.position.id)),
      positionId: deposit.position.id,
      requestedShares: "100",
    }));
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
  receipts.set(source, {
    slot: 41,
    transaction: {
      signatures: [source],
      message: { accountKeys: [], instructions: [], recentBlockhash: OWNER },
    },
    meta: { err: null, fee: 5000, preBalances: [], postBalances: [] },
  });

  const setTime = (column: string, age: string) =>
    getDb(env)
      .prepare(
        `UPDATE earn_movements SET ${column} = sdp_format_timestamp(now() - ?::interval) WHERE id = ?`
      )
      .bind(age, movement.id)
      .run();
  const read = async () => {
    const row = await ledger.getMovementById({ organizationId: ORG, movementId: movement.id });
    if (row === null) throw new Error("Expected the order's movement");
    return row;
  };
  return {
    read,
    report: async () => providerReportStatusFromData((await read()).provider_data),
    /** Poll once with the source final for `age`, and the last check long enough ago to be due. */
    pollAfter: async (age: string) => {
      await setTime("chain_finalized_at", age);
      await setTime("reconciliation_attempted_at", "2 hours");
      await poll();
    },
    pollWithLastCheck: async (age: string) => {
      await setTime("reconciliation_attempted_at", age);
      await poll();
    },
  };
}

function poll() {
  const runtime = {
    ...env,
    WISDOMTREE_API_KEY: JSON.stringify({
      clientId: "wt-unreported-test",
      clientSecret: "test-only",
      username: "reader",
      password: "test-only",
    }),
  };
  return runInClusterScope({ projectId: null, environment: "production" }, () =>
    reconcileEarnProviderOrders(runtime)
  );
}

/** A finalized transaction crediting whole tokens to the owner. */
async function credit(
  direction: EarnMovementDirection,
  signature: string,
  tokens: number,
  instruction = direction === "deposit" ? "mintToChecked" : "transferChecked"
) {
  const { mint, decimals, program } = DELIVERED[direction];
  receipts.set(signature, {
    slot: 42,
    transaction: {
      signatures: [signature],
      message: {
        recentBlockhash: OWNER,
        accountKeys: [
          {
            pubkey: await deriveAssociatedTokenAddress(OWNER, mint, program),
            signer: false,
            writable: true,
          },
        ],
        instructions: [{ programId: program, parsed: { type: instruction, info: {} } }],
      },
    },
    meta: {
      err: null,
      fee: 5000,
      preBalances: [0],
      postBalances: [0],
      preTokenBalances: [],
      postTokenBalances: [
        {
          accountIndex: 0,
          mint,
          owner: OWNER,
          uiTokenAmount: {
            amount: `${tokens}${"0".repeat(decimals)}`,
            decimals,
            uiAmount: null,
            uiAmountString: String(tokens),
          },
        },
      ],
      innerInstructions: [],
    },
  });
}

/** Connect's own view of an order for 100 USDC or 100 shares. */
function reported(
  direction: EarnMovementDirection,
  source: string,
  delivery: string,
  status = "Settled"
) {
  const purchase = direction === "deposit";
  return {
    status: 200,
    body: {
      exchange_code: FUND.exchangeCode,
      token_contract_address: FUND.mint,
      blockchain: "Solana",
      trade_type: purchase ? "Purchase" : "Sale",
      order_type: "Primary",
      settlement_currency: "2",
      settlement_currency_name: "USDC",
      settlement_wallet_address: OWNER,
      status,
      conversion_order_hash: purchase ? source : delivery,
      deposit_hash: source,
      issuer_order_hash: purchase ? delivery : null,
      token_amount: "100",
      net_value: "100",
    },
  };
}

/** Transactions read from Solana; each is corroborated by two nodes. */
const solanaReads = () =>
  rpc.requests.filter(({ method }) => method !== "getGenesisHash").map(({ params }) => params[0]);

const OPEN = {
  status: "confirmed",
  settled_at: null,
  shares_out: null,
  token_amount_settled: null,
};

describe("an order the provider does not report", () => {
  // Each order is for 100; `delivered` is what its own delivery credits.
  it.each([
    {
      onChain: "one delivery covering two orders",
      direction: "deposit",
      delivered: 200,
      unrelated: null,
    },
    {
      onChain: "an amount that does not fit the price",
      direction: "deposit",
      delivered: 97,
      unrelated: null,
    },
    {
      onChain: "a purchase made outside SDP",
      direction: "deposit",
      delivered: 100,
      unrelated: "mintToChecked",
    },
    {
      onChain: "a transfer from another holder",
      direction: "deposit",
      delivered: 100,
      unrelated: "transferChecked",
    },
    {
      onChain: "an unrelated USDC payment",
      direction: "withdrawal",
      delivered: 100,
      unrelated: "transferChecked",
    },
  ] as const)(
    "never settles a $direction from $onChain, and lets the order decide once it is reported",
    async ({ direction, delivered, unrelated }) => {
      const order = await openOrder(direction);
      await credit(direction, DELIVERY, delivered);
      if (unrelated !== null) await credit(direction, UNRELATED, 100, unrelated);

      await order.pollAfter("1 hour");
      expect(await order.read()).toMatchObject(OPEN);
      expect(await order.report()).toBe("expected");
      await order.pollAfter("25 hours");
      expect(await order.read()).toMatchObject(OPEN);
      expect(await order.report()).toBe("unreported");
      expect(solanaReads()).toEqual([]);

      orders.set(SOURCE, reported(direction, SOURCE, DELIVERY));
      await order.pollAfter("26 hours");
      expect(await order.report()).toBe("expected");
      expect(solanaReads()).toEqual([DELIVERY, DELIVERY, SOURCE, SOURCE]);
      expect(await order.read()).toMatchObject(
        delivered === 100
          ? {
              status: "finalized",
              provider_data: {
                providerSettlement: { destinationSignature: DELIVERY, amount: "100" },
              },
            }
          : OPEN
      );
    }
  );

  it("settles one wallet's two open deposits each from its own order, never both from one receipt", async () => {
    const first = await openOrder("deposit");
    const second = await openOrder("deposit", SECOND_SOURCE);
    await credit("deposit", DELIVERY, 100);
    await credit("deposit", SECOND_DELIVERY, 100);

    await poll();
    expect([await first.read(), await second.read()]).toMatchObject([OPEN, OPEN]);
    expect(solanaReads()).toEqual([]);

    orders.set(SOURCE, reported("deposit", SOURCE, DELIVERY));
    await first.pollAfter("25 hours");
    expect(await first.read()).toMatchObject({ status: "finalized", shares_out: "100" });
    await second.pollAfter("25 hours");
    expect(await second.read()).toMatchObject(OPEN);
    expect(await second.report()).toBe("unreported");

    orders.set(SECOND_SOURCE, reported("deposit", SECOND_SOURCE, DELIVERY));
    await expect(second.pollAfter("26 hours")).rejects.toThrow(
      "Earn provider settlement reconciliation failed"
    );
    expect(await second.read()).toMatchObject(OPEN);

    orders.set(SECOND_SOURCE, reported("deposit", SECOND_SOURCE, SECOND_DELIVERY));
    await second.pollAfter("27 hours");
    expect(await second.read()).toMatchObject({
      status: "finalized",
      provider_data: { providerSettlement: { destinationSignature: SECOND_DELIVERY } },
    });
  });

  it.each(["deposit", "withdrawal"] as const)(
    "marks a %s only after a day, then checks it hourly with one provider request",
    async (direction) => {
      const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => undefined);
      const marksLogged = () =>
        warn.mock.calls.filter((call) =>
          JSON.stringify(call).includes("earn_provider_order_unreported")
        );
      const order = await openOrder(direction);
      await order.pollAfter("23 hours 58 minutes");
      expect(await order.report()).toBe("expected");
      expect(marksLogged()).toEqual([]);

      await order.pollAfter("24 hours 1 minute");
      const marked = await order.read();
      expect(await order.report()).toBe("unreported");
      expect(marksLogged()).toHaveLength(1);

      orderReads.length = 0;
      await order.pollWithLastCheck("55 minutes");
      expect(orderReads).toEqual([]);
      await order.pollWithLastCheck("61 minutes");
      expect(orderReads).toEqual([`GET /api/orders/hash/${SOURCE}`]);
      expect(solanaReads()).toEqual([]);
      // The first mark stands: later checks write and log nothing new.
      expect(await order.read()).toMatchObject({
        updated_at: marked.updated_at,
        provider_data: marked.provider_data,
      });
      expect(marksLogged()).toHaveLength(1);
    }
  );

  it("never marks an order SDP is refused, so lost access stays overdue", async () => {
    const order = await openOrder("deposit");
    orders.set(SOURCE, { status: 403, body: { message: "Not allowed for this user" } });
    await order.pollAfter("25 hours");
    expect(orderReads).toEqual([`GET /api/orders/hash/${SOURCE}`]);
    expect(await order.report()).toBe("expected");
    expect(await order.read()).toMatchObject(OPEN);
  });

  it.each([
    { answer: "a refused read", reply: { status: 403, body: {} } },
    {
      answer: "an order in progress",
      reply: reported("deposit", SOURCE, DELIVERY, "Order Received"),
    },
    { answer: "a failed order", reply: reported("deposit", SOURCE, DELIVERY, "Failed") },
  ])("drops the mark on $answer and goes back to checking every minute", async ({ reply }) => {
    const order = await openOrder("deposit");
    await order.pollAfter("25 hours");
    expect(await order.report()).toBe("unreported");

    orders.set(SOURCE, reply);
    await order.pollWithLastCheck("61 minutes");
    expect(await order.report()).toBe("expected");
    expect(await order.read()).toMatchObject(OPEN);
    orderReads.length = 0;
    await order.pollWithLastCheck("61 seconds");
    expect(orderReads).toHaveLength(1);
  });

  it("keeps the mark through a provider outage", async () => {
    const order = await openOrder("deposit");
    await order.pollAfter("25 hours");
    orders.set(SOURCE, { status: 500, body: {} });
    await expect(order.pollWithLastCheck("61 minutes")).rejects.toThrow(
      "Earn provider settlement reconciliation failed"
    );
    expect(await order.report()).toBe("unreported");
    expect(await order.read()).toMatchObject(OPEN);
  });
});
