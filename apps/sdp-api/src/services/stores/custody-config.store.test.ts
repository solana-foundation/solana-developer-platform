import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db/client";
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

  it("chooses the newest active wallet when several hold the same key", async () => {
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
    expect(
      required(await store.findActiveWalletByPublicKey(ORGANIZATION_ID, PROJECT_ID, PUBLIC_KEY)).id
    ).toBe("cwlt_custody_config_store_same_key");
  });

  it("never resolves another project's wallet", async () => {
    await seedPrivyWallet();
    const rowsBefore = await readCustodyRows();
    const store = new CustodyConfigStore(getDb(env));

    await expect(
      store.findActiveWalletByIdentifier(ORGANIZATION_ID, PROJECT_ID, PROVIDER_WALLET_ID)
    ).resolves.toEqual(expectedWalletLookup());
    await expect(
      store.findActiveWalletByPublicKey(ORGANIZATION_ID, PROJECT_ID, PUBLIC_KEY)
    ).resolves.toEqual(expectedWalletLookup());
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
});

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
