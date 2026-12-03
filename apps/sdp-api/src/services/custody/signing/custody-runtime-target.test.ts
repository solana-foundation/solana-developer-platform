import { inspect } from "node:util";
import { ProviderCallError } from "@sdp/custody/outcome";
import { SigningError, type SigningPort } from "@sdp/custody/signing";
import { privySignedTransactionAnswer } from "@sdp/custody/testing/privy-answers";
import { stubProviderFetch } from "@sdp/custody/testing/provider-fetch";
import {
  CUSTODY_CONNECTION_LIFECYCLES,
  type CustodyConnectionCheckStatus,
  type CustodyConnectionLifecycle,
  type CustodyMode,
  type CustodyProvider,
  type ProviderCredentialStatus,
} from "@sdp/types/custody";
import type { MovementId } from "@sdp/types/movements";
import {
  type Address,
  address,
  assertIsTransactionPartialSigner,
  blockhash,
  compileTransaction,
  createKeyPairFromPrivateKeyBytes,
  createTransactionMessage,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
} from "@solana/kit";
import { Context } from "hono";
import { afterEach, aroundEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { custodyPolicyRefusalMessage } from "@/lib/errors";
import { MoneyMovementRefusedError } from "@/lib/money-admission";
import { runAsMoneyPrincipal } from "@/lib/money-principal";
import { createTenantScope, TenantScopeViolationError } from "@/lib/tenant-scope";
import { getLogger } from "@/runtime/logger";
import type { SigningConfigRecord } from "@/services/adapters/signing";
import * as credentialSecretStore from "@/services/credential-secret-store";
import * as custodyProvisioning from "@/services/custody/provisioning";
import { CustodyRuntimeTargets } from "@/services/custody/signing/custody-runtime-target";
import { keychainSigner } from "@/services/custody/signing/keychain-signer";
import { createSignerFromEncryptedConfig } from "@/services/custody/signing/provider-adapter-factory";
import { custodySigningTimeoutMs } from "@/services/custody/signing/signing-timeout";
import { createSigningService } from "@/services/custody/signing.service";
import type { CustodyCipher } from "@/services/custody-cipher/cipher-router";
import { custodyProviderNotInReleaseChannel } from "@/services/provider-availability.service";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { insertTestCustodyWalletRow, seedTestCustodyRows } from "@/test/helpers/custody";
import {
  insertTestCustodyConnection,
  insertTestStoredProviderCredential,
  seedTestPrivyConnection,
  type TestByokConnectionSeed,
} from "@/test/helpers/custody-connections";
import { custodyReleaseChannel } from "@/test/helpers/custody-release-channel";
import { env } from "@/test/helpers/env";
import { recordLoggedEvents } from "@/test/helpers/log-events";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { type SeededApiKey, seedTestDatabase } from "@/test/mocks/db";
import type { Env } from "@/types/env";

vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const { mockCustodyReleaseChannels } = await import("@/test/helpers/custody-release-channel");
  return mockCustodyReleaseChannels(
    await importOriginal<typeof import("@sdp/types/release-channels")>()
  );
});

aroundEach((runTest) => inSandboxScope(runTest));

const ORGANIZATION_ID = "org_runtime_targets";
const PROJECT_ID = "prj_runtime_targets";
const OTHER_PROJECT_ID = "prj_runtime_targets_other";
const USER_ID = "usr_runtime_targets";
// The Config wallet's key is held as bytes too, so a local config can store it.
const CONFIG_KEY_SEED = crypto.getRandomValues(new Uint8Array(32));
const CONFIG_KEYS = await createKeyPairFromPrivateKeyBytes(CONFIG_KEY_SEED);
const CONFIG_PUBLIC_KEY = await getAddressFromPublicKey(CONFIG_KEYS.publicKey);
const CONNECTION_KEYS = await generateKeyPair();
const CONNECTION_PUBLIC_KEY = await getAddressFromPublicKey(CONNECTION_KEYS.publicKey);
const { address: SECOND_CONNECTION_PUBLIC_KEY } = await generateKeyPairSigner();
const STORED_PRIVY_APP = { appId: "stored-app-id", appSecret: "stored-app-secret" } as const;
const MANAGED_PRIVY_APP = { appId: "managed-app-id", appSecret: "managed-app-secret" } as const;

let providerFetch: ReturnType<typeof stubProviderFetch>;

interface ConnectionSeed {
  id: string;
  credentialId: string;
  lastCheckStatus: TestByokConnectionSeed["lastCheckStatus"];
}

const UNFINISHED_INSTALLATION_FACTS = {
  pending: { credentialStatus: "pending", lastCheckStatus: null },
  checking: { credentialStatus: "pending", lastCheckStatus: "running" },
  failed: { credentialStatus: "failed_validation", lastCheckStatus: "failed" },
} as const satisfies Record<
  Exclude<CustodyConnectionLifecycle, "active" | "deactivated">,
  {
    credentialStatus: ProviderCredentialStatus;
    lastCheckStatus: CustodyConnectionCheckStatus | null;
  }
>;

const AUDIT_API_KEY: SeededApiKey = {
  id: "key_runtime_targets",
  organizationId: ORGANIZATION_ID,
  projectId: PROJECT_ID,
  grants: ALL_API_KEY_GRANTS,
  environment: "sandbox",
  rateLimitTier: "standard",
  allowedIps: null,
  status: "active",
  expiresAt: null,
};

const DEFAULT_CONNECTION: ConnectionSeed = {
  id: "cconn_runtime_targets",
  credentialId: "pcred_runtime_targets",
  lastCheckStatus: "success",
};

