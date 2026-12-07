import type { ManagedRpcEnv } from "@sdp/rpc/types";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import {
  type CustodyConfigStatus,
  type CustodyProvider,
  INACTIVE_CUSTODY_CONFIG_STATUSES,
  INACTIVE_CUSTODY_CONNECTION_LIFECYCLES,
  type InactiveCustodyConnectionLifecycle,
} from "@sdp/types/custody";
import type {
  CustodyIntegration,
  CustodySetup,
  Integration,
  Integrations,
} from "@sdp/types/integrations";
import { type OrganizationProviderOverrides, RAMP_PROVIDERS } from "@sdp/types/provider-access";
import { SDP_RELEASE_CHANNEL_NAMES } from "@sdp/types/release-channels";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { app } from "@/index";
import { managedRampKeyName } from "@/services/ramps/runtime";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { seedProjectApiKey, type TestApiKeyMaterial } from "@/test/helpers/api-keys";
import { clerkHeaders } from "@/test/helpers/clerk";
import { signSeededClerkMember } from "@/test/helpers/clerk-member";
import { insertTestCustodyConfigRow } from "@/test/helpers/custody";
import {
  insertTestCustodyConnection,
  insertTestStoredProviderCredential,
  seedUnreadPrivyWallet,
  type TestCustodyConnection,
} from "@/test/helpers/custody-connections";
import { custodyReleaseChannel } from "@/test/helpers/custody-release-channel";
import { extraShelfProvider } from "@/test/helpers/earn-shelf";
import { env } from "@/test/helpers/env";
import { organizationMember, seedOrganizationMembers } from "@/test/helpers/organization-members";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { providerMaturity } from "@/test/helpers/provider-maturity";
import { setOrganizationProviderOverrides } from "@/test/helpers/provider-overrides";
import { seedTestDatabase } from "@/test/mocks/db";
import { clearKVStores } from "@/test/mocks/kv";
import type { Env } from "@/types/env";

vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const { mockCustodyReleaseChannels } = await import("@/test/helpers/custody-release-channel");
  const { mockReleaseChannelMaturity } = await import("@/test/helpers/provider-maturity");
  const { RAMP_PROVIDERS } = await import("@sdp/types/provider-access");
  return mockReleaseChannelMaturity(
    mockCustodyReleaseChannels(
      await importOriginal<typeof import("@sdp/types/release-channels")>()
    ),
    RAMP_PROVIDERS
  );
});

vi.mock("@sdp/types/earn-shelf", async (importOriginal) => {
  const { withExtraShelfProvider } = await import("@/test/helpers/earn-shelf");
  return withExtraShelfProvider(await importOriginal<typeof import("@sdp/types/earn-shelf")>());
});

