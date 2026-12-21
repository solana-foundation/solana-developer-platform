import { runInClusterScope } from "@sdp/rpc/scope";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { type Address, address } from "@solana/kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import * as executionMode from "@/services/custody/execution-mode";
import * as sponsorshipService from "@/services/sponsorship.service";
import type { Env } from "@/types/env";
import { createVaultDeadline } from "./vault-deadline";
import {
  isEarnPositionFeeSponsored,
  resolveVaultSponsorship,
  vaultFeeModeSchema,
  vaultRentPayer,
} from "./vault-sponsorship";

const resolveProjectSponsorshipScope = vi.fn();
const createSponsorshipFeePayment = vi.fn();

const SPONSOR = "4YhMUz8xDgHMPAevvfMpnJX9TJmw9DTNDA1sNWPRZG9q" as Address;

const WALLET_SCOPE = {
  environment: "sandbox",
  organizationId: "org_1",
  projectId: "prj_1",
  actor: { type: "wallet", id: "cwlt_1" },
} as const;

const MAINNET_KORA = {
  KORA_MAINNET_URL: "https://kora-mainnet.mock.invalid",
};

const OWNER = address("CXk2AMBfi3TwaEL2468s6zP8xq9NxTXjp9gjMgzeUynM");

function scope(env: Partial<Env> = {}) {
  return {
    env: {
      EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "true",
      KORA_DEVNET_URL: "https://kora-devnet.mock.invalid",
      ...env,
    } as Env,
    input: {
      organizationId: "org_1",
      projectId: "prj_1",
      walletId: "cwlt_1",
      owner: OWNER,
      deadline: createVaultDeadline(),
      movement: "earn.deposit" as const,
      provider: "kamino" as const,
    },
  };
}

/** The resolution as a movement on `environment`'s cluster runs it: inside that scope. */
function resolveIn(
  environment: SdpEnvironment,
  env: Env,
  input: Parameters<typeof resolveVaultSponsorship>[1]
) {
  return runInClusterScope({ projectId: input.projectId, environment }, () =>
    resolveVaultSponsorship(env, input)
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(executionMode, "custodyWalletExecutionProfile").mockResolvedValue({ mode: "sync" });
  vi.spyOn(sponsorshipService, "resolveProjectSponsorshipScope").mockImplementation(
    resolveProjectSponsorshipScope
  );
  vi.spyOn(sponsorshipService, "createSponsorshipFeePayment").mockImplementation(
    createSponsorshipFeePayment
  );
  resolveProjectSponsorshipScope.mockResolvedValue(WALLET_SCOPE);
  createSponsorshipFeePayment.mockReturnValue({
    getFeePayer: vi.fn().mockResolvedValue(SPONSOR),
  });
});