describe("CustodyRuntimeTargets", () => {
  const original = {
    appId: env.PRIVY_APP_ID,
    appSecret: env.PRIVY_APP_SECRET,
  };

  it("leaves managed Fireblocks wallets on the existing signing path", async () => {
    const wallet = await seedConfig({ provider: "fireblocks", projectId: PROJECT_ID });
    const read = mockStoredCredentialRead();
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());
    // A Managed wallet signs: the waist names it a signer and reads no credential for it.
    await expect(
      targets.getTransferHandleForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${wallet.id}`,
        "payments.transfer"
      )
    ).resolves.toEqual({ kind: "signer" });
    expect(read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  beforeEach(async () => {
    await seedTestDatabase(env);
    custodyReleaseChannel.outOfChannelMode = null;
    env.PRIVY_APP_ID = undefined;
    env.PRIVY_APP_SECRET = undefined;
    providerFetch = stubProviderFetch();
    await seedScope();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    env.PRIVY_APP_ID = original.appId;
    env.PRIVY_APP_SECRET = original.appSecret;
  });

  it("logs an unavailable exact Config admission without Provider access", async () => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    const custodyWalletId = `cwlt_${config.id}`;
    await getDb(env)
      .prepare("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?")
      .bind(custodyWalletId)
      .run();
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.admitRuntimeExecution({
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        custodyWalletId,
      })
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "runtime_execution_unavailable" },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "sdp_api_custody_runtime_target_unavailable",
        organization_id: ORGANIZATION_ID,
        project_id: PROJECT_ID,
        provider: "privy",
        custody_mode: "managed",
        target_id: config.id,
        custody_wallet_id: custodyWalletId,
        reason: "runtime_execution_unavailable",
      }),
      "sdp_api_custody_runtime_target_unavailable"
    );
  });

  it("exposes exact admission through the tenant-scoped SigningService", async () => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    const service = createSigningService(
      env,
      createTenantScope({ organizationId: ORGANIZATION_ID, projectId: PROJECT_ID })
    );

    await expect(
      service.admitRuntimeExecution(ORGANIZATION_ID, PROJECT_ID, `cwlt_${config.id}`)
    ).resolves.toBeUndefined();
    expect(() =>
      service.admitRuntimeExecution("org_foreign", PROJECT_ID, `cwlt_${config.id}`)
    ).toThrow(TenantScopeViolationError);
    expect(() =>
      service.getTransactionSignerForWalletRecord(
        "org_foreign",
        PROJECT_ID,
        `cwlt_${config.id}`,
        "payments.transfer"
      )
    ).toThrow(TenantScopeViolationError);
  });

  it("admits an active Connection wallet without reading credentials", async () => {
    const connection = await seedConnection(DEFAULT_CONNECTION);
    const read = mockStoredCredentialRead();
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.admitRuntimeExecution({
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        custodyWalletId: `cwlt_${connection.id}`,
      })
    ).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["config", "connection"] as const)(
    "rejects exact %s admission when the custody provider entitlement is revoked",
    async (owner) => {
      const wallet =
        owner === "config"
          ? await seedConfig({ provider: "privy", projectId: PROJECT_ID })
          : await seedConnection(DEFAULT_CONNECTION);
      await setPrivyEntitlement(false);
      const read = mockStoredCredentialRead();
      const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

      await expect(
        targets.admitRuntimeExecution({
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          custodyWalletId: `cwlt_${wallet.id}`,
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
      expect(read).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("hides a missing exact wallet", async () => {
    await seedConnection(DEFAULT_CONNECTION);
    const read = mockStoredCredentialRead();
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.admitRuntimeExecution({
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        custodyWalletId: "cwlt_missing",
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
    expect(read).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "sdp_api_custody_runtime_target_unavailable",
        organization_id: ORGANIZATION_ID,
        project_id: PROJECT_ID,
        custody_wallet_id: "cwlt_missing",
        reason: "exact_wallet_not_found",
      }),
      "sdp_api_custody_runtime_target_unavailable"
    );
  });

  describe("money admission at the custody signer", () => {
    async function signerFor(custodyWalletId: string, movement: MovementId) {
      const signer = await new CustodyRuntimeTargets(
        getDb(env),
        env,
        new Map()
      ).getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        custodyWalletId,
        movement,
        createConfigAdapterFactory(CONFIG_PUBLIC_KEY)
      );
      assertIsTransactionPartialSigner(signer);
      return signer;
    }

    it("refuses to sign a start for a deleted organization's retained Config wallet, and still signs an exit", async () => {
      const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
      await getDb(env)
        .prepare("UPDATE organizations SET status = 'deleted' WHERE id = ?")
        .bind(ORGANIZATION_ID)
        .run();

      // The wallet still resolves (work that only confirms keeps working)…
      const start = await signerFor(`cwlt_${config.id}`, "payments.transfer");
      expect(start.address).toBe(CONFIG_PUBLIC_KEY);
      // …but a start is refused the moment it is asked to sign.
      await expect(start.signTransactions([])).rejects.toBeInstanceOf(MoneyMovementRefusedError);
      await expect(start.signTransactions([])).rejects.toMatchObject({
        reason: "organization_inactive",
      });

      const exit = await signerFor(`cwlt_${config.id}`, "recurring.cancel");
      await expect(exit.signTransactions([])).resolves.toEqual([]);
    });

    it("signs a start for an active organization, as a live member of the project", async () => {
      const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
      const db = getDb(env);
      await db.batch([
        db
          .prepare(
            `INSERT INTO organization_members (id, organization_id, user_id, role, status)
             VALUES ('om_runtime_targets', ?, ?, 'admin', 'active')`
          )
          .bind(ORGANIZATION_ID, USER_ID),
        db
          .prepare(
            `INSERT INTO project_members (id, project_id, user_id)
             VALUES ('pm_runtime_targets', ?, ?) ON CONFLICT DO NOTHING`
          )
          .bind(PROJECT_ID, USER_ID),
      ]);

      const start = await signerFor(`cwlt_${config.id}`, "payments.transfer");
      const asMember = <T>(fn: () => Promise<T>) =>
        runAsMoneyPrincipal({ kind: "member", userId: USER_ID }, fn);

      // A start signs only for an authenticated principal.
      await expect(asMember(() => start.signTransactions([]))).resolves.toEqual([]);

      // Removed from the project after ingress, the member's in-flight start
      // gets no custody signature; an exit still signs.
      await db
        .prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = ?")
        .bind(PROJECT_ID, USER_ID)
        .run();
      await expect(asMember(() => start.signTransactions([]))).rejects.toMatchObject({
        reason: "principal_not_live",
      });
      const exit = await signerFor(`cwlt_${config.id}`, "recurring.cancel");
      await expect(asMember(() => exit.signTransactions([]))).resolves.toEqual([]);
    });
  });

  it("answers a missing exact wallet on the signer path with WALLET_NOT_FOUND", async () => {
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        "cwlt_missing",
        "payments.transfer",
        createConfigAdapterFactory(CONFIG_PUBLIC_KEY)
      )
    ).rejects.toMatchObject({ code: "WALLET_NOT_FOUND" });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "sdp_api_custody_runtime_target_unavailable",
        organization_id: ORGANIZATION_ID,
        project_id: PROJECT_ID,
        custody_wallet_id: "cwlt_missing",
        reason: "exact_wallet_not_found",
      }),
      "sdp_api_custody_runtime_target_unavailable"
    );
  });

  it.each(["wallet", "connection", "credential"] as const)(
    "reports an inactive exact Connection %s as runtime-unavailable",
    async (inactiveOwner) => {
      const connection = await seedConnection(DEFAULT_CONNECTION);
      if (inactiveOwner === "wallet") {
        await getDb(env)
          .prepare("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?")
          .bind(`cwlt_${connection.id}`)
          .run();
      } else if (inactiveOwner === "connection") {
        await getDb(env)
          .prepare(
            `UPDATE custody_connections
             SET status = 'deactivated', deactivated_at = sdp_iso_now()
             WHERE id = ?`
          )
          .bind(connection.id)
          .run();
      } else {
        await getDb(env)
          .prepare("UPDATE provider_credentials SET status = 'retired' WHERE id = ?")
          .bind(connection.credentialId)
          .run();
      }
      const read = mockStoredCredentialRead();
      const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
      const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

      await expect(
        targets.admitRuntimeExecution({
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          custodyWalletId: `cwlt_${connection.id}`,
        })
      ).rejects.toMatchObject({
        code: "CONFLICT",
        statusCode: 409,
        details: { reason: "runtime_execution_unavailable" },
      });
      expect(read).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "sdp_api_custody_runtime_target_unavailable",
          organization_id: ORGANIZATION_ID,
          project_id: PROJECT_ID,
          provider: "privy",
          custody_mode: "byok",
          target_id: connection.id,
          custody_wallet_id: `cwlt_${connection.id}`,
          reason: "connection_unusable",
        }),
        "sdp_api_custody_runtime_target_unavailable"
      );
    }
  );

  it("rechecks an exact Connection immediately before reading credentials", async () => {
    const connection = await seedConnection(DEFAULT_CONNECTION);
    const read = mockStoredCredentialRead();
    const getConfigAdapter = createConfigAdapterFactory(CONFIG_PUBLIC_KEY);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await targets.admitRuntimeExecution({
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      custodyWalletId: `cwlt_${connection.id}`,
    });
    await getDb(env)
      .prepare("UPDATE provider_credentials SET status = 'retired' WHERE id = ?")
      .bind(connection.credentialId)
      .run();

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${connection.id}`,
        "payments.transfer",
        getConfigAdapter
      )
    ).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
      details: { reason: "runtime_execution_unavailable" },
    });
    expect(read).not.toHaveBeenCalled();
    expect(getConfigAdapter).not.toHaveBeenCalled();
  });

  it("rechecks Connection entitlement before cached exact signer resolution", async () => {
    const connection = await seedConnection(DEFAULT_CONNECTION);
    const read = mockStoredCredentialRead();
    const getConfigAdapter = createConfigAdapterFactory(CONFIG_PUBLIC_KEY);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await targets.admitRuntimeExecution({
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      custodyWalletId: `cwlt_${connection.id}`,
    });
    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${connection.id}`,
        "payments.transfer",
        getConfigAdapter
      )
    ).resolves.toMatchObject({ address: CONNECTION_PUBLIC_KEY });
    expect(read).toHaveBeenCalledOnce();

    await setPrivyEntitlement(false);

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${connection.id}`,
        "payments.transfer",
        getConfigAdapter
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    expect(read).toHaveBeenCalledOnce();
    expect(getConfigAdapter).not.toHaveBeenCalled();
  });

  it("rechecks Config entitlement before exact signer resolution", async () => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    const getConfigAdapter = createConfigAdapterFactory(CONFIG_PUBLIC_KEY);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${config.id}`,
        "payments.transfer",
        getConfigAdapter
      )
    ).resolves.toMatchObject({ address: CONFIG_PUBLIC_KEY });
    await setPrivyEntitlement(false);

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${config.id}`,
        "payments.transfer",
        getConfigAdapter
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    expect(getConfigAdapter).toHaveBeenCalledOnce();
  });

  it("signs with an exact secondary wallet of a Connection whose first wallet is inactive", async () => {
    const connection = await seedConnection(DEFAULT_CONNECTION);
    const custodyWalletId = `cwlt_${connection.id}_secondary`;
    await insertTestCustodyWalletRow(getDb(env), {
      id: custodyWalletId,
      owner: { kind: "connection", custodyConnectionId: connection.id },
      walletId: `${connection.walletId}_secondary`,
      publicKey: SECOND_CONNECTION_PUBLIC_KEY,
      label: null,
      purpose: "transfer",
      status: "active",
    });
    await getDb(env)
      .prepare("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?")
      .bind(`cwlt_${connection.id}`)
      .run();
    const read = mockStoredCredentialRead();
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.admitRuntimeExecution({
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        custodyWalletId,
      })
    ).resolves.toBeUndefined();
    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        custodyWalletId,
        "payments.transfer",
        createConfigAdapterFactory(CONFIG_PUBLIC_KEY)
      )
    ).resolves.toMatchObject({ address: SECOND_CONNECTION_PUBLIC_KEY });
    expect(read).toHaveBeenCalledOnce();
  });

  it("reports an inactive exact Config as runtime-unavailable", async () => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    await getDb(env)
      .prepare("UPDATE custody_configs SET status = 'inactive' WHERE id = ?")
      .bind(config.id)
      .run();
    vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.admitRuntimeExecution({
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        custodyWalletId: `cwlt_${config.id}`,
      })
    ).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
      details: { reason: "runtime_execution_unavailable" },
    });
  });

  it("keeps inactive wallet rows out of the public wallet-record resolver", async () => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    await getDb(env)
      .prepare("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?")
      .bind(`cwlt_${config.id}`)
      .run();
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.resolve({
        kind: "wallet_record",
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        custodyWalletId: `cwlt_${config.id}`,
      })
    ).resolves.toBeNull();
  });

  it("rechecks an exact Config wallet before constructing its signer", async () => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    const getConfigAdapter = createConfigAdapterFactory(CONFIG_PUBLIC_KEY);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await targets.admitRuntimeExecution({
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      custodyWalletId: `cwlt_${config.id}`,
    });
    await getDb(env)
      .prepare("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?")
      .bind(`cwlt_${config.id}`)
      .run();

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${config.id}`,
        "payments.transfer",
        getConfigAdapter
      )
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "runtime_execution_unavailable" },
    });
    expect(getConfigAdapter).not.toHaveBeenCalled();
  });

  it("refuses a recurring collection from a DvP settlement authority wallet before constructing its signer", async () => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    await getDb(env)
      .prepare("UPDATE custody_wallets SET purpose = 'dvp_settlement_authority' WHERE id = ?")
      .bind(`cwlt_${config.id}`)
      .run();
    const getConfigAdapter = createConfigAdapterFactory(CONFIG_PUBLIC_KEY);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${config.id}`,
        "recurring.collect",
        getConfigAdapter
      )
    ).rejects.toStrictEqual(new MoneyMovementRefusedError("wallet_purpose"));
    expect(getConfigAdapter).not.toHaveBeenCalled();
  });

  it("rejects an exact signer whose address does not match the wallet row", async () => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${config.id}`,
        "payments.transfer",
        createConfigAdapterFactory(CONNECTION_PUBLIC_KEY)
      )
    ).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
      details: { reason: "runtime_execution_unavailable" },
    });
  });

  it("resolves an exact Connection without falling back to Config", async () => {
    await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    const connection = await seedConnection(DEFAULT_CONNECTION);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.resolve({
        kind: "connection",
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        connectionId: connection.id,
      })
    ).resolves.toMatchObject({
      kind: "connection",
      connectionId: connection.id,
      isRuntimeAvailable: true,
    });
    await expect(
      targets.resolve({
        kind: "connection",
        organizationId: ORGANIZATION_ID,
        projectId: "prj_foreign",
        connectionId: connection.id,
      })
    ).resolves.toBeNull();
  });

  it("creates a wallet under an active Connection", async () => {
    const connection = await seedConnection(DEFAULT_CONNECTION);
    const read = mockStoredCredentialRead();
    const provisionPrivyWallet = vi
      .spyOn(custodyProvisioning, "provisionPrivyWallet")
      .mockResolvedValueOnce({
        walletId: "runtime_targets_created",
        address: SECOND_CONNECTION_PUBLIC_KEY,
      });
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    const wallet = await targets.createConnectionWallet({
      auditContext: createAuditContext(),
      creationReason: "wallet_api",
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
      connectionId: connection.id,
      label: "Created",
      purpose: "transfer",
    });

    expect(wallet).toEqual({
      id: expect.stringMatching(/^cwlt_/),
      custodyConnectionId: connection.id,
      isRuntimeExecutionAllowed: true,
      walletId: "privy_runtime_targets_created",
      publicKey: SECOND_CONNECTION_PUBLIC_KEY,
      label: "Created",
      purpose: "transfer",
      status: "active",
      createdAt: expect.any(String),
    });
    expect(read).toHaveBeenCalledOnce();
    expect(provisionPrivyWallet).toHaveBeenCalledExactlyOnceWith(
      env,
      { credentialRequest: true },
      STORED_PRIVY_APP
    );
    expect(await getCustodyWalletRow(wallet.id)).toMatchObject({
      custody_connection_id: connection.id,
      custody_config_id: null,
      wallet_id: "privy_runtime_targets_created",
      status: "active",
    });
  });

  it.each(
    CUSTODY_CONNECTION_LIFECYCLES.filter(
      (lifecycle): lifecycle is UnavailableConnectionLifecycle => lifecycle !== "active"
    )
  )("refuses wallet creation under a %s Connection before any Provider call", async (lifecycle) => {
    const connection = await seedConnectionInLifecycle(lifecycle);
    const read = mockStoredCredentialRead();
    const provisionPrivyWallet = vi.spyOn(custodyProvisioning, "provisionPrivyWallet");
    const walletRowsBefore = await getConnectionWalletRows(connection.id);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.createConnectionWallet({
        auditContext: createAuditContext(),
        creationReason: "wallet_api",
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        connectionId: connection.id,
        label: "Refused",
        purpose: "transfer",
      })
    ).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
      message: "Custody Connection is unavailable",
    });
    expect(read).not.toHaveBeenCalled();
    expect(provisionPrivyWallet).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await getConnectionWalletRows(connection.id)).toEqual(walletRowsBefore);
  });

  it("projects revoked entitlement on retained Config and Connection wallets", async () => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    const connection = await seedConnection(DEFAULT_CONNECTION);
    await setPrivyEntitlement(false);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    const wallets = await targets.listWallets({
      organizationId: ORGANIZATION_ID,
      projectId: PROJECT_ID,
    });
    expect(wallets.map((wallet) => [wallet.id, wallet.isRuntimeExecutionAllowed])).toEqual([
      [`cwlt_${config.id}`, false],
      [`cwlt_${connection.id}`, false],
    ]);
    await expect(
      targets.resolve({
        kind: "connection",
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        connectionId: connection.id,
      })
    ).resolves.toMatchObject({ kind: "connection", connectionId: connection.id });
  });

  it.each([
    null,
    "root",
    "mint_authority",
    "freeze_authority",
    "fee_payer",
    "transfer",
    "dvp_settlement_authority",
  ] as const)("projects the supported wallet purpose %s", async (purpose) => {
    const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
    await getDb(env)
      .prepare("UPDATE custody_wallets SET purpose = ? WHERE id = ?")
      .bind(purpose, `cwlt_${config.id}`)
      .run();
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.findOperationalWalletById({
        organizationId: ORGANIZATION_ID,
        projectId: PROJECT_ID,
        custodyWalletId: `cwlt_${config.id}`,
      })
    ).resolves.toMatchObject({ purpose });
  });

  it.each(["config", "connection"] as const)(
    "rejects an unknown wallet purpose from the %s projection",
    async (owner) => {
      const wallet =
        owner === "config"
          ? await seedConfig({ provider: "privy", projectId: PROJECT_ID })
          : await seedConnection(DEFAULT_CONNECTION);
      await getDb(env)
        .prepare("UPDATE custody_wallets SET purpose = 'unexpected' WHERE id = ?")
        .bind(`cwlt_${wallet.id}`)
        .run();
      const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

      await expect(
        targets.findOperationalWalletById({
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          custodyWalletId: `cwlt_${wallet.id}`,
        })
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR", statusCode: 500 });
    }
  );

  it("fails closed on an exact wallet of a pending Connection", async () => {
    const connection = await seedConnection({
      ...DEFAULT_CONNECTION,
      lastCheckStatus: "retry_unknown",
    });
    const read = mockStoredCredentialRead();
    const getConfigAdapter = createConfigAdapterFactory(CONFIG_PUBLIC_KEY);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${connection.id}`,
        "payments.transfer",
        getConfigAdapter
      )
    ).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
      details: { reason: "runtime_execution_unavailable" },
    });
    expect(read).not.toHaveBeenCalled();
    expect(getConfigAdapter).not.toHaveBeenCalled();
  });

  it("fails closed on an exact wallet of a Connection with no Provider Account fingerprint", async () => {
    const connection = await seedConnection(DEFAULT_CONNECTION);
    await getDb(env)
      .prepare("UPDATE custody_connections SET provider_account_fingerprint = NULL WHERE id = ?")
      .bind(connection.id)
      .run();
    const read = mockStoredCredentialRead();
    const getConfigAdapter = createConfigAdapterFactory(CONFIG_PUBLIC_KEY);
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${connection.id}`,
        "payments.transfer",
        getConfigAdapter
      )
    ).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
      details: { reason: "runtime_execution_unavailable" },
    });
    expect(read).not.toHaveBeenCalled();
    expect(getConfigAdapter).not.toHaveBeenCalled();
  });

  it.each(["config", "connection"] as const)(
    "never resolves a %s wallet from another project of the organization",
    async (owner) => {
      const wallet =
        owner === "config"
          ? await seedConfig({ provider: "privy", projectId: PROJECT_ID })
          : await seedConnection(DEFAULT_CONNECTION);
      const custodyWalletId = `cwlt_${wallet.id}`;
      const walletRowBefore = await getCustodyWalletRow(custodyWalletId);
      const read = mockStoredCredentialRead();
      const getConfigAdapter = createConfigAdapterFactory(CONFIG_PUBLIC_KEY);
      vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
      const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

      await expect(
        targets.resolve({
          kind: "wallet_record",
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          custodyWalletId,
        })
      ).resolves.toMatchObject({ kind: owner });
      await expect(
        targets.resolve({
          kind: "wallet_record",
          organizationId: ORGANIZATION_ID,
          projectId: OTHER_PROJECT_ID,
          custodyWalletId,
        })
      ).resolves.toBeNull();
      await expect(
        targets.resolve({
          kind: "wallet",
          organizationId: ORGANIZATION_ID,
          projectId: OTHER_PROJECT_ID,
          walletId: wallet.walletId,
        })
      ).resolves.toBeNull();
      await expect(
        targets.admitRuntimeExecution({
          organizationId: ORGANIZATION_ID,
          projectId: OTHER_PROJECT_ID,
          custodyWalletId,
        })
      ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
      await expect(
        targets.getTransactionSignerForWalletRecord(
          ORGANIZATION_ID,
          OTHER_PROJECT_ID,
          custodyWalletId,
          "payments.transfer",
          getConfigAdapter
        )
      ).rejects.toMatchObject({ code: "WALLET_NOT_FOUND" });
      expect(getConfigAdapter).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(await getCustodyWalletRow(custodyWalletId)).toEqual(walletRowBefore);
    }
  );

  it("reads the Credential secret again after its version rotates", async () => {
    const connection = await seedConnection(DEFAULT_CONNECTION);
    const custodyWalletId = `cwlt_${connection.id}`;
    const read = mockStoredCredentialRead();
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());
    const resolveSigner = () =>
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        custodyWalletId,
        "payments.transfer",
        createConfigAdapterFactory(CONFIG_PUBLIC_KEY)
      );

    await resolveSigner();
    expect(read).toHaveBeenCalledOnce();

    await getDb(env)
      .prepare(
        `UPDATE provider_credentials
         SET credential_version = credential_version + 1
         WHERE id = ?`
      )
      .bind(connection.credentialId)
      .run();

    await resolveSigner();
    expect(read).toHaveBeenCalledTimes(2);
  });

  describe("BYOK credential fence at the custody signer", () => {
    async function connectionSigner(custodyWalletId: string) {
      mockStoredCredentialRead();
      // An exit reads no admission facts, so the credential is the only gate.
      return exitSigner(custodyWalletId);
    }

    const CREDENTIAL_CHANGED = {
      code: "CONFLICT",
      statusCode: 409,
      message: "Custody Connection credential changed after the signer was resolved",
      details: { reason: "runtime_execution_unavailable" },
    };

    it("refuses to sign after the Connection rotates to a new credential", async () => {
      const connection = await seedConnection(DEFAULT_CONNECTION);
      const signer = await connectionSigner(`cwlt_${connection.id}`);
      vi.spyOn(getLogger(), "warn").mockImplementation(() => {});

      const rotatedId = `${connection.credentialId}_rotated`;
      await getDb(env).transaction(async (tx) => {
        await insertTestStoredProviderCredential(tx, {
          id: rotatedId,
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          provider: "privy",
          label: "Privy rotated",
          stored: { storageBackend: "encrypted_db", encryptedSecretPayload: "ciphertext" },
          displayMetadata: {},
          status: "active",
          credentialVersion: 2,
          rotatedFromProviderCredentialId: connection.credentialId,
          lastValidatedAt: null,
          deactivatedAt: null,
          createdBy: USER_ID,
        });
        await tx.execute("UPDATE custody_connections SET provider_credential_id = ? WHERE id = ?", [
          rotatedId,
          connection.id,
        ]);
      });

      await expect(
        signer.signTransactions([transactionFor(CONNECTION_PUBLIC_KEY)])
      ).rejects.toMatchObject(CREDENTIAL_CHANGED);
      expect(providerFetch).not.toHaveBeenCalled();
      expect(getLogger().warn).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: connection.id }),
        "custody_signer_credential_changed"
      );
    });

    it.each([
      ["changes version", "UPDATE provider_credentials SET credential_version = 2 WHERE id = ?"],
      [
        "is deactivated",
        "UPDATE provider_credentials SET status = 'deactivated', deactivated_at = sdp_iso_now() WHERE id = ?",
      ],
    ])("refuses to sign after the bound credential %s", async (_change, sql) => {
      const connection = await seedConnection(DEFAULT_CONNECTION);
      const signer = await connectionSigner(`cwlt_${connection.id}`);
      vi.spyOn(getLogger(), "warn").mockImplementation(() => {});

      await getDb(env).prepare(sql).bind(connection.credentialId).run();

      await expect(
        signer.signTransactions([transactionFor(CONNECTION_PUBLIC_KEY)])
      ).rejects.toMatchObject(CREDENTIAL_CHANGED);
      expect(providerFetch).not.toHaveBeenCalled();
    });

    it("leaves a Config wallet's signer without a credential fence", async () => {
      const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
      const connection = await seedConnection(DEFAULT_CONNECTION);
      const signer = await new CustodyRuntimeTargets(
        getDb(env),
        env,
        new Map()
      ).getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${config.id}`,
        "recurring.cancel",
        createConfigAdapterFactory(CONFIG_PUBLIC_KEY)
      );
      assertIsTransactionPartialSigner(signer);

      await getDb(env)
        .prepare("UPDATE provider_credentials SET credential_version = 2 WHERE id = ?")
        .bind(connection.credentialId)
        .run();

      await expect(signer.signTransactions([])).resolves.toEqual([]);
    });
  });

  it("returns a redacted unavailable error when the Credential secret cannot be read", async () => {
    const connection = await seedConnection(DEFAULT_CONNECTION);
    const read = vi.fn().mockRejectedValue(new Error("raw secret backend error"));
    vi.spyOn(credentialSecretStore, "createCredentialSecretStore").mockReturnValue({
      storageBackend: "encrypted_db",
      write: vi.fn(),
      read,
      destroyVersion: vi.fn(),
      predictFirstVersionRef: vi.fn(() => null),
    });
    const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

    await expect(
      targets.getTransactionSignerForWalletRecord(
        ORGANIZATION_ID,
        PROJECT_ID,
        `cwlt_${connection.id}`,
        "payments.transfer",
        createConfigAdapterFactory(CONFIG_PUBLIC_KEY)
      )
    ).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
      statusCode: 503,
      message: "Custody credential is temporarily unavailable",
    });
  });

  describe("signing a Privy wallet through the custody client", () => {
    it.each(["managed", "byok"] as const)(
      "signs a %s Privy wallet's transaction under the wallet row's address",
      async (mode) => {
        const wallet = await seedPrivyWallet(mode);
        const logged = recordLoggedEvents(["sdp_api_vendor_call"]);
        const signer = await exitSigner(wallet.custodyWalletId);
        // The address comes from the wallet row: building the signer asks Privy nothing.
        expect(signer.address).toBe(wallet.address);
        expect(providerFetch).not.toHaveBeenCalled();

        const transaction = transactionFor(wallet.address);
        const signature = await signBytes(wallet.keys.privateKey, transaction.messageBytes);
        providerFetch.mockResolvedValueOnce(
          Response.json(privySignedTransactionAnswer(transaction, { [wallet.address]: signature }))
        );

        await expect(signer.signTransactions([transaction])).resolves.toEqual([
          { [wallet.address]: signature },
        ]);
        expect(providerFetch).toHaveBeenCalledOnce();
        const request = new Request(...required(providerFetch.mock.calls[0]));
        expect(`${request.method} ${request.url}`).toBe(
          `POST https://api.privy.io/v1/wallets/${wallet.privyWalletId}/rpc`
        );
        expect(request.headers.get("authorization")).toBe(
          `Basic ${Buffer.from(`${wallet.app.appId}:${wallet.app.appSecret}`).toString("base64")}`
        );
        expect(request.headers.get("privy-app-id")).toBe(wallet.app.appId);
        expect(await request.json()).toEqual({
          chain_type: "solana",
          method: "signTransaction",
          params: { encoding: "base64", transaction: getBase64EncodedWireTransaction(transaction) },
        });
        expect(logged()).toEqual([
          [
            "info",
            expect.objectContaining({
              vendor: "privy",
              operation: "sign",
              outcome: "succeeded",
              custody_mode: mode,
              cluster: "devnet",
            }),
          ],
        ]);
      }
    );

    it("refuses a signature Privy returns over bytes other than the transaction's", async () => {
      const wallet = await seedPrivyWallet("byok");
      const signer = await exitSigner(wallet.custodyWalletId);
      const transaction = transactionFor(wallet.address);
      const otherBytes = await signBytes(
        wallet.keys.privateKey,
        new TextEncoder().encode("other bytes")
      );
      providerFetch.mockResolvedValueOnce(
        Response.json(privySignedTransactionAnswer(transaction, { [wallet.address]: otherBytes }))
      );

      const signing = signer.signTransactions([transaction]);

      await expect(signing).rejects.toBeInstanceOf(ProviderCallError);
      await expect(signing).rejects.toMatchObject({ kind: "invalid_signature" });
    });

    it("answers a Privy policy refusal as 422 CUSTODY_POLICY_REFUSED without Privy's wording", async () => {
      const wording = "Transfers to this recipient are denied by policy";
      const wallet = await seedPrivyWallet("managed");
      const signer = await exitSigner(wallet.custodyWalletId);
      providerFetch.mockResolvedValueOnce(
        Response.json({ code: "policy_violation", error: wording }, { status: 400 })
      );

      const refusal = await signer.signTransactions([transactionFor(wallet.address)]).then(
        () => {
          throw new Error("The refused transaction was signed");
        },
        (error: unknown) => error
      );

      expect(refusal).toMatchObject({
        code: "CUSTODY_POLICY_REFUSED",
        statusCode: 422,
        message: custodyPolicyRefusalMessage("privy"),
      });
      expect(inspect(refusal, { depth: null })).not.toContain(wording);
    });

    it("ends a Privy call that never answers with the signing network error", async () => {
      const wallet = await seedPrivyWallet("managed");
      const signer = await exitSigner(wallet.custodyWalletId);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      providerFetch.mockImplementationOnce(() => new Promise(() => {}));

      const failure = signer.signTransactions([transactionFor(wallet.address)]).then(
        () => {
          throw new Error("A call with no answer signed");
        },
        (error: unknown) => error
      );
      await providerRequestsReach(1);
      await vi.advanceTimersByTimeAsync(custodySigningTimeoutMs(env));
      const error = await failure;

      assert.instanceOf(error, SigningError);
      expect(error.code).toBe("NETWORK_ERROR");
    });

    it("answers a Privy call that fails to connect as an unexpected error, not the signing network error", async () => {
      const wallet = await seedPrivyWallet("managed");
      const signer = await exitSigner(wallet.custodyWalletId);
      const transport = new TypeError("fetch failed");
      providerFetch.mockRejectedValueOnce(transport);

      const error = await signer.signTransactions([transactionFor(wallet.address)]).then(
        () => {
          throw new Error("A call that failed to connect signed");
        },
        (error: unknown) => error
      );

      assert.instanceOf(error, ProviderCallError);
      expect(error.kind).toBe("no_answer");
      expect(error.cause).toBe(transport);
    });

    it("spaces a Connection's signing requests by its request delay", async () => {
      const wallet = await seedPrivyWallet("byok");
      await getDb(env).execute(
        "UPDATE custody_connections SET request_delay_ms = 175 WHERE id = ?",
        [DEFAULT_CONNECTION.id]
      );
      const signer = await exitSigner(wallet.custodyWalletId);
      const transaction = transactionFor(wallet.address);
      const signature = await signBytes(wallet.keys.privateKey, transaction.messageBytes);
      const answer = () =>
        Response.json(privySignedTransactionAnswer(transaction, { [wallet.address]: signature }));
      providerFetch.mockResolvedValueOnce(answer()).mockResolvedValueOnce(answer());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      const signing = signer.signTransactions([transaction, transaction]);
      await providerRequestsReach(1);
      await vi.advanceTimersByTimeAsync(174);
      expect(providerFetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);

      await expect(signing).resolves.toEqual([
        { [wallet.address]: signature },
        { [wallet.address]: signature },
      ]);
    });
  });

  it("signs a local wallet's transaction with the key its config holds", async () => {
    const config = await seedConfig({ provider: "local", projectId: PROJECT_ID });
    await getDb(env).execute("UPDATE custody_configs SET config_encrypted = ? WHERE id = ?", [
      JSON.stringify({ provider: "local", encryptedPrivateKey: "sealed-local-key" }),
      config.id,
    ]);
    const decrypt = vi
      .fn<CustodyCipher["decrypt"]>()
      .mockResolvedValue(
        getBase58Decoder().decode(
          new Uint8Array([...CONFIG_KEY_SEED, ...getAddressEncoder().encode(CONFIG_PUBLIC_KEY)])
        )
      );
    const signer = await new CustodyRuntimeTargets(
      getDb(env),
      env,
      new Map()
    ).getTransactionSignerForWalletRecord(
      ORGANIZATION_ID,
      PROJECT_ID,
      `cwlt_${config.id}`,
      "recurring.cancel",
      (organizationId, record) =>
        createSignerFromEncryptedConfig(
          { ...env, SDP_DEPLOYMENT_MODE: "self_hosted" },
          organizationId,
          record,
          { encrypt: vi.fn<CustodyCipher["encrypt"]>(), decrypt }
        )
    );
    assertIsTransactionPartialSigner(signer);
    const transaction = transactionFor(CONFIG_PUBLIC_KEY);

    await expect(signer.signTransactions([transaction])).resolves.toEqual([
      { [CONFIG_PUBLIC_KEY]: await signBytes(CONFIG_KEYS.privateKey, transaction.messageBytes) },
    ]);
    expect(decrypt).toHaveBeenCalledExactlyOnceWith(ORGANIZATION_ID, "sealed-local-key");
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["managed", "config"],
    ["byok", "connection"],
  ] as const)(
    "refuses exact admission of a %s wallet whose pair is out of channel",
    async (mode, owner) => {
      const wallet =
        owner === "config"
          ? await seedConfig({ provider: "privy", projectId: PROJECT_ID })
          : await seedConnection(DEFAULT_CONNECTION);
      custodyReleaseChannel.outOfChannelMode = mode;
      const read = mockStoredCredentialRead();
      const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

      await expect(
        targets.admitRuntimeExecution({
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          custodyWalletId: `cwlt_${wallet.id}`,
        })
      ).rejects.toMatchObject(channelRefusal(mode));
      expect(read).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["managed", "config"],
    ["byok", "connection"],
  ] as const)(
    "refuses the record-path signer for a %s wallet whose pair is out of channel",
    async (mode, owner) => {
      const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
      const connection = await seedConnection(DEFAULT_CONNECTION);
      const targetId = owner === "config" ? config.id : connection.id;
      const custodyWalletId = `cwlt_${targetId}`;
      custodyReleaseChannel.outOfChannelMode = mode;
      const read = mockStoredCredentialRead();
      const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
      const getConfigAdapter = createConfigAdapterFactory(CONFIG_PUBLIC_KEY);
      const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

      await expect(
        targets.getTransactionSignerForWalletRecord(
          ORGANIZATION_ID,
          PROJECT_ID,
          custodyWalletId,
          "payments.transfer",
          getConfigAdapter
        )
      ).rejects.toMatchObject(channelRefusal(mode));
      expect(read).not.toHaveBeenCalled();
      expect(getConfigAdapter).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "sdp_api_custody_runtime_target_unavailable",
          organization_id: ORGANIZATION_ID,
          project_id: PROJECT_ID,
          provider: "privy",
          custody_mode: mode,
          target_id: targetId,
          custody_wallet_id: custodyWalletId,
          reason: "not_in_release_channel",
        }),
        "sdp_api_custody_runtime_target_unavailable"
      );
    }
  );

  it.each(["managed", "byok"] as const)(
    "lists wallets whose pair is out of channel as not executable (%s out)",
    async (mode) => {
      const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
      const connection = await seedConnection(DEFAULT_CONNECTION);
      custodyReleaseChannel.outOfChannelMode = mode;
      const targets = new CustodyRuntimeTargets(getDb(env), env, new Map());

      await expect(
        targets.listWallets({
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
        })
      ).resolves.toEqual([
        {
          id: `cwlt_${config.id}`,
          custodyConfigId: config.id,
          provider: "privy",
          isRuntimeExecutionAllowed: mode !== "managed",
          walletId: config.walletId,
          publicKey: CONFIG_PUBLIC_KEY,
          label: null,
          purpose: "transfer",
          status: "active",
          createdAt: expect.any(String),
        },
        {
          id: `cwlt_${connection.id}`,
          custodyConnectionId: connection.id,
          provider: "privy",
          isRuntimeExecutionAllowed: mode !== "byok",
          walletId: connection.walletId,
          publicKey: CONNECTION_PUBLIC_KEY,
          label: null,
          purpose: "transfer",
          status: "active",
          createdAt: expect.any(String),
        },
      ]);
    }
  );
});