const ORGANIZATION_ID = "org_integrations";
const MEMBER = organizationMember("integrations", "admin");
const PROJECT_IDS = {
  sandbox: "prj_integrations_sandbox",
  production: "prj_integrations_production",
} as const satisfies Record<SdpEnvironment, string>;
const SANDBOX_API_KEY = {
  id: "key_integrations_sandbox",
  raw: "sk_test_integrations_sandbox",
  prefix: "sk_test_int",
} as const satisfies TestApiKeyMaterial;
const FIXTURE_PROVIDER_OVERRIDES: OrganizationProviderOverrides = {
  compliance: { range: true },
};
const DEPLOYMENT_CREDENTIALS = {
  PRIVY_APP_ID: "privy_integrations_app",
  PRIVY_APP_SECRET: "privy_integrations_secret",
  RANGE_API_KEY: "range_integrations_key",
  MOONPAY_SANDBOX_API_KEY: "pk_test_integrations",
  MOONPAY_SANDBOX_SECRET_KEY: "sk_test_integrations",
  MOONPAY_SANDBOX_WEBHOOK_SECRET: "wk_test_integrations",
  STRIPE_SANDBOX_SECRET_KEY: "sk_test_integrations",
  STRIPE_SANDBOX_PUBLISHABLE_KEY: "pk_test_integrations",
  STRIPE_SANDBOX_WEBHOOK_SECRET: "whsec_integrations",
} as const satisfies Partial<Env>;
const RPC_POOL_URLS = {
  SOLANA_RPC_ALCHEMY_DEVNET_API_KEY_URL:
    "https://solana-devnet.g.alchemy.com/v2/integrations-token",
  SOLANA_RPC_TRITON_DEVNET_API_KEY_URL:
    "https://integrations.devnet.rpcpool.com/integrations-token",
  SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL: "https://rpc.integrations.test/integrations-token",
  SOLANA_RPC_QUICKNODE_MAINNET_API_KEY_URL:
    "https://integrations.solana-mainnet.quiknode.pro/integrations-token",
  SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL: "https://rpc.integrations.test/integrations-token",
} as const satisfies ManagedRpcEnv;
const SEEDED_AT = "2026-11-01T00:00:00.000Z";
const INACTIVE_CONNECTION_CHECKS = {
  pending: {
    lastCheckStatus: null,
    lastCheckAt: null,
    lastCheckFailureCode: null,
    activatedAt: null,
    deactivatedAt: null,
  },
  checking: {
    lastCheckStatus: "running",
    lastCheckAt: SEEDED_AT,
    lastCheckFailureCode: null,
    activatedAt: null,
    deactivatedAt: null,
  },
  failed: {
    lastCheckStatus: "failed",
    lastCheckAt: SEEDED_AT,
    lastCheckFailureCode: "invalid_credentials",
    activatedAt: null,
    deactivatedAt: null,
  },
  deactivated: {
    lastCheckStatus: "success",
    lastCheckAt: SEEDED_AT,
    lastCheckFailureCode: null,
    activatedAt: SEEDED_AT,
    deactivatedAt: SEEDED_AT,
  },
} as const satisfies Record<
  InactiveCustodyConnectionLifecycle,
  Pick<
    TestCustodyConnection,
    "lastCheckStatus" | "lastCheckAt" | "lastCheckFailureCode" | "activatedAt" | "deactivatedAt"
  >
>;

const NOT_CONNECTED = { status: "not_connected" } as const satisfies CustodySetup;
const SANDBOX_UNCONFIGURED_CUSTODY_MODES: CustodyIntegration["unavailableModes"] = [
  { mode: "managed", reason: "provider_not_configured" },
  { mode: "byok", reason: "custody_provider_not_in_release_channel" },
];
const PRODUCTION_UNOFFERED_CUSTODY_MODES: CustodyIntegration["unavailableModes"] = [
  { mode: "managed", reason: "custody_mode_not_allowed" },
  { mode: "byok", reason: "custody_provider_not_in_release_channel" },
];
const COMPLIANCE_INTEGRATIONS: Integration[] = [
  { family: "compliance", provider: "range", available: true },
  { family: "compliance", provider: "elliptic", available: false, reason: "provider_not_entitled" },
  { family: "compliance", provider: "trm", available: false, reason: "provider_not_entitled" },
  {
    family: "compliance",
    provider: "chainalysis",
    available: false,
    reason: "provider_not_entitled",
  },
];
// Only the Earn shelf's providers: SDP offers no other, so none is listed.
const EARN_INTEGRATIONS: Integration[] = [
  { family: "earn", provider: "veda", available: true },
  { family: "earn", provider: "kamino", available: true },
  { family: "earn", provider: "jupiter_lend", available: true },
];

function custody(
  provider: CustodyProvider,
  modes: CustodyIntegration["modes"],
  unavailableModes: CustodyIntegration["unavailableModes"],
  setup: CustodySetup
): CustodyIntegration {
  return { family: "custody", provider, modes, unavailableModes, setup };
}

