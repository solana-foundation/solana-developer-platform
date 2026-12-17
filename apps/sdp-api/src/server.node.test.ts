import { beforeEach, describe, expect, it, vi } from "vitest";
import { SDP_DEPLOYMENT_MODES } from "@/lib/runtime-env";
import { enableCorroboratingTestRpc, installClusterRpcStub } from "@/test/helpers/cluster-rpc";
import type { Env } from "@/types/env";
import { assertRequiredEnv } from "./server";

function makeEnv(overrides: Partial<Env>): Env {
  return {
    ENVIRONMENT: "production",
    API_VERSION: "v1",
    DATABASE_URL: "postgres://unit",
    REDIS_URL: "redis://unit",
    SIGNING_PROVIDER: "coinbase_cdp",
    CUSTODY_KMS_KEY_NAME: "projects/p/locations/l/keyRings/r/cryptoKeys/k",
    SDP_RELEASE_CHANNEL: "stable",
    API_KEY_PEPPER: "unit-pepper",
    SDP_SAFE_PROXY_PORT: "8790",
    ...overrides,
  };
}

describe("server boot checks", () => {
  const rpc = installClusterRpcStub();
  beforeEach(enableCorroboratingTestRpc);

  it.each(SDP_DEPLOYMENT_MODES)(
    "refuses to boot a %s deployment off Cloud Run without a Safe Proxy port",
    (mode) => {
      expect(() =>
        assertRequiredEnv(makeEnv({ SDP_DEPLOYMENT_MODE: mode, SDP_SAFE_PROXY_PORT: undefined }))
      ).toThrow("SDP_SAFE_PROXY_PORT is required off Cloud Run");
    }
  );

  it("runs the release channel boot check", () => {
    expect(() => assertRequiredEnv(makeEnv({}))).not.toThrow();
    expect(() => assertRequiredEnv(makeEnv({ SDP_RELEASE_CHANNEL: "" }))).toThrow(
      /SDP_RELEASE_CHANNEL is required/
    );
  });

  it("refuses to boot without an API key pepper", () => {
    for (const pepper of ["", "  "]) {
      expect(() => assertRequiredEnv(makeEnv({ API_KEY_PEPPER: pepper }))).toThrow(
        /API_KEY_PEPPER is required/
      );
    }
    const { API_KEY_PEPPER: _omitted, ...withoutPepper } = makeEnv({});
    expect(() => assertRequiredEnv(withoutPepper)).toThrow(/API_KEY_PEPPER is required/);
  });

  it("refuses to boot production Clerk auth without an http(s) dashboard URL", () => {
    const clerkIssuer = "https://clerk.platform.example";
    expect(() => assertRequiredEnv(makeEnv({ CLERK_ISSUER: clerkIssuer }))).toThrow(/FRONTEND_URL/);
    expect(() =>
      assertRequiredEnv(makeEnv({ CLERK_ISSUER: clerkIssuer, FRONTEND_URL: "file:///dashboard" }))
    ).toThrow(/FRONTEND_URL/);
    expect(() =>
      assertRequiredEnv(
        makeEnv({ CLERK_ISSUER: clerkIssuer, FRONTEND_URL: "https://platform.example" })
      )
    ).not.toThrow();
  });

  it("refuses a DATABASE_PREPARED_STATEMENTS value other than on or off", () => {
    expect(() => assertRequiredEnv(makeEnv({ DATABASE_PREPARED_STATEMENTS: "off" }))).not.toThrow();
    expect(() => assertRequiredEnv(makeEnv({ DATABASE_PREPARED_STATEMENTS: "of" }))).toThrow(
      /DATABASE_PREPARED_STATEMENTS/
    );
  });

  describe("Kora Cloud Run audience", () => {
    const mainnetKora = {
      KORA_MAINNET_URL: "https://kora-mainnet.mock.invalid",
      KORA_MAINNET_RPC_URL: "https://kora-mainnet-upstream.mock.invalid",
    };

    it("refuses managed stage and prod with a Kora URL but no audience", () => {
      expect(() => assertRequiredEnv(makeEnv(mainnetKora))).toThrow(
        /set KORA_MAINNET_CLOUD_RUN_AUDIENCE/
      );
      expect(() =>
        assertRequiredEnv(
          makeEnv({
            ...mainnetKora,
            KORA_MAINNET_CLOUD_RUN_AUDIENCE: "https://kora-mainnet.mock.invalid",
          })
        )
      ).not.toThrow();
    });

    it("boots managed dev without an audience", () => {
      expect(() =>
        assertRequiredEnv(makeEnv({ ...mainnetKora, ENVIRONMENT: "development" }))
      ).not.toThrow();
    });

    it("boots a local deployment with production ENVIRONMENT and no audience", () => {
      expect(() =>
        assertRequiredEnv(makeEnv({ ...mainnetKora, SDP_DEPLOYMENT_MODE: "local" }))
      ).not.toThrow();
    });
  });

  describe("managed RPC pools", () => {
    function clearPool(network: "DEVNET" | "MAINNET") {
      vi.stubEnv(`SOLANA_RPC_DEFAULT_${network}_API_KEY_URL`, "");
      vi.stubEnv(`SOLANA_RPC_HELIUS_${network}_API_KEY_URL`, "");
    }

    it.each(["stable", "beta"] as const)(
      "requires two independent providers per served Earn cluster on %s",
      (channel) => {
        vi.stubEnv("SOLANA_RPC_HELIUS_MAINNET_API_KEY_URL", "");
        expect(() => assertRequiredEnv(makeEnv({ SDP_RELEASE_CHANNEL: channel }))).toThrow(
          /two independent RPC providers for mainnet-beta/
        );
        enableCorroboratingTestRpc();
        expect(() => assertRequiredEnv(makeEnv({ SDP_RELEASE_CHANNEL: channel }))).not.toThrow();
        expect(rpc.calls).toEqual([]);
      }
    );

    it("refuses two slots on the same host even with different paths", () => {
      vi.stubEnv("SOLANA_RPC_DEFAULT_DEVNET_API_KEY_URL", "https://alias.sdp.test/a");
      vi.stubEnv("SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL", "https://alias.sdp.test/b");
      expect(() => assertRequiredEnv(makeEnv({}))).toThrow(
        /two independent RPC providers for devnet/
      );
      expect(rpc.calls).toEqual([]);
    });

    it("boots a mainnet-only deployment with no devnet pool", () => {
      clearPool("DEVNET");
      expect(() =>
        assertRequiredEnv(makeEnv({ SDP_ALLOW_SANDBOX_PROJECTS: "false" }))
      ).not.toThrow();
    });

    it("refuses stage and prod without a mainnet pool", () => {
      clearPool("MAINNET");

      expect(() => assertRequiredEnv(makeEnv({}))).toThrow(/mainnet-beta/);
      expect(() => assertRequiredEnv(makeEnv({ SDP_ALLOW_PRODUCTION_PROJECTS: "true" }))).toThrow(
        /mainnet-beta/
      );
    });

    it("boots a devnet-only deployment with no mainnet pool", () => {
      clearPool("MAINNET");

      expect(() =>
        assertRequiredEnv(makeEnv({ SDP_ALLOW_PRODUCTION_PROJECTS: "false" }))
      ).not.toThrow();
    });

    it("boots a local deployment with no pool", () => {
      clearPool("MAINNET");
      clearPool("DEVNET");

      expect(() => assertRequiredEnv(makeEnv({ SDP_DEPLOYMENT_MODE: "local" }))).not.toThrow();
    });

    it("still refuses a devnet-only deployment without a devnet pool", () => {
      clearPool("DEVNET");

      expect(() => assertRequiredEnv(makeEnv({ SDP_ALLOW_PRODUCTION_PROJECTS: "false" }))).toThrow(
        /devnet/
      );
    });
  });
});