function channelRefusal(mode: CustodyMode) {
  return {
    code: "FORBIDDEN",
    statusCode: 403,
    message: custodyProviderNotInReleaseChannel("privy", mode).message,
    details: { reason: "custody_provider_not_in_release_channel" },
  };
}

async function seedScope(): Promise<void> {
  await getDb(env).batch([
    getDb(env)
      .prepare(
        `INSERT INTO organizations (id, name, slug, tier, status)
         VALUES (?, 'Runtime targets', 'runtime-targets', 'individual', 'active')`
      )
      .bind(ORGANIZATION_ID),
    getDb(env)
      .prepare(
        `INSERT INTO users (id, email, email_verified, status)
         VALUES (?, 'runtime-targets@example.com', 1, 'active')`
      )
      .bind(USER_ID),
  ]);
  await seedDefaultProjects(getDb(env), {
    organizationId: ORGANIZATION_ID,
    createdBy: USER_ID,
    members: [],
    ids: { sandbox: PROJECT_ID, production: OTHER_PROJECT_ID },
  });
}

async function seedConfig(params: {
  provider: CustodyProvider;
  projectId: string;
}): Promise<{ id: string; walletId: string }> {
  const id = `cust_runtime_${params.provider}_${params.projectId}`;
  // Stored as SDP stores provider wallet ids, under the provider's prefix.
  const walletId = `${params.provider}_wallet_${params.projectId}`;
  await seedTestCustodyRows(env, {
    configs: [
      {
        id,
        organizationId: ORGANIZATION_ID,
        projectId: params.projectId,
        provider: params.provider,
        configEncrypted: JSON.stringify({ provider: params.provider }),
        status: "active",
      },
    ],
    wallets: [
      {
        id: `cwlt_${id}`,
        owner: { kind: "config", custodyConfigId: id },
        walletId,
        publicKey: CONFIG_PUBLIC_KEY,
        label: null,
        purpose: "transfer",
        status: "active",
      },
    ],
  });
  return { id, walletId };
}