const SANDBOX_INTEGRATIONS: Integrations = {
  environment: "sandbox",
  providers: [
    custody("local", [], SANDBOX_UNCONFIGURED_CUSTODY_MODES, NOT_CONNECTED),
    custody(
      "fireblocks",
      ["byok"],
      [{ mode: "managed", reason: "provider_not_configured" }],
      NOT_CONNECTED
    ),
    custody(
      "anchorage",
      ["byok"],
      [{ mode: "managed", reason: "custody_provider_not_in_release_channel" }],
      NOT_CONNECTED
    ),
    custody("privy", ["managed", "byok"], [], NOT_CONNECTED),
    custody("coinbase_cdp", [], SANDBOX_UNCONFIGURED_CUSTODY_MODES, NOT_CONNECTED),
    custody("para", [], SANDBOX_UNCONFIGURED_CUSTODY_MODES, NOT_CONNECTED),
    custody("turnkey", [], SANDBOX_UNCONFIGURED_CUSTODY_MODES, NOT_CONNECTED),
    custody("dfns", [], SANDBOX_UNCONFIGURED_CUSTODY_MODES, NOT_CONNECTED),
    custody("ibm_haven", [], SANDBOX_UNCONFIGURED_CUSTODY_MODES, NOT_CONNECTED),
    custody("utila", [], SANDBOX_UNCONFIGURED_CUSTODY_MODES, NOT_CONNECTED),
    ...COMPLIANCE_INTEGRATIONS,
    { family: "ramps", provider: "moonpay", available: true },
    { family: "ramps", provider: "stripe", available: true },
    ...EARN_INTEGRATIONS,
  ],
};
const PRODUCTION_ONLY_BYOK = [{ mode: "managed", reason: "custody_mode_not_allowed" }] as const;
const PRODUCTION_INTEGRATIONS: Integrations = {
  environment: "production",
  providers: [
    custody("local", [], PRODUCTION_UNOFFERED_CUSTODY_MODES, NOT_CONNECTED),
    custody("fireblocks", ["byok"], [...PRODUCTION_ONLY_BYOK], NOT_CONNECTED),
    custody(
      "anchorage",
      ["byok"],
      [{ mode: "managed", reason: "custody_provider_not_in_release_channel" }],
      NOT_CONNECTED
    ),
    custody("privy", ["byok"], [...PRODUCTION_ONLY_BYOK], NOT_CONNECTED),
    custody("coinbase_cdp", [], PRODUCTION_UNOFFERED_CUSTODY_MODES, NOT_CONNECTED),
    custody("para", [], PRODUCTION_UNOFFERED_CUSTODY_MODES, NOT_CONNECTED),
    custody("turnkey", [], PRODUCTION_UNOFFERED_CUSTODY_MODES, NOT_CONNECTED),
    custody("dfns", [], PRODUCTION_UNOFFERED_CUSTODY_MODES, NOT_CONNECTED),
    custody("ibm_haven", [], PRODUCTION_UNOFFERED_CUSTODY_MODES, NOT_CONNECTED),
    custody("utila", [], PRODUCTION_UNOFFERED_CUSTODY_MODES, NOT_CONNECTED),
    ...COMPLIANCE_INTEGRATIONS,
    { family: "ramps", provider: "moonpay", available: false, reason: "provider_not_configured" },
    { family: "ramps", provider: "stripe", available: false, reason: "provider_not_configured" },
    ...EARN_INTEGRATIONS,
  ],
};

let memberToken: string;

function deploymentEnv(overrides: Partial<Env>): Env {
  return { ...env, ...DEPLOYMENT_CREDENTIALS, ...overrides };
}

async function readAs(headers: Record<string, string>, deployment: Env): Promise<Integrations> {
  const response = await app.request("/v1/integrations", { headers }, deployment);
  expect(response.status).toBe(200);
  const body: { data: Integrations } = await response.json();
  return body.data;
}

function readIntegrations(environment: SdpEnvironment, deployment: Env): Promise<Integrations> {
  return readAs(clerkHeaders(memberToken, PROJECT_IDS[environment]), deployment);
}

async function privyIn(environment: SdpEnvironment, deployment: Env) {
  const { providers } = await readIntegrations(environment, deployment);
  return providers.find((entry) => entry.family === "custody" && entry.provider === "privy");
}

async function setProviderOverrides(overrides: OrganizationProviderOverrides): Promise<void> {
  await setOrganizationProviderOverrides(getDb(env), ORGANIZATION_ID, overrides);
}

async function setPreviewModules(previewModules: string[]): Promise<void> {
  const db = getDb(env);
  const row = await db
    .prepare("SELECT settings FROM organizations WHERE id = ?")
    .bind(ORGANIZATION_ID)
    .first<{ settings: string | null }>();
  const settings = row?.settings ? JSON.parse(row.settings) : {};
  await db
    .prepare("UPDATE organizations SET settings = ? WHERE id = ?")
    .bind(JSON.stringify({ ...settings, previewModules }), ORGANIZATION_ID)
    .run();
}

async function seedActivePrivyConnection(environment: SdpEnvironment): Promise<void> {
  await seedUnreadPrivyWallet(getDb(env), {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_IDS[environment],
    createdBy: MEMBER.userId,
    custodyWalletId: `cwlt_integrations_${environment}`,
    walletId: `privy_integrations_${environment}`,
    publicKey: "11111111111111111111111111111111",
  });
}

