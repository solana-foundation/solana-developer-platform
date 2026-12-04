import { SOL_MINT, SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
import { createSigningService } from "@/services/custody/signing.service";
import { CustodyConfigStore } from "@/services/stores/custody-config.store";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { env } from "@/test/helpers/env";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";

const ORGANIZATION_ID = "org_custody_config_store";
const PROJECT_ID = "prj_custody_config_store";
const OTHER_PROJECT_ID = "prj_custody_config_store_other";
const USER_ID = "usr_custody_config_store";
const CUSTODY_WALLET_ID = "cwlt_custody_config_store";
const PROVIDER_WALLET_ID = "privy_custody_config_store";
const PUBLIC_KEY = syntheticAddress(1);
const PRIVY_SCOPE = {
  organizationId: ORGANIZATION_ID,
  projectId: PROJECT_ID,
  provider: "privy",
} as const;

describe("CustodyConfigStore project scope", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    await seedScope();
  });

  // HOO-2099: several active records can hold one key; Rings signs with the
  // record its wallet links to, the one the route checked the caller's scope on.
  it("prefers a named record, then the Rings-linked one, among records holding a key", async () => {
    await seedPrivyWallet();
    // The newer wallet wins on recency alone.
    await seedManagedCustodyWallet(getDb(env), {
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      provider: "turnkey",
      id: "cwlt_custody_config_store_same_key",
      walletId: "turnkey_custody_config_store",
      publicKey: PUBLIC_KEY,
      createdAt: "2999-01-01T00:00:00.000Z",
    });
    const store = new CustodyConfigStore(getDb(env));
    const picked = async (
      custodyWalletId: string | null = null,
      ringsWalletId: string | null = null
    ) =>
      required(
        await store.findActiveWalletByPublicKey(ORGANIZATION_ID, PROJECT_ID, PUBLIC_KEY, {
          custodyWalletId,
          ringsWalletId,
        })
      ).id;

    expect(await picked()).toBe("cwlt_custody_config_store_same_key");
    await getDb(env)
      .prepare(
        `INSERT INTO helius_rings_wallets (id, organization_id, project_id, sdp_wallet_id, name, custody_wallet_id)
         VALUES ('hrw_custody_config_store', ?, ?, ?, 'Rings', ?)`
      )
      .bind(ORGANIZATION_ID, PROJECT_ID, PROVIDER_WALLET_ID, CUSTODY_WALLET_ID)
      .run();
    expect(await picked()).toBe(CUSTODY_WALLET_ID);
    expect(await picked("cwlt_custody_config_store_same_key")).toBe(
      "cwlt_custody_config_store_same_key"
    );
    // A second Rings wallet links the other record: naming it picks that one.
    await getDb(env)
      .prepare(
        `INSERT INTO helius_rings_wallets (id, organization_id, project_id, sdp_wallet_id, name, custody_wallet_id)
         VALUES ('hrw_custody_config_store_other', ?, ?, ?, 'Rings 2', ?)`
      )
      .bind(
        ORGANIZATION_ID,
        PROJECT_ID,
        "turnkey_custody_config_store",
        "cwlt_custody_config_store_same_key"
      )
      .run();
    expect(await picked(null, "hrw_custody_config_store_other")).toBe(
      "cwlt_custody_config_store_same_key"
    );
    expect(await picked(null, "hrw_custody_config_store")).toBe(CUSTODY_WALLET_ID);
  });

  it("never resolves another project's wallet", async () => {
    await seedPrivyWallet();
    const rowsBefore = await readCustodyRows();
    const store = new CustodyConfigStore(getDb(env));
    const signingService = createSigningService(env);

    await expect(
      store.findActiveWalletByIdentifier(ORGANIZATION_ID, PROJECT_ID, PROVIDER_WALLET_ID)
    ).resolves.toEqual(expectedWalletLookup());
    await expect(
      store.findActiveWalletByPublicKey(ORGANIZATION_ID, PROJECT_ID, PUBLIC_KEY)
    ).resolves.toEqual(expectedWalletLookup());
    await expect(
      signingService.getPublicKey(ORGANIZATION_ID, OTHER_PROJECT_ID, PROVIDER_WALLET_ID)
    ).rejects.toMatchObject({ code: "WALLET_NOT_FOUND" });
    await expect(
      signingService.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        OTHER_PROJECT_ID,
        CUSTODY_WALLET_ID,
        "payments.transfer"
      )
    ).rejects.toMatchObject({ code: "WALLET_NOT_FOUND" });
    await expect(
      store.findUniqueActiveWalletByIdentifier(
        ORGANIZATION_ID,
        OTHER_PROJECT_ID,
        PROVIDER_WALLET_ID
      )
    ).resolves.toBeNull();
    await expect(
      store.findActiveWalletByPublicKey(ORGANIZATION_ID, OTHER_PROJECT_ID, PUBLIC_KEY)
    ).resolves.toBeNull();
    expect(await readCustodyRows()).toEqual(rowsBefore);
  });
});