async function seedConnection(
  seed: ConnectionSeed
): Promise<{ id: string; credentialId: string; walletId: string }> {
  const walletId = `privy_${seed.id}`;
  const connection = {
    organizationId: ORGANIZATION_ID,
    projectId: PROJECT_ID,
    connectionId: seed.id,
    credentialId: seed.credentialId,
    createdBy: USER_ID,
    stored: { storageBackend: "encrypted_db", encryptedSecretPayload: "ciphertext" },
    providerAccountFingerprint: `sha256:${seed.credentialId}`,
    wallets: [
      {
        id: `cwlt_${seed.id}`,
        walletId,
        publicKey: CONNECTION_PUBLIC_KEY,
        label: null,
        purpose: "transfer",
        status: "active",
      },
    ],
  } satisfies Omit<
    Extract<TestByokConnectionSeed, { lastCheckStatus: "retry_unknown" }>,
    "lastCheckStatus"
  >;
  await getDb(env).transaction((tx) =>
    seedTestPrivyConnection(
      tx,
      seed.lastCheckStatus === "success"
        ? { ...connection, lastCheckStatus: "success", defaultCustodyWalletId: `cwlt_${seed.id}` }
        : { ...connection, lastCheckStatus: "retry_unknown" }
    )
  );
  return { id: seed.id, credentialId: seed.credentialId, walletId };
}