async function seedSandboxPrivyConfig(status: CustodyConfigStatus): Promise<void> {
  await insertTestCustodyConfigRow(getDb(env), {
    id: "cust_integrations_privy",
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_IDS.sandbox,
    provider: "privy",
    configEncrypted: "not-read",
    status,
  });
}

async function seedSandboxPrivyConnection(
  status: InactiveCustodyConnectionLifecycle
): Promise<void> {
  const db = getDb(env);
  const credential = { id: "pcred_integrations_sandbox", projectId: PROJECT_IDS.sandbox };
  await insertTestStoredProviderCredential(db, {
    ...credential,
    organizationId: ORGANIZATION_ID,
    provider: "privy",
    label: "Privy",
    stored: { storageBackend: "encrypted_db", encryptedSecretPayload: "not-read" },
    displayMetadata: {},
    status: "active",
    credentialVersion: 1,
    rotatedFromProviderCredentialId: null,
    lastValidatedAt: null,
    deactivatedAt: null,
    createdBy: MEMBER.userId,
  });
  await insertTestCustodyConnection(db, {
    ...INACTIVE_CONNECTION_CHECKS[status],
    id: "cconn_integrations_sandbox",
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_IDS.sandbox,
    provider: "privy",
    credential,
    status,
    setupMetadata: {},
    providerAccountFingerprint: "sha256:integrations_sandbox",
    createdBy: MEMBER.userId,
    createdAt: SEEDED_AT,
  });
}

async function seedFixture(): Promise<void> {
  const db = getDb(env);
  await seedOrganizationMembers(db, {
    organization: { id: ORGANIZATION_ID, slug: "integrations" },
    members: [MEMBER],
  });
  await seedDefaultProjects(db, {
    organizationId: ORGANIZATION_ID,
    createdBy: MEMBER.userId,
    members: [MEMBER.userId],
    ids: PROJECT_IDS,
  });
  await seedProjectApiKey(db, env, {
    key: SANDBOX_API_KEY,
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_IDS.sandbox,
    createdBy: MEMBER.userId,
    grants: ALL_API_KEY_GRANTS,
  });
  await setProviderOverrides(FIXTURE_PROVIDER_OVERRIDES);
  memberToken = await signSeededClerkMember(env, db, MEMBER.userId, ORGANIZATION_ID);
}

