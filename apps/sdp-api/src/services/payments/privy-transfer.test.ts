import { runInClusterScope } from "@sdp/rpc/scope";
import { SDP_RAMP_PROVIDER_MATURITY } from "@sdp/types/release-channels";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "@/app";
import { getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { reconcilePendingProposals } from "@/services/jobs/reconcile-pending-proposals";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { seedCustodyAdmin } from "@/test/helpers/custody-admin";
import { seedTestPrivyConnection } from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { fireblocksByokEnv } from "@/test/helpers/fireblocks-byok";
import { fromProvider } from "@/test/helpers/safe-proxy";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import * as proposals from "./fireblocks-transfer";

afterEach(() => vi.restoreAllMocks());
it.each([
  "executed",
  "rejected",
  "unclaimed-viewer",
  "unclaimed-worker",
  "lost-response",
  "unknown",
])("recovers a Privy transfer without a duplicate submission (%s)", async (outcome) => {
  const testEnv = fireblocksByokEnv();
  await seedTestDatabase(env);
  await clearKVStores(env);
  const organizationId = "org_privy_approval",
    projectId = "prj_privy_approval",
    userId = "usr_privy_approval";
  const token = await seedCustodyAdmin(testEnv, {
    organizationId,
    projectId,
    userId,
    tier: "enterprise",
  });
  const db = getDb(env);
  const connectionId = "cconn_privy_approval";
  await seedTestPrivyConnection(db, {
    organizationId,
    projectId,
    connectionId,
    credentialId: "pcred_approval",
    createdBy: userId,
    providerAccountFingerprint: "sha256:approval",
    wallets: [{ id: "cwlt_initial", walletId: "privy_first" }],
    defaultCustodyWalletId: "cwlt_initial",
    lastCheckStatus: "success",
  });
  const app = createApp({ rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY });
  async function request(path: string, body?: Record<string, string>, key = "test-privy") {
    const response = await app.request(
      path,
      {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Project-ID": projectId,
          "Content-Type": "application/json",
          ...(body && { "Idempotency-Key": key }),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
      testEnv
    );
    const result = await response.json();
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result.data;
  }
  const destination = TEST_SOLANA_ADDRESSES.wallet2;
  const source = TEST_SOLANA_ADDRESSES.wallet1;
  let status = "pending";
  let submissions = 0;
  let reference = "";
  const intent = () => ({
    intent_id: "intent1",
    intent_type: "TRANSFER",
    resource_id: "review",
    status,
    request_details: {
      method: "POST",
      body: {
        reference_id: reference,
        source: { chain: "solana_devnet", asset: "sol" },
        destination: { address: destination },
        amount: "0.01",
      },
    },
  });
  let pages = 0;
  const signature = "1".repeat(64);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/v1/wallets") && init?.method === "POST") {
      const sent = z
        .object({ external_id: z.string(), owner_id: z.literal("reviewers") })
        .parse(JSON.parse(String(init.body)));
      return fromProvider({
        ...sent,
        id: "review",
        chain_type: "solana",
        address: source,
        additional_signers: [],
      });
    }
    if (path.endsWith("/v1/intents/wallets/review/transfer")) {
      submissions++;
      const sent = z
        .object({
          reference_id: z.string(),
          sdp_owner_id: z.literal("reviewers"),
          sdp_address: z.literal(source),
        })
        .parse(JSON.parse(String(init?.body)));
      reference = sent.reference_id;
      if (outcome === "lost-response" || outcome === "unknown")
        throw new TypeError("Response lost");
      return fromProvider(intent());
    }
    if (path.endsWith("/v1/intents")) {
      pages++;
      if (outcome === "lost-response" && pages === 6) return fromProvider({ data: [intent()] });
      if (outcome === "lost-response")
        return fromProvider({ data: [], next_cursor: String(pages) });
      return fromProvider({ data: [] });
    }
    if (path.endsWith("/v1/intents/intent1")) return fromProvider(intent());
    if (path.endsWith("/v1/actions"))
      return fromProvider({
        actions: [
          {
            type: "transfer",
            reference_id: reference,
            wallet_id: "review",
            source_chain: "solana_devnet",
            source_asset: "sol",
            source_amount: "0.01",
            destination_amount: "0.01",
            destination_address: destination,
            status: "succeeded",
            steps: [
              {
                type: "svm_transaction",
                caip2: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
                status: "confirmed",
                transaction_signature: signature,
              },
            ],
          },
        ],
      });
    throw new Error(`Unexpected path ${path}`);
  });
  const setup = {
    connectionId,
    signingMode: "approval_required",
    privyOwnerId: "reviewers",
    purpose: "transfer",
  };
  const { wallet } = await request("/v1/wallets", setup, "test-wallet");
  expect(wallet.signingMode).toBe("approval_required");
  expect(wallet).not.toHaveProperty("providerPolicy");
  expect((await request("/v1/wallets", setup, "test-wallet")).wallet.id).toBe(wallet.id);
  await db.execute(
    `INSERT INTO counterparties (id,organization_id,project_id,entity_type,display_name,provider_data,status,created_by)
      VALUES ('cpty_approval',?,?, 'individual','Recipient','{}','active',?)`,
    [organizationId, projectId, userId]
  );
  await db.execute(
    `INSERT INTO counterparty_accounts (id,organization_id,project_id,counterparty_id,account_kind,label,details,provider_account_data,status,created_at,updated_at)
      VALUES ('acct_approval',?,?,'cpty_approval','crypto_wallet','Destination',?,'{}','active',NOW(),NOW())`,
    [organizationId, projectId, JSON.stringify({ network: "solana", address: destination })]
  );
  const recurring = await app.request(
    "/v1/payments/recurring-payments",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Project-ID": projectId,
        "Content-Type": "application/json",
        "Idempotency-Key": "test-schedule",
      },
      body: JSON.stringify({
        sourceCustodyWalletId: wallet.id,
        counterpartyId: "cpty_approval",
        counterpartyAccountId: "acct_approval",
        token: "USDC",
        amount: "1",
        periodHours: 24,
      }),
    },
    testEnv
  );
  const refused = await recurring.json();
  expect(recurring.status, JSON.stringify(refused)).toBe(409);
  expect(refused).toMatchObject({
    error: { message: expect.stringContaining("requires approval") },
  });
  expect(submissions).toBe(0);
  const payment = { sourceCustodyWalletId: wallet.id, destination, token: "SOL", amount: "0.01" };
  const path = "/v1/payments/transfers/execute";
  if (outcome === "unclaimed-viewer" || outcome === "unclaimed-worker") {
    // Stop at the durable payment insert, before the submitter claims it.
    vi.spyOn(proposals, "submitProposedTransfer").mockImplementationOnce(
      async (_ledger, row) => row
    );
    const { transfer } = await request(path, payment);
    const detail = `/v1/payments/transfers/${transfer.id}`;
    expect((await request(detail)).transfer).toMatchObject({
      status: "processing",
      privy: { status: "unsent", intentId: null },
    });
    await db.execute("UPDATE payment_transfers SET created_at = ? WHERE id = ?", [
      new Date(Date.now() - 180_000).toISOString(),
      transfer.id,
    ]);
    if (outcome === "unclaimed-worker") {
      await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
        runWithSystemDatabaseIdentity("cron:reconcile-custody-proposals", () =>
          reconcilePendingProposals(testEnv)
        )
      );
    } else {
      await request(detail);
    }
    expect(
      await db.queryOne(
        "SELECT provider_phase FROM custody_proposals WHERE payment_transfer_id=?",
        [transfer.id]
      )
    ).toMatchObject({ provider_phase: "not_sent" });
    expect((await request(detail)).transfer).toMatchObject({
      status: "failed",
      signature: null,
      privy: { status: "not_sent", intentId: null },
    });
    expect(submissions).toBe(0);
    expect(pages).toBe(0);
    return;
  }
  const { transfer } = await request(path, payment);
  if (outcome === "unknown") {
    // Crossing the grace after the submission claim is not proof that nothing moved.
    await db.execute("UPDATE payment_transfers SET created_at = ? WHERE id = ?", [
      new Date(Date.now() - 180_000).toISOString(),
      transfer.id,
    ]);
    const result = await request(`/v1/payments/transfers/${transfer.id}`);
    expect(result.transfer).toMatchObject({
      status: "processing",
      privy: { status: "submitting", intentId: null },
    });
    expect((await request(path, payment)).transfer.id).toBe(transfer.id);
    expect(pages).toBe(1);
    expect(submissions).toBe(1);
    return;
  }
  if (outcome === "lost-response") {
    expect(transfer).toMatchObject({
      status: "processing",
      privy: { status: "submitting", intentId: null },
    });
    const result = await request(`/v1/payments/transfers/${transfer.id}`);
    expect(result.transfer.privy).toMatchObject({ intentId: "intent1", status: "pending" });
    expect(pages).toBe(6);
    expect(submissions).toBe(1);
    return;
  }
  expect(transfer).toMatchObject({
    status: "processing",
    privy: { intentId: "intent1", status: "pending" },
  });
  expect((await request(path, payment)).transfer.id).toBe(transfer.id);
  expect(reference).toBe(transfer.id);
  status = outcome;
  await db.execute("UPDATE custody_proposals SET last_polled_at=NULL WHERE payment_transfer_id=?", [
    reference,
  ]);
  const settled = await request(`/v1/payments/transfers/${reference}`);
  expect(settled.transfer).toMatchObject(
    outcome === "executed"
      ? { signature, status: "confirmed" }
      : { signature: null, status: "failed", privy: { status: "rejected" } }
  );
  expect(submissions).toBe(1);
});