async function setPrivyEntitlement(entitled: boolean): Promise<void> {
  await getDb(env)
    .prepare("UPDATE organizations SET settings = ? WHERE id = ?")
    .bind(JSON.stringify({ providerOverrides: { custody: { privy: entitled } } }), ORGANIZATION_ID)
    .run();
}

type UnavailableConnectionLifecycle = Exclude<CustodyConnectionLifecycle, "active">;

/**
 * Seed a Connection in a lifecycle other than `active` exactly as the product leaves
 * it there: an unfinished installation owns no wallet, and a deactivated Connection
 * keeps the wallets it owned while active.
 * @param lifecycle - The lifecycle the Connection is in.
 * @returns The Connection's ID.
 */
async function seedConnectionInLifecycle(
  lifecycle: UnavailableConnectionLifecycle
): Promise<{ id: string }> {
  switch (lifecycle) {
    case "pending":
    case "checking":
    case "failed": {
      const installation = UNFINISHED_INSTALLATION_FACTS[lifecycle];
      const id = `cconn_runtime_targets_${lifecycle}`;
      const credentialId = `pcred_runtime_targets_${lifecycle}`;
      await getDb(env).transaction(async (tx) => {
        await insertTestStoredProviderCredential(tx, {
          id: credentialId,
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          provider: "privy",
          label: "Privy",
          stored: { storageBackend: "encrypted_db", encryptedSecretPayload: "ciphertext" },
          displayMetadata: {},
          status: installation.credentialStatus,
          credentialVersion: 1,
          rotatedFromProviderCredentialId: null,
          lastValidatedAt: null,
          deactivatedAt: null,
          createdBy: USER_ID,
        });
        await insertTestCustodyConnection(tx, {
          id,
          organizationId: ORGANIZATION_ID,
          projectId: PROJECT_ID,
          provider: "privy",
          credential: { id: credentialId, projectId: PROJECT_ID },
          status: lifecycle,
          setupMetadata: {},
          providerAccountFingerprint: null,
          lastCheckStatus: installation.lastCheckStatus,
          lastCheckAt: installation.lastCheckStatus === null ? null : new Date().toISOString(),
          lastCheckFailureCode: null,
          activatedAt: null,
          deactivatedAt: null,
          createdBy: USER_ID,
          createdAt: new Date().toISOString(),
        });
      });
      return { id };
    }
    case "deactivated": {
      const connection = await seedConnection(DEFAULT_CONNECTION);
      await getDb(env).execute(
        `UPDATE custody_connections
         SET status = 'deactivated', deactivated_at = sdp_iso_now()
         WHERE id = ?`,
        [connection.id]
      );
      return { id: connection.id };
    }
    default: {
      const unhandled: never = lifecycle;
      throw new Error(`Unhandled Connection lifecycle: ${String(unhandled)}`);
    }
  }
}