describe("resolveVaultSponsorship", () => {
  it.each(["earn.deposit", "earn.withdraw"] as const)(
    "keeps embedded Kamino %s aligned across networks",
    async (movement) => {
      const { env, input } = scope({
        ...MAINNET_KORA,
        EARN_EMBEDDED_SPONSORSHIP_PROJECT_IDS: "prj_1",
      });
      const embedded = { ...input, walletId: null, movement };
      for (const network of ["sandbox", "production"] as const) {
        expect(await resolveIn(network, env, embedded)).toMatchObject({
          kind: "sponsored",
          sponsor: SPONSOR,
        });
        expect(await resolveIn(network, env, { ...embedded, swapLeg: true })).toEqual({
          kind: "wallet-pays",
        });
        expect(
          await resolveIn(
            network,
            { ...env, EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "false" },
            embedded
          )
        ).toEqual({ kind: "wallet-pays" });
      }
      expect(
        await resolveIn(
          "production",
          { ...env, EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED: "true" },
          { ...embedded, swapLeg: true }
        )
      ).toMatchObject({ kind: "sponsored" });
    }
  );

  it("isolates embedded sponsorship from custody and shares the project quota across owners", async () => {
    const { env, input } = scope({ EARN_EMBEDDED_SPONSORSHIP_PROJECT_IDS: "prj_11, prj_1" });
    const embedded = { ...input, walletId: null };
    expect(await resolveIn("sandbox", env, embedded)).toMatchObject({
      kind: "sponsored",
      sponsor: SPONSOR,
    });
    expect(executionMode.custodyWalletExecutionProfile).not.toHaveBeenCalled();
    expect(resolveProjectSponsorshipScope).toHaveBeenCalledWith(env, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      actor: { type: "project", id: input.projectId },
    });
    expect(createSponsorshipFeePayment).toHaveBeenCalledWith(
      env,
      WALLET_SCOPE,
      "earn.deposit",
      { custodyWalletId: null },
      null
    );
    expect(await resolveIn("sandbox", env, { ...embedded, owner: SPONSOR })).toEqual({
      kind: "wallet-pays",
    });
  });
  it.each([undefined, "", "prj_11"])(
    "denies external owners without an exact grant (%s)",
    async (ids) => {
      const { env, input } = scope({ EARN_EMBEDDED_SPONSORSHIP_PROJECT_IDS: ids });
      expect(await resolveIn("sandbox", env, { ...input, walletId: null })).toEqual({
        kind: "wallet-pays",
      });
      expect(createSponsorshipFeePayment).not.toHaveBeenCalled();
    }
  );

  it("checks provider packet allowances and caller fee payer addresses", () => {
    const provider = { kind: "provider-executed", additionalTransactionBytes: 204 };
    expect(vaultFeeModeSchema.parse(provider)).toEqual(provider);
    for (const bytes of [-1, 0.1, undefined])
      expect(
        vaultFeeModeSchema.safeParse({ ...provider, additionalTransactionBytes: bytes }).success
      ).toBe(false);
    expect(
      vaultFeeModeSchema.safeParse({ kind: "caller-provided", feePayer: "invalid" }).success
    ).toBe(false);
  });

  it("projects Fireblocks and owner positions as wallet-paid even when their strategy is eligible", async () => {
    const { env } = scope(MAINNET_KORA);
    await runInClusterScope({ projectId: "prj_1", environment: "production" }, async () => {
      expect(isEarnPositionFeeSponsored(env, "kamino", { provider: "fireblocks" })).toBe(false);
      expect(isEarnPositionFeeSponsored(env, "kamino", undefined)).toBe(false);
      expect(isEarnPositionFeeSponsored(env, "kamino", { provider: "privy" })).toBe(true);
    });
  });
  it("reserves provider packet space even with sponsorship disabled, without touching Kora", async () => {
    vi.mocked(executionMode.custodyWalletExecutionProfile).mockResolvedValue({
      mode: "async",
      additionalTransactionBytes: 204,
    });
    const { env, input } = scope({ EARN_VAULT_FEE_SPONSORSHIP_ENABLED: "false" });
    const fee = await resolveIn("sandbox", env, input);
    expect(fee).toEqual({ kind: "provider-executed", additionalTransactionBytes: 204 });
    expect(vaultRentPayer(fee)).toBeUndefined();
    expect(createSponsorshipFeePayment).not.toHaveBeenCalled();
  });
  it("sponsors devnet when the flag is on, resolving the sponsor once", async () => {
    const { env, input } = scope(MAINNET_KORA);

    const fee = await resolveIn("sandbox", env, { ...input, provider: "veda" });

    expect(fee).toMatchObject({ kind: "sponsored", sponsor: SPONSOR });
    expect(vaultRentPayer(fee)).toBe(SPONSOR);
    expect(createSponsorshipFeePayment).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      "earn.deposit",
      { custodyWalletId: "cwlt_1" },
      { provider: "veda", owner: OWNER }
    );
  });

  it.each(["", "false", "0", "off", undefined])(
    "falls back to wallet-pays when the flag reads %o",
    async (flag) => {
      const { env, input } = scope({ EARN_VAULT_FEE_SPONSORSHIP_ENABLED: flag });

      const fee = await resolveIn("sandbox", env, input);

      expect(fee).toEqual({ kind: "wallet-pays" });
      expect(vaultRentPayer(fee)).toBeUndefined();
      // Turning sponsorship off must not even construct a provider: the
      // acceptance criterion is that the route reverts with no code change.
      expect(createSponsorshipFeePayment).not.toHaveBeenCalled();
    }
  );

  it("keeps mainnet at wallet-pays while no mainnet paymaster is configured, flag on", async () => {
    const { env, input } = scope();

    const fee = await resolveIn("production", env, input);

    expect(fee).toEqual({ kind: "wallet-pays" });
    expect(createSponsorshipFeePayment).not.toHaveBeenCalled();
  });

  it.each([undefined, "false"])(
    "keeps a mainnet withdrawal wallet-paid when the flag reads %o",
    async (flag) => {
      const { env, input } = scope({
        ...MAINNET_KORA,
        EARN_VAULT_FEE_SPONSORSHIP_ENABLED: flag,
      });

      const fee = await resolveIn("production", env, { ...input, movement: "earn.withdraw" });

      expect(fee).toEqual({ kind: "wallet-pays" });
      expect(resolveProjectSponsorshipScope).not.toHaveBeenCalled();
    }
  );

  it("keeps a delisted provider's exit wallet-paid during the mainnet window", async () => {
    const { env, input } = scope(MAINNET_KORA);

    const fee = await resolveIn("production", env, {
      ...input,
      provider: "ondo",
      movement: "earn.withdraw",
    });

    expect(fee).toEqual({ kind: "wallet-pays" });
    expect(resolveProjectSponsorshipScope).not.toHaveBeenCalled();
  });

  it.each([
    { provider: "kamino", movement: "earn.deposit", swapLeg: false },
    { provider: "kamino", movement: "earn.withdraw", swapLeg: false },
    { provider: "jupiter_lend", movement: "earn.deposit", swapLeg: false },
    { provider: "jupiter_lend", movement: "earn.withdraw", swapLeg: false },
    { provider: "kamino", movement: "earn.deposit", swapLeg: true },
    { provider: "jupiter_lend", movement: "earn.deposit", swapLeg: true },
  ] as const)(
    "sponsors $provider $movement (swap $swapLeg) through the wallet's project",
    async (path) => {
      const { env, input } = scope({
        ...MAINNET_KORA,
        EARN_JUPITER_LEND_SPONSORSHIP_ENABLED: "true",
        EARN_JUPITER_LEND_SWAP_SPONSORSHIP_ENABLED: "true",
        EARN_KAMINO_SWAP_SPONSORSHIP_ENABLED: "true",
      });
      const productionScope = { ...WALLET_SCOPE, environment: "production" } as const;
      resolveProjectSponsorshipScope.mockResolvedValue(productionScope);

      const fee = await resolveIn("production", env, { ...input, ...path });

      expect(fee).toMatchObject({ kind: "sponsored", sponsor: SPONSOR });
      expect(createSponsorshipFeePayment).toHaveBeenCalledWith(
        env,
        productionScope,
        path.movement,
        {
          custodyWalletId: "cwlt_1",
        },
        null
      );
    }
  );

  it("uses each operation's project and wallet for sponsorship inside the worker's cluster scope", async () => {
    const { env, input } = scope(MAINNET_KORA);
    const productionScope = { ...WALLET_SCOPE, environment: "production" } as const;
    const otherScope = {
      environment: "production",
      organizationId: "org_2",
      projectId: "prj_2",
      actor: { type: "wallet", id: "cwlt_2" },
    } as const;

    await runInEnvironmentClusterScope("production", async () => {
      for (const project of [productionScope, otherScope]) {
        resolveProjectSponsorshipScope.mockResolvedValueOnce(project);
        const fee = await resolveVaultSponsorship(env, {
          ...input,
          organizationId: project.organizationId,
          projectId: project.projectId,
          walletId: project.actor.id,
        });

        expect(fee).toMatchObject({ kind: "sponsored", sponsor: SPONSOR });
        expect(resolveProjectSponsorshipScope).toHaveBeenLastCalledWith(env, {
          organizationId: project.organizationId,
          projectId: project.projectId,
          actor: project.actor,
        });
        expect(createSponsorshipFeePayment).toHaveBeenLastCalledWith(
          env,
          project,
          input.movement,
          { custodyWalletId: project.actor.id },
          null
        );
      }
    });
    expect(createSponsorshipFeePayment).toHaveBeenCalledTimes(2);
  });

  it("goes through the shared sponsorship boundary, scoped to the custody wallet", async () => {
    // Not a raw fee-payment adapter: that boundary is what applies the budget
    // reservation and the Kora usage identity in managed deployments, so
    // bypassing it would spend the fee payer without any budget seeing it.
    const { env, input } = scope();

    await resolveIn("sandbox", env, input);

    expect(resolveProjectSponsorshipScope).toHaveBeenCalledWith(env, {
      organizationId: "org_1",
      projectId: "prj_1",
      actor: { type: "wallet", id: "cwlt_1" },
    });
    expect(createSponsorshipFeePayment).toHaveBeenCalledWith(
      env,
      WALLET_SCOPE,
      "earn.deposit",
      { custodyWalletId: "cwlt_1" },
      null
    );
  });

  it("bounds sponsor resolution with the caller's deadline", async () => {
    vi.useFakeTimers();
    createSponsorshipFeePayment.mockReturnValue({
      getFeePayer: vi.fn(() => new Promise(() => undefined)),
    });
    const { env, input } = scope();

    const pending = resolveIn("sandbox", env, { ...input, deadline: createVaultDeadline(25) });
    const rejection = expect(pending).rejects.toThrow(
      "Resolving the sponsored fee payer timed out after 25ms"
    );

    await vi.advanceTimersByTimeAsync(25);
    await rejection;
    vi.useRealTimers();
  });
});
