import type { CustodyProvider } from "@sdp/types/custody";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { seedProjectApiKey } from "@/test/helpers/api-keys";
import { seedManagedCustodyWallet } from "@/test/helpers/custody";
import { custodyReleaseChannel } from "@/test/helpers/custody-release-channel";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { type SeededApiKey, seedApiKeyRow, seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";

vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const { mockCustodyReleaseChannels } = await import("@/test/helpers/custody-release-channel");
  return mockCustodyReleaseChannels(
    await importOriginal<typeof import("@sdp/types/release-channels")>()
  );
});

const ORGANIZATION_ID = "org_managed_release_channel";
const PROJECT_ID = "prj_managed_release_channel";
const USER_ID = "usr_managed_release_channel";
const API_KEY = {
  id: "key_managed_release_channel",
  raw: "sk_test_managed_release_channel",
  prefix: "sk_test_mrc",
};
const CACHED_API_KEY: SeededApiKey = {
  id: API_KEY.id,
  organizationId: ORGANIZATION_ID,
  projectId: PROJECT_ID,
  grants: ALL_API_KEY_GRANTS,
  environment: "sandbox",
  rateLimitTier: "standard",
  allowedIps: null,
  status: "active",
  expiresAt: null,
};
const PUBLIC_KEYS = {
  privyA: TEST_SOLANA_ADDRESSES.wallet1,
  privyB: TEST_SOLANA_ADDRESSES.wallet2,
} as const;

describe("Managed custody out of the release channel", () => {
  beforeEach(async () => {
    custodyReleaseChannel.outOfChannelMode = "managed";
    // A dashboard session's token verifies against the local test issuer; every
    // other outbound call answers empty, so no test reaches a Provider.
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        isJwksRequest(input) ? realFetch(input, init) : Promise.resolve(new Response(null))
      )
    );
    await seedTestDatabase(env);
    await clearKVStores(env);
    await seedFixture();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await clearKVStores(env);
  });

  it("lists Managed wallets as not executable", async () => {
    const response = await get("/v1/wallets");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        wallets: [
          managedWallet({
            id: "cwlt_managed_channel_privy_a",
            provider: "privy",
            walletId: "privy_managed_channel_a",
            publicKey: PUBLIC_KEYS.privyA,
          }),
          managedWallet({
            id: "cwlt_managed_channel_privy_b",
            provider: "privy",
            walletId: "privy_managed_channel_b",
            publicKey: PUBLIC_KEYS.privyB,
          }),
        ],
      },
      meta: { requestId: expect.any(String), timestamp: expect.any(String) },
    });
  });
});

function isJwksRequest(input: Parameters<typeof fetch>[0]): boolean {
  const jwksUrl = env.CLERK_JWKS_URL;
  return (
    jwksUrl !== undefined &&
    String(input instanceof Request ? input.url : input).startsWith(jwksUrl)
  );
}

async function get(path: string) {
  return app.request(path, { headers: { Authorization: `Bearer ${API_KEY.raw}` } }, env);
}

function managedWallet(wallet: {
  id: string;
  provider: CustodyProvider;
  walletId: string;
  publicKey: string;
}) {
  return {
    ...wallet,
    isRuntimeExecutionAllowed: false,
    label: null,
    purpose: null,
    status: "active",
    createdAt: expect.any(String),
  };
}

async function seedFixture(): Promise<void> {
  const db = getDb(env);
  await db.execute(
    `INSERT INTO organizations (id, name, slug, tier, status)
     VALUES (?, 'Managed release channel', 'managed-release-channel', 'enterprise', 'active')`,
    [ORGANIZATION_ID]
  );
  await db.execute(
    `INSERT INTO users (id, email, email_verified, status)
     VALUES (?, 'managed-release-channel@example.com', 1, 'active')`,
    [USER_ID]
  );
  await seedDefaultProjects(db, {
    organizationId: ORGANIZATION_ID,
    createdBy: USER_ID,
    members: [],
    ids: { sandbox: PROJECT_ID, production: `${PROJECT_ID}_production` },
  });
  const keyHash = await seedProjectApiKey(db, env, {
    key: API_KEY,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    createdBy: USER_ID,
    grants: ALL_API_KEY_GRANTS,
  });
  await seedApiKeyRow(env, keyHash, CACHED_API_KEY);
  await seedManagedCustodyWallet(db, {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    id: "cwlt_managed_channel_privy_a",
    walletId: "privy_managed_channel_a",
    publicKey: PUBLIC_KEYS.privyA,
  });
  await seedManagedCustodyWallet(db, {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    provider: "privy",
    id: "cwlt_managed_channel_privy_b",
    walletId: "privy_managed_channel_b",
    publicKey: PUBLIC_KEYS.privyB,
  });
}