/**
 * Every wallet row owned by one Connection, by ID.
 * @param connectionId - The owning Connection.
 * @returns The Connection's wallet rows.
 */
async function getConnectionWalletRows(connectionId: string): Promise<Record<string, unknown>[]> {
  return getDb(env).queryMany(
    "SELECT * FROM custody_wallets WHERE custody_connection_id = ? ORDER BY id",
    [connectionId]
  );
}

/**
 * An API-key request context for the wallet-creation audit intent.
 * @returns The audit context.
 */
function createAuditContext(): Context<{ Bindings: Env }> {
  const auditContext = new Context<{ Bindings: Env }>(new Request("http://localhost/v1/wallets"), {
    env,
  });
  auditContext.set("apiKey", { ...AUDIT_API_KEY, walletAccess: { scope: "all" } });
  return auditContext;
}

async function getCustodyWalletRow(
  custodyWalletId: string
): Promise<Record<string, unknown> | null> {
  return getDb(env)
    .prepare("SELECT * FROM custody_wallets WHERE id = ?")
    .bind(custodyWalletId)
    .first();
}

function mockStoredCredentialRead() {
  const read = vi.fn().mockResolvedValue(STORED_PRIVY_APP);
  vi.spyOn(credentialSecretStore, "createCredentialSecretStore").mockReturnValue({
    storageBackend: "encrypted_db",
    write: vi.fn(),
    read,
    destroyVersion: vi.fn(),
    predictFirstVersionRef: vi.fn(() => null),
  });
  return read;
}

