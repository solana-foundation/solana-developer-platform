import * as authPkg from "@sdp/private-channels/auth";
import { PrivateChannelError } from "@sdp/private-channels/errors";
import type { Action } from "@sdp/types/actions";
import { address } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import type { PrivateChannelInstanceRow } from "@/db/repositories/private-channel-instance.repository";
import type {
  PrivateChannelUserRow,
  PrivateChannelUserWithIdentityRow,
} from "@/db/repositories/private-channel-user.repository";
import * as repositoryFactory from "@/db/repositories/repository-factory";
import type { ApiKeyContext } from "@/lib/auth";
import { runAsMoneyPrincipal } from "@/lib/money-principal";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { inSandboxScope } from "@/test/helpers/cluster-rpc";
import { env } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import * as gatewayAuth from "./auth/gateway-auth";
import * as spcSession from "./auth/spc-session";
import {
  deletePrivateChannelWallet,
  revokePrivateChannelPrincipalWallets,
  verifyPrivateChannelWallet as verifyPrivateChannelWalletUnscoped,
} from "./wallets";

/** Verification signs a start, so it runs as the caller, as the auth middleware sets it. */
function verifyPrivateChannelWallet(
  ...args: Parameters<typeof verifyPrivateChannelWalletUnscoped>
): ReturnType<typeof verifyPrivateChannelWalletUnscoped> {
  const caller = args[1];
  return inSandboxScope(() =>
    runAsMoneyPrincipal(
      caller.apiKeyId
        ? { kind: "api_key", apiKeyId: caller.apiKeyId }
        : { kind: "member", userId: caller.userId ?? "" },
      () => verifyPrivateChannelWalletUnscoped(...args)
    )
  );
}

const PUBKEY = address("So11111111111111111111111111111111111111112");

const WALLET_ID = "wal_1";

const auth: ApiKeyContext = {
  id: "usr_test_pc_wallet",
  organizationId: "org_test_pc_wallet",
  projectId: "prj_1",
  userId: "usr_test_pc_wallet",
  apiKeyId: null,
  authType: "clerk",
  role: "admin",
  grants: null,
  environment: "sandbox",
  walletAccess: { scope: "all" } as const,
};

const keyAuth: ApiKeyContext = {
  ...auth,
  id: "key_pc_verify",
  authType: "api_key",
  apiKeyId: "key_pc_verify",
  userId: null,
  grants: ALL_API_KEY_GRANTS,
  role: null,
};

const instance = {
  id: "pci_1",
  organization_id: "org_test_pc_wallet",
  project_id: "prj_1",
  auth_url: "http://auth.local:8903",
} as unknown as PrivateChannelInstanceRow;

const pcUser = {
  id: "pcu_1",
  instance_id: "pci_1",
  disabled_at: null,
} as unknown as PrivateChannelUserRow;

const originalPrivy = { appId: env.PRIVY_APP_ID, appSecret: env.PRIVY_APP_SECRET };

let client: {
  challengeWallet: ReturnType<typeof vi.fn>;
  verifyWallet: ReturnType<typeof vi.fn>;
  deleteWallet: ReturnType<typeof vi.fn>;
  login: ReturnType<typeof vi.fn>;
};

let verifiedRepo: {
  upsert: ReturnType<typeof vi.fn>;
  recordPendingRevocation: ReturnType<typeof vi.fn>;
  listPendingRevocations: ReturnType<typeof vi.fn>;
  deletePendingRevocation: ReturnType<typeof vi.fn>;
  deleteByUserInstanceAndPubkey: ReturnType<typeof vi.fn>;
  findByInstanceAndPubkey: ReturnType<typeof vi.fn>;
  listByUserAndInstance: ReturnType<typeof vi.fn>;
};

let principalRepo: {
  findDefaultPrincipal: ReturnType<typeof vi.fn>;
  getById: ReturnType<typeof vi.fn>;
};