describe("CustodyConfigStore Managed wallet writes", () => {
  beforeEach(async () => {
    await seedTestDatabase(env);
    await seedScope();
  });

  it("records no wallet for a project outside the scope's organization, answering 404", async () => {
    const store = new CustodyConfigStore(getDb(env));

    await expect(
      store.createWallet(
        { ...PRIVY_SCOPE, organizationId: "org_custody_config_store_other" },
        { walletId: PROVIDER_WALLET_ID, publicKey: PUBLIC_KEY, purpose: "transfer" }
      )
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    expect(await readCustodyRows()).toEqual([]);
  });

  it("keeps a DvP settlement authority active while one of its trades is open", async () => {
    await seedPrivyWallet();
    await seedOpenTradeUnderAuthority();
    const store = new CustodyConfigStore(getDb(env));

    await expect(store.deactivateWallet(PRIVY_SCOPE, PROVIDER_WALLET_ID)).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
    });
    expect(await walletStatusRow()).toEqual({ status: "active" });

    await getDb(env).execute("UPDATE dvp_trades SET status = 'settled'");
    await store.deactivateWallet(PRIVY_SCOPE, PROVIDER_WALLET_ID);
    expect(await walletStatusRow()).toEqual({ status: "inactive" });
  });

  it("answers an internal error for a Managed wallet whose provider SDP no longer knows", async () => {
    await seedPrivyWallet();
    await getDb(env).execute("UPDATE custody_wallets SET provider = 'retired' WHERE id = ?", [
      CUSTODY_WALLET_ID,
    ]);

    await expect(
      createSigningService(env).getPublicKey(ORGANIZATION_ID, PROJECT_ID, PROVIDER_WALLET_ID)
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR", statusCode: 500 });
  });
});

function walletStatusRow() {
  return getDb(env).queryOne("SELECT status FROM custody_wallets WHERE id = ?", [
    CUSTODY_WALLET_ID,
  ]);
}

async function seedOpenTradeUnderAuthority(): Promise<void> {
  const db = getDb(env);
  await db.execute(
    `INSERT INTO dvp_settlement_wallets (project_id, organization_id, custody_wallet_id)
     VALUES (?, ?, ?)`,
    [PROJECT_ID, ORGANIZATION_ID, CUSTODY_WALLET_ID]
  );
  await db.execute(
    `INSERT INTO dvp_trades (
       id, organization_id, project_id, swap_dvp, settlement_authority, user_a, user_b,
       mint_a, mint_b, nonce, token_program_a, token_program_b, amount_a, amount_b,
       expiry_timestamp, user_a_settlement_destination, user_b_settlement_destination,
       escrow_a, escrow_b, status
     ) VALUES (
       'dvp_custody_config_store', ?, ?, ?, ?, ?, ?, ?, ?, '7', ?, ?, '1000', '2000',
       '1900000000', ?, ?, ?, ?, 'created'
     )`,
    [
      ORGANIZATION_ID,
      PROJECT_ID,
      syntheticAddress(2),
      PUBLIC_KEY,
      syntheticAddress(3),
      syntheticAddress(4),
      WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
      SOL_MINT,
      SPL_TOKEN_PROGRAMS["spl-token"],
      SPL_TOKEN_PROGRAMS["spl-token"],
      syntheticAddress(3),
      syntheticAddress(4),
      syntheticAddress(5),
      syntheticAddress(6),
    ]
  );
}

async function seedScope(): Promise<void> {
  const db = getDb(env);
  await db.batch([
    db
      .prepare(
        `INSERT INTO organizations (id, name, slug, tier, status)
         VALUES (?, 'Custody config store', 'custody-config-store', 'individual', 'active')`
      )
      .bind(ORGANIZATION_ID),
    db
      .prepare(
        `INSERT INTO users (id, email, email_verified, status)
         VALUES (?, 'custody-config-store@example.com', 1, 'active')`
      )
      .bind(USER_ID),
  ]);
  await seedDefaultProjects(db, {
    organizationId: ORGANIZATION_ID,
    createdBy: USER_ID,
    members: [],
    ids: { sandbox: PROJECT_ID, production: OTHER_PROJECT_ID },
  });
}

async function seedPrivyWallet(): Promise<void> {
  await seedManagedCustodyWallet(getDb(env), {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    id: CUSTODY_WALLET_ID,
    walletId: PROVIDER_WALLET_ID,
    publicKey: PUBLIC_KEY,
  });
}

function expectedWalletLookup() {
  return {
    id: CUSTODY_WALLET_ID,
    walletId: PROVIDER_WALLET_ID,
    publicKey: PUBLIC_KEY,
    label: null,
    purpose: null,
    status: "active",
    createdAt: expect.any(String),
    provider: "privy",
    projectId: PROJECT_ID,
  };
}

async function readCustodyRows() {
  const db = getDb(env);
  return db.queryMany("SELECT * FROM custody_wallets ORDER BY id");
}