function createConfigAdapterFactory(signerAddress: string) {
  const adapter: SigningPort = {
    providerId: "privy",
    getTransactionSigner: vi.fn(async () => ({
      address: address(signerAddress),
      signTransactions: vi.fn(async () => []),
    })),
  };
  const makeSigner = keychainSigner(adapter, "privy");

  return vi.fn(async (_orgId: string, _config: SigningConfigRecord) => makeSigner);
}

interface SeededPrivyWallet {
  custodyWalletId: string;
  address: Address;
  keys: CryptoKeyPair;
  /** The wallet id Privy knows, without the prefix SDP stores. */
  privyWalletId: string;
  app: { appId: string; appSecret: string };
}

/**
 * Seed a Privy wallet whose key the test holds: a Managed Config wallet signing with the
 * deployment's Privy app, or a BYOK Connection wallet signing with the Connection's stored app.
 */
async function seedPrivyWallet(mode: CustodyMode): Promise<SeededPrivyWallet> {
  switch (mode) {
    case "managed": {
      env.PRIVY_APP_ID = MANAGED_PRIVY_APP.appId;
      env.PRIVY_APP_SECRET = MANAGED_PRIVY_APP.appSecret;
      const config = await seedConfig({ provider: "privy", projectId: PROJECT_ID });
      return {
        custodyWalletId: `cwlt_${config.id}`,
        address: CONFIG_PUBLIC_KEY,
        keys: CONFIG_KEYS,
        privyWalletId: "wallet_prj_runtime_targets",
        app: MANAGED_PRIVY_APP,
      };
    }
    case "byok": {
      const connection = await seedConnection(DEFAULT_CONNECTION);
      mockStoredCredentialRead();
      return {
        custodyWalletId: `cwlt_${connection.id}`,
        address: CONNECTION_PUBLIC_KEY,
        keys: CONNECTION_KEYS,
        privyWalletId: "cconn_runtime_targets",
        app: STORED_PRIVY_APP,
      };
    }
    default: {
      const unhandled: never = mode;
      throw new Error(`Unhandled custody mode: ${String(unhandled)}`);
    }
  }
}

/** The production signer for an exit, which needs no money principal to sign. */
async function exitSigner(custodyWalletId: string) {
  const signer = await createSigningService(env).getTransactionSignerForWalletRecord(
    ORGANIZATION_ID,
    PROJECT_ID,
    custodyWalletId,
    "recurring.cancel"
  );
  assertIsTransactionPartialSigner(signer);
  return signer;
}

function transactionFor(feePayer: Address) {
  return compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayer(feePayer, message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 100n },
          message
        )
    )
  );
}

/** Waits on real I/O, not the faked clock, until the provider has been sent `count` requests. */
async function providerRequestsReach(count: number): Promise<void> {
  while (providerFetch.mock.calls.length < count) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