beforeEach(async () => {
  await seedTestDatabase(env);
  env.PRIVY_APP_ID = "pc-verification-app";
  env.PRIVY_APP_SECRET = "pc-verification-secret";
  const db = getDb(env);
  await db.batch([
    db.prepare(
      "INSERT INTO organizations (id, name, slug, tier, status) VALUES ('org_test_pc_wallet', 'PC', 'pc-verify', 'enterprise', 'active')"
    ),
    db.prepare(
      "INSERT INTO users (id, email, status) VALUES ('usr_test_pc_wallet', 'pc-verify@example.com', 'active')"
    ),
    db.prepare(
      "INSERT INTO organization_members (id, organization_id, user_id, role, status) VALUES ('om_pc_wallet', 'org_test_pc_wallet', 'usr_test_pc_wallet', 'admin', 'active')"
    ),
    db.prepare(
      "INSERT INTO projects (id, organization_id, name, slug, environment, status, created_by) VALUES ('prj_1', 'org_test_pc_wallet', 'PC', 'pc-verify', 'sandbox', 'active', 'usr_test_pc_wallet')"
    ),
    // The member's project scope, which the custody signer re-reads (SOLA9-790).
    db.prepare(
      "INSERT INTO project_members (id, project_id, user_id) VALUES ('pm_pc_wallet', 'prj_1', 'usr_test_pc_wallet')"
    ),
    db.prepare(
      "INSERT INTO custody_configs (id, organization_id, project_id, provider, config_encrypted, status) VALUES ('cfg_verify', 'org_test_pc_wallet', 'prj_1', 'privy', '{}', 'active')"
    ),
    db
      .prepare(
        "INSERT INTO custody_wallets (id, custody_config_id, wallet_id, public_key, status) VALUES ('cw_verify', 'cfg_verify', ?, ?, 'active')"
      )
      .bind(WALLET_ID, PUBKEY),
    db
      .prepare(`INSERT INTO api_keys
      (id, organization_id, project_id, created_by, name, key_prefix, key_hash, grants, status)
      VALUES ('key_pc_verify', 'org_test_pc_wallet', 'prj_1', 'usr_test_pc_wallet', 'PC verification', 'pcverify', 'pcverify', ?, 'active')`)
      .bind(ALL_API_KEY_GRANTS),
  ]);
  verifiedRepo = {
    upsert: vi.fn().mockResolvedValue({
      id: "pcvw_1",
      wallet_id: WALLET_ID,
      pubkey: PUBKEY,
      verified_at: "2026-07-20T00:00:00Z",
    }),
    recordPendingRevocation: vi.fn().mockResolvedValue({
      id: "pcvw_cleanup",
      wallet_id: WALLET_ID,
      pubkey: PUBKEY,
    }),
    listPendingRevocations: vi.fn().mockResolvedValue([]),
    deletePendingRevocation: vi.fn().mockResolvedValue(false),
    deleteByUserInstanceAndPubkey: vi.fn().mockResolvedValue(true),
    findByInstanceAndPubkey: vi.fn().mockResolvedValue({
      id: "pcvw_1",
      organization_id: "org_test_pc_wallet",
      project_id: "prj_1",
      user_id: "pcu_1",
      instance_id: "pci_1",
      wallet_id: WALLET_ID,
      pubkey: PUBKEY,
    }),
    listByUserAndInstance: vi.fn().mockResolvedValue([]),
  };
  principalRepo = {
    findDefaultPrincipal: vi.fn().mockResolvedValue(pcUser),
    getById: vi.fn().mockResolvedValue(pcUser),
  };
  client = {
    challengeWallet: vi
      .fn()
      .mockResolvedValue({ message: "sign me", nonce: "n1", expires_at: "l" }),
    verifyWallet: vi.fn().mockResolvedValue({ pubkey: PUBKEY, created_at: "x" }),
    deleteWallet: vi.fn().mockResolvedValue(undefined),
    login: vi.fn(),
  };
  vi.spyOn(repositoryFactory, "createPrivateChannelInstanceRepository").mockReturnValue({
    getActiveByProject: vi.fn().mockResolvedValue(instance),
  } as never);
  vi.spyOn(repositoryFactory, "createPrivateChannelUserRepository").mockReturnValue({
    ...principalRepo,
  } as never);
  vi.spyOn(repositoryFactory, "createPrivateChannelVerifiedWalletRepository").mockReturnValue(
    verifiedRepo as never
  );
  vi.spyOn(authPkg, "createAuthClient").mockReturnValue(client as never);
  vi.spyOn(spcSession, "getSpcSession").mockResolvedValue({ token: "jwt", username: "u" });
});