describe("GET /v1/integrations", () => {
  beforeEach(async () => {
    custodyReleaseChannel.outOfChannelMode = null;
    custodyReleaseChannel.stageOverride = null;
    providerMaturity.moduleMaturityOverride = null;
    extraShelfProvider.value = null;
    await seedTestDatabase(env);
    await clearKVStores(env);
    await seedFixture();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await clearKVStores(env);
  });

  describe("provider availability", () => {
    it("lists every provider with its availability in a Sandbox project", async () => {
      const response = await app.request(
        "/v1/integrations",
        { headers: clerkHeaders(memberToken, PROJECT_IDS.sandbox) },
        deploymentEnv({})
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: SANDBOX_INTEGRATIONS,
        meta: { requestId: expect.any(String), timestamp: expect.any(String) },
      });
    });

    it("lists every provider with its availability in a Production project", async () => {
      expect(await readIntegrations("production", deploymentEnv({}))).toEqual(
        PRODUCTION_INTEGRATIONS
      );
    });

    it("answers an API key for its own project, whatever x-project-id names", async () => {
      await seedActivePrivyConnection("production");

      const integrations = await readAs(
        { Authorization: `Bearer ${SANDBOX_API_KEY.raw}`, "x-project-id": PROJECT_IDS.production },
        deploymentEnv({})
      );

      expect(integrations).toEqual(SANDBOX_INTEGRATIONS);
    });

    it.each(SDP_RELEASE_CHANNEL_NAMES)(
      "lists Earn providers in %s only when the release channel runs Earn",
      async (releaseChannel) => {
        const { providers } = await readIntegrations(
          "sandbox",
          deploymentEnv({ SDP_RELEASE_CHANNEL: releaseChannel })
        );

        expect(providers.filter((entry) => entry.family === "earn")).toEqual(
          releaseChannel === "stable" ? [] : EARN_INTEGRATIONS
        );
      }
    );

    it("lists an Earn provider only once the Earn shelf offers it", async () => {
      const earnProviders = async () =>
        (await readIntegrations("sandbox", deploymentEnv({}))).providers.flatMap((entry) =>
          entry.family === "earn" ? [entry.provider] : []
        );

      expect(await earnProviders()).toEqual(["veda", "kamino", "jupiter_lend"]);

      extraShelfProvider.value = "ondo";

      expect(await earnProviders()).toEqual(["veda", "kamino", "jupiter_lend", "ondo"]);
    });

    it("reports custody providers the release channel leaves out as unavailable", async () => {
      custodyReleaseChannel.outOfChannelMode = "managed";

      const { providers } = await readIntegrations(
        "sandbox",
        deploymentEnv({ SDP_RELEASE_CHANNEL: "stable" })
      );

      expect(providers).toContainEqual(
        custody(
          "privy",
          ["byok"],
          [{ mode: "managed", reason: "custody_provider_not_in_release_channel" }],
          NOT_CONNECTED
        )
      );
      // The public document for this channel names no ramp or Earn provider it
      // leaves out (openapi/release-channel-values.ts), so the response omits them.
      expect(providers.filter((entry) => entry.family === "ramps")).toEqual([]);
      expect(providers.filter((entry) => entry.family === "earn")).toEqual([]);
    });

    // A private preview never reaches this public endpoint: its published schema lists only
    // what the channel publishes (ADR 0005).
    it("omits Earn providers on stable even for an organization allowlisted for its preview", async () => {
      await setPreviewModules(["earn"]);

      const { providers } = await readIntegrations(
        "sandbox",
        deploymentEnv({ SDP_RELEASE_CHANNEL: "stable" })
      );

      expect(providers.filter((entry) => entry.family === "earn")).toEqual([]);
    });

    it("omits custody providers when the release channel leaves out Custody", async () => {
      providerMaturity.moduleMaturityOverride = { module: "custody", stage: "experimental" };

      const { providers } = await readIntegrations(
        "sandbox",
        deploymentEnv({ SDP_RELEASE_CHANNEL: "stable" })
      );

      expect(providers.filter((entry) => entry.family === "custody")).toEqual([]);
    });

    // Like ramps and Earn: the public document names no compliance provider on a
    // channel without Compliance, so the response omits them there.
    it.each(SDP_RELEASE_CHANNEL_NAMES)(
      "lists compliance providers in %s only when the release channel runs Compliance",
      async (channel) => {
        providerMaturity.moduleMaturityOverride = { module: "compliance", stage: "experimental" };

        const { providers } = await readIntegrations(
          "sandbox",
          deploymentEnv({ SDP_RELEASE_CHANNEL: channel })
        );

        expect(providers.filter((entry) => entry.family === "compliance")).toEqual(
          channel === "experimental" ? COMPLIANCE_INTEGRATIONS : []
        );
      }
    );

    // Beta runs only Managed Fireblocks; BYOK setup stays on experimental.
    it.each([
      ["beta", []],
      ["experimental", ["byok"]],
    ] as const)("advertises the actual Fireblocks BYOK stage in %s", async (channel, modes) => {
      await setProviderOverrides({ custody: { fireblocks: true } });
      const { providers } = await readIntegrations(
        "sandbox",
        deploymentEnv({ SDP_RELEASE_CHANNEL: channel })
      );
      const fireblocks = providers.find(
        (entry) => entry.family === "custody" && entry.provider === "fireblocks"
      );
      expect(fireblocks).toMatchObject({ modes });
    });

    // The public document names a custody provider only while the channel offers it
    // in some custody mode (openapi/release-channel-values.ts), so stable lists Privy alone.
    it("omits custody providers the release channel offers in no custody mode", async () => {
      await setProviderOverrides({ custody: { fireblocks: true } });

      const { providers } = await readIntegrations(
        "sandbox",
        deploymentEnv({ SDP_RELEASE_CHANNEL: "stable" })
      );

      expect(
        providers.flatMap((entry) => (entry.family === "custody" ? [entry.provider] : []))
      ).toEqual(["privy"]);
    });

    it("lists a custody provider the release channel offers for BYOK alone", async () => {
      await setProviderOverrides({ custody: { fireblocks: true } });
      custodyReleaseChannel.stageOverride = {
        provider: "fireblocks",
        mode: "byok",
        stage: "stable",
      };

      const { providers } = await readIntegrations(
        "sandbox",
        deploymentEnv({ SDP_RELEASE_CHANNEL: "stable" })
      );

      expect(providers).toContainEqual(
        custody(
          "fireblocks",
          ["byok"],
          [{ mode: "managed", reason: "custody_provider_not_in_release_channel" }],
          NOT_CONNECTED
        )
      );
    });

    it("reports providers the organization is not entitled to as unavailable", async () => {
      await setProviderOverrides({
        custody: { privy: false },
        compliance: { range: false },
        ramps: { moonpay: false },
      });

      const { providers } = await readIntegrations("sandbox", deploymentEnv({}));

      expect(providers).toContainEqual(
        custody(
          "privy",
          [],
          [
            { mode: "managed", reason: "provider_not_entitled" },
            { mode: "byok", reason: "provider_not_entitled" },
          ],
          NOT_CONNECTED
        )
      );
      expect(providers).toContainEqual({
        family: "compliance",
        provider: "range",
        available: false,
        reason: "provider_not_entitled",
      });
      expect(providers).toContainEqual({
        family: "ramps",
        provider: "moonpay",
        available: false,
        reason: "provider_not_entitled",
      });
    });

    it("reports below-stable providers the release channel offers the same in a Production project as in a Sandbox one, Managed custody aside", async () => {
      custodyReleaseChannel.stageOverride = { provider: "privy", mode: "byok", stage: "beta" };
      providerMaturity.moduleMaturityOverride = { module: "compliance", stage: "beta" };

      expect(await readIntegrations("production", deploymentEnv({}))).toEqual(
        PRODUCTION_INTEGRATIONS
      );
      expect(await readIntegrations("sandbox", deploymentEnv({}))).toEqual(SANDBOX_INTEGRATIONS);
    });

    it("reports providers the deployment holds no credentials for as unavailable, except BYOK custody", async () => {
      extraShelfProvider.value = "upshift";
      const unconfigured = deploymentEnv({
        PRIVY_APP_ID: undefined,
        PRIVY_APP_SECRET: undefined,
        RANGE_API_KEY: undefined,
        MOONPAY_SANDBOX_API_KEY: undefined,
        MOONPAY_SANDBOX_SECRET_KEY: undefined,
      });

      const { providers } = await readIntegrations("sandbox", unconfigured);
      const withUpshiftKey = await readIntegrations("sandbox", {
        ...unconfigured,
        UPSHIFT_SANDBOX_API_KEY: "upshift_sandbox_integrations_key",
      });

      expect(providers).toContainEqual(
        custody(
          "privy",
          ["byok"],
          [{ mode: "managed", reason: "provider_not_configured" }],
          NOT_CONNECTED
        )
      );
      expect(providers).toContainEqual({
        family: "compliance",
        provider: "range",
        available: false,
        reason: "provider_not_configured",
      });
      expect(providers).toContainEqual({
        family: "ramps",
        provider: "moonpay",
        available: false,
        reason: "provider_not_configured",
      });
      expect(providers).toContainEqual({
        family: "earn",
        provider: "upshift",
        available: false,
        reason: "provider_not_configured",
      });
      expect(withUpshiftKey.providers).toContainEqual({
        family: "earn",
        provider: "upshift",
        available: true,
      });
    });

    it("reports MoonPay in a Production project only once its production keys are mounted", async () => {
      const withProductionKeys = await readIntegrations(
        "production",
        deploymentEnv({
          MOONPAY_PRODUCTION_API_KEY: "pk_live_integrations",
          MOONPAY_PRODUCTION_SECRET_KEY: "sk_live_integrations",
          MOONPAY_PRODUCTION_WEBHOOK_SECRET: "wk_live_integrations",
        })
      );

      // Without them, the Production listing above reports MoonPay not configured.
      expect(withProductionKeys.providers).toContainEqual({
        family: "ramps",
        provider: "moonpay",
        available: true,
      });
    });

    it.each(RAMP_PROVIDERS)(
      "reports %s unavailable while its sandbox webhook secret is missing",
      async (provider) => {
        const { providers } = await readIntegrations(
          "sandbox",
          deploymentEnv({ [managedRampKeyName(provider, "sandbox", "webhookSecret")]: undefined })
        );

        expect(providers).toContainEqual({
          family: "ramps",
          provider,
          available: false,
          reason: "provider_not_configured",
        });
      }
    );

    it.each([
      ["moonpay", { MOONPAY_SANDBOX_SECRET_KEY: "sk_live_mounted_by_mistake" }],
      ["stripe", { STRIPE_SANDBOX_SECRET_KEY: "sk_live_mounted_by_mistake" }],
    ] as const)(
      "reports %s unavailable when a live key sits under the sandbox names",
      async (provider, liveKey) => {
        const { providers } = await readIntegrations("sandbox", deploymentEnv(liveKey));

        expect(providers).toContainEqual({
          family: "ramps",
          provider,
          available: false,
          reason: "provider_not_configured",
        });
      }
    );
  });

  describe("custody setup", () => {
    it("reports an active connection as connected BYOK", async () => {
      await seedActivePrivyConnection("production");

      expect(await privyIn("production", deploymentEnv({}))).toEqual(
        custody("privy", ["byok"], [...PRODUCTION_ONLY_BYOK], { status: "connected", mode: "byok" })
      );
    });

    it("reports an active managed config as connected managed", async () => {
      await seedSandboxPrivyConfig("active");

      expect(await privyIn("sandbox", deploymentEnv({}))).toEqual(
        custody("privy", ["managed", "byok"], [], { status: "connected", mode: "managed" })
      );
    });

    it("reports BYOK when the project holds both an active managed config and an active connection", async () => {
      await seedSandboxPrivyConfig("active");
      await seedActivePrivyConnection("sandbox");

      expect(await privyIn("sandbox", deploymentEnv({}))).toEqual(
        custody("privy", ["managed", "byok"], [], { status: "connected", mode: "byok" })
      );
    });

    it.each(INACTIVE_CUSTODY_CONNECTION_LIFECYCLES)(
      "leaves Privy not connected while its only connection is %s",
      async (status) => {
        await seedSandboxPrivyConnection(status);

        expect(await privyIn("sandbox", deploymentEnv({}))).toEqual(
          custody("privy", ["managed", "byok"], [], NOT_CONNECTED)
        );
      }
    );

    it.each(INACTIVE_CUSTODY_CONFIG_STATUSES)(
      "leaves Privy not connected while its only managed config is %s",
      async (status) => {
        await seedSandboxPrivyConfig(status);

        expect(await privyIn("sandbox", deploymentEnv({}))).toEqual(
          custody("privy", ["managed", "byok"], [], NOT_CONNECTED)
        );
      }
    );

    it("drops connected from an active managed config once the project may no longer use managed", async () => {
      await seedSandboxPrivyConfig("active");

      expect(
        await privyIn(
          "sandbox",
          deploymentEnv({ PRIVY_APP_ID: undefined, PRIVY_APP_SECRET: undefined })
        )
      ).toEqual(
        custody(
          "privy",
          ["byok"],
          [{ mode: "managed", reason: "provider_not_configured" }],
          NOT_CONNECTED
        )
      );
    });

    it("drops connected from an active connection once the organization loses its entitlement", async () => {
      await seedActivePrivyConnection("sandbox");
      await setProviderOverrides({ custody: { privy: false } });

      expect(await privyIn("sandbox", deploymentEnv({}))).toEqual(
        custody(
          "privy",
          [],
          [
            { mode: "managed", reason: "provider_not_entitled" },
            { mode: "byok", reason: "provider_not_entitled" },
          ],
          NOT_CONNECTED
        )
      );
    });
  });

  it("lists the pool providers keyed for the project's cluster as available, in failover order, without default or any URL", async () => {
    for (const [envKey, endpointUrl] of Object.entries(RPC_POOL_URLS)) {
      vi.stubEnv(envKey, endpointUrl);
    }

    const sandbox = await readIntegrations("sandbox", deploymentEnv({}));
    const production = await readIntegrations("production", deploymentEnv({}));

    expect(sandbox.providers.filter((entry) => entry.family === "rpc")).toEqual([
      { family: "rpc", provider: "triton", available: true },
      { family: "rpc", provider: "alchemy", available: true },
    ]);
    expect(production.providers.filter((entry) => entry.family === "rpc")).toEqual([
      { family: "rpc", provider: "quicknode", available: true },
    ]);
    expect(JSON.stringify([sandbox, production])).not.toMatch(/:\/\/|integrations-token/);
  });
});