afterEach(() => {
  vi.restoreAllMocks();
  env.PRIVY_APP_ID = originalPrivy.appId;
  env.PRIVY_APP_SECRET = originalPrivy.appSecret;
});

describe("verifyPrivateChannelWallet", () => {
  // A Privy custody signer signs transactions only, so it cannot answer the SPC challenge.
  it("refuses a wallet whose custody signer cannot sign messages before opening a session", async () => {
    await expect(
      verifyPrivateChannelWallet(env, keyAuth, "prj_1", WALLET_ID)
    ).rejects.toMatchObject({
      code: "SIGNING_FAILED",
    });
    expect(spcSession.getSpcSession).not.toHaveBeenCalled();
    expect(client.challengeWallet).not.toHaveBeenCalled();
    expect(verifiedRepo.upsert).not.toHaveBeenCalled();
  });
  it.each<[Action[]]>([[[]], [["private_channels.read"]]])(
    "refuses a key whose grants lack private_channels.execute: %j",
    async (grants) => {
      await expect(
        verifyPrivateChannelWallet(env, { ...keyAuth, grants }, "prj_1", WALLET_ID)
      ).rejects.toMatchObject({ code: "INSUFFICIENT_PERMISSIONS" });
      expect(client.challengeWallet).not.toHaveBeenCalled();
    }
  );
  it("rejects a missing custody wallet before opening the session or challenge", async () => {
    await expect(
      verifyPrivateChannelWallet(env, auth, "prj_1", "wal_missing")
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(spcSession.getSpcSession).not.toHaveBeenCalled();
    expect(client.challengeWallet).not.toHaveBeenCalled();
  });
});

describe("deletePrivateChannelWallet", () => {
  it("authenticates as the identity that owns a non-default wallet", async () => {
    const openSpy = vi.spyOn(gatewayAuth, "openSpcAuthContext");
    const selectedPrincipal = {
      ...pcUser,
      id: "pcu_treasury",
      is_default: false,
    } as PrivateChannelUserWithIdentityRow;
    verifiedRepo.findByInstanceAndPubkey.mockResolvedValue({
      id: "pcvw_treasury",
      organization_id: "org_test_pc_wallet",
      project_id: "prj_1",
      user_id: selectedPrincipal.id,
      instance_id: "pci_1",
      wallet_id: WALLET_ID,
      pubkey: PUBKEY,
    });
    principalRepo.getById.mockResolvedValue(selectedPrincipal);
    const { deleted } = await deletePrivateChannelWallet(env, auth, "prj_1", PUBKEY);
    expect(principalRepo.getById).toHaveBeenCalledWith(
      { organizationId: "org_test_pc_wallet", projectId: "prj_1" },
      selectedPrincipal.id
    );
    expect(openSpy).toHaveBeenCalledWith(
      env,
      "org_test_pc_wallet",
      "pci_1",
      selectedPrincipal,
      expect.anything()
    );
    expect(verifiedRepo.deleteByUserInstanceAndPubkey).toHaveBeenCalledWith(
      selectedPrincipal.id,
      "pci_1",
      PUBKEY
    );
    expect(deleted).toBe(true);
  });
  it("returns false without calling SPC when the local wallet mirror is absent", async () => {
    verifiedRepo.findByInstanceAndPubkey.mockResolvedValue(null);
    const { deleted } = await deletePrivateChannelWallet(env, auth, "prj_1", PUBKEY);
    expect(deleted).toBe(false);
    expect(client.deleteWallet).not.toHaveBeenCalled();
    expect(principalRepo.getById).not.toHaveBeenCalled();
  });
  it("swallows an SPC 'not associated' 400 and still removes the mirror row", async () => {
    client.deleteWallet.mockRejectedValue(
      new PrivateChannelError("BAD_REQUEST", "wallet not associated with this user")
    );
    const { deleted } = await deletePrivateChannelWallet(env, auth, "prj_1", PUBKEY);
    expect(client.deleteWallet).toHaveBeenCalledTimes(1);
    expect(verifiedRepo.deleteByUserInstanceAndPubkey).toHaveBeenCalledWith(
      "pcu_1",
      "pci_1",
      PUBKEY
    );
    expect(deleted).toBe(true);
  });
  it("on UNAUTHORIZED refreshes once and retries delete", async () => {
    vi.mocked(spcSession.getSpcSession)
      .mockResolvedValueOnce({ token: "stale", username: "u" })
      .mockResolvedValueOnce({ token: "fresh", username: "u" });
    client.deleteWallet
      .mockRejectedValueOnce(new PrivateChannelError("UNAUTHORIZED", "stale jwt"))
      .mockResolvedValueOnce(undefined);
    const { deleted } = await deletePrivateChannelWallet(env, auth, "prj_1", PUBKEY);
    expect(client.deleteWallet).toHaveBeenNthCalledWith(1, "stale", PUBKEY);
    expect(client.deleteWallet).toHaveBeenNthCalledWith(2, "fresh", PUBKEY);
    expect(deleted).toBe(true);
  });
  it("rethrows an SPC failure and does not remove the mirror row", async () => {
    client.deleteWallet.mockRejectedValue(new PrivateChannelError("AUTH_UNAVAILABLE", "down"));
    await expect(deletePrivateChannelWallet(env, auth, "prj_1", PUBKEY)).rejects.toMatchObject({
      code: "AUTH_UNAVAILABLE",
    });
    expect(verifiedRepo.deleteByUserInstanceAndPubkey).not.toHaveBeenCalled();
  });
});

describe("revokePrivateChannelPrincipalWallets", () => {
  it("removes every upstream wallet binding before deleting its mirrors", async () => {
    const secondPubkey = "11111111111111111111111111111111";
    verifiedRepo.listByUserAndInstance.mockResolvedValue([
      { user_id: "pcu_1", instance_id: "pci_1", pubkey: PUBKEY },
      { user_id: "pcu_1", instance_id: "pci_1", pubkey: secondPubkey },
    ]);
    const revoked = await revokePrivateChannelPrincipalWallets(env, auth, "prj_1", "pcu_1");
    expect(client.deleteWallet).toHaveBeenNthCalledWith(1, "jwt", PUBKEY);
    expect(client.deleteWallet).toHaveBeenNthCalledWith(2, "jwt", secondPubkey);
    expect(verifiedRepo.deleteByUserInstanceAndPubkey).toHaveBeenCalledTimes(2);
    expect(revoked).toEqual([PUBKEY, secondPubkey]);
  });
  it("retries pending revocations that do not have a verified-wallet mirror", async () => {
    verifiedRepo.listByUserAndInstance.mockResolvedValue([]);
    verifiedRepo.listPendingRevocations.mockResolvedValue([
      { user_id: "pcu_1", instance_id: "pci_1", pubkey: PUBKEY },
    ]);
    verifiedRepo.deletePendingRevocation.mockResolvedValue(true);
    await expect(
      revokePrivateChannelPrincipalWallets(env, auth, "prj_1", "pcu_1")
    ).resolves.toEqual([PUBKEY]);
    expect(client.deleteWallet).toHaveBeenCalledWith("jwt", PUBKEY);
    expect(verifiedRepo.deletePendingRevocation).toHaveBeenCalledWith("pcu_1", "pci_1", PUBKEY);
  });
});
