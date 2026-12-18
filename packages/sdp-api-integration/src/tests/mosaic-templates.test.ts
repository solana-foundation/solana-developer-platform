/**
 * Mosaic Templates Integration Tests
 *
 * Tests template-based token deployment using Mosaic SDK.
 * These tests deploy real tokens to Solana devnet.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TokenApiResponse } from "#/helpers/api-types";
import {
  cleanupIntegrationSuite,
  initIntegrationSuite,
  RUN_INTEGRATION_TESTS,
  requestWithApiKey,
  resetIntegrationState,
  SOLANA_CONFIGURED,
} from "#/helpers/integration";
import { env } from "#env-impl";

const koraSurfpoolShim = (env as { KORA_SURFPOOL_SHIM?: string }).KORA_SURFPOOL_SHIM === "true";

describe.skipIf(!SOLANA_CONFIGURED || !RUN_INTEGRATION_TESTS)("Mosaic Template Deployment", () => {
  let apiKeyHash: string;
  let custodyAddress = "";
  let custodyWalletId = "";
  const request = requestWithApiKey();
  const deployTimeoutMs = 120_000;

  beforeAll(async () => {
    const init = await initIntegrationSuite();
    apiKeyHash = init.apiKeyHash;
    custodyAddress = init.custodyAddress;
    custodyWalletId = init.custodyWallet.id;
  });

  afterAll(async () => {
    await cleanupIntegrationSuite();
  });

  beforeEach(async () => {
    const state = await resetIntegrationState(apiKeyHash);
    custodyAddress = state.custodyAddress;
    custodyWalletId = state.custodyWallet.id;
  });

  it("deploys stablecoin template with sRFC-37", { timeout: 180000 }, async () => {
    // Create token with stablecoin template
    const createRes = await request("/v1/issuance/tokens", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Test Stablecoin",
        symbol: "TSTBL",
        signingCustodyWalletId: custodyWalletId,
        decimals: 6,
        template: "stablecoin",
        isMintable: true,
        isFreezable: true,
      }),
    });

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as TokenApiResponse;
    const tokenId = created.data.token.id;
    expect(created.data.token.template).toBe("stablecoin");
    expect(created.data.token.status).toBe("pending");

    // Deploy the token
    const deployRes = await request(`/v1/issuance/tokens/${tokenId}/deploy/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signingCustodyWalletId: custodyWalletId }),
      timeoutMs: deployTimeoutMs,
    });

    expect(deployRes.status).toBe(200);
    const deployed = (await deployRes.json()) as TokenApiResponse;

    expect(deployed.data.token.status).toBe("active");
    expect(deployed.data.token.mintAddress).toBeTruthy();
    expect(deployed.data.token.mintAddress).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    expect(deployed.data.token.mintAuthority).toBe(custodyAddress);
    expect(deployed.data.token.freezeAuthority).toBe(custodyAddress);

    console.log(`Deployed stablecoin mint: ${deployed.data.token.mintAddress}`);
  });

  it.skipIf(koraSurfpoolShim)(
    "deploys arcade template without on-chain ABL",
    { timeout: 180000 },
    async () => {
      // Arcade's on-chain ABL coverage lives in the dedicated Mosaic ACL tests.
      // This keeps the template deploy path covered without coupling it to the
      // heavier Surfpool sRFC-37 setup.
      const createRes = await request("/v1/issuance/tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "Test Arcade Token",
          symbol: "TARC",
          signingCustodyWalletId: custodyWalletId,
          decimals: 0, // Arcade tokens often use 0 decimals for game points
          template: "arcade",
          isMintable: true,
          isFreezable: false,
          requiresAllowlist: true, // Arcade template enforces allowlist
        }),
      });

      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as TokenApiResponse;
      const tokenId = created.data.token.id;
      expect(created.data.token.template).toBe("arcade");
      expect(created.data.token.requiresAllowlist).toBe(true);

      // Deploy the token
      const deployRes = await request(`/v1/issuance/tokens/${tokenId}/deploy/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signingCustodyWalletId: custodyWalletId }),
        timeoutMs: deployTimeoutMs,
      });

      expect(deployRes.status).toBe(200);
      const deployed = (await deployRes.json()) as TokenApiResponse;

      expect(deployed.data.token.status).toBe("active");
      expect(deployed.data.token.mintAddress).toBeTruthy();
      expect(deployed.data.token.freezeAuthority).toBeNull();
      expect(deployed.data.token.ablListAddress).toBeNull();

      console.log(`Deployed arcade mint: ${deployed.data.token.mintAddress}`);
    }
  );

  it.skipIf(koraSurfpoolShim)(
    "deploys tokenized-security template",
    { timeout: 180000 },
    async () => {
      // Skipped under the shim Kora: the template's on-chain ABL allowlist
      // cannot deploy against it. The ABL behavior is covered by the
      // dedicated Mosaic ABL tests, so the skip hides no missing coverage.
      // Create token with tokenized-security template
      const createRes = await request("/v1/issuance/tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "Test Security Token",
          symbol: "TSEC",
          signingCustodyWalletId: custodyWalletId,
          decimals: 8,
          template: "tokenized-security",
          isMintable: true,
          isFreezable: true,
          requiresAllowlist: true, // Security tokens require KYC/allowlist
        }),
      });

      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as TokenApiResponse;
      const tokenId = created.data.token.id;
      expect(created.data.token.template).toBe("tokenized-security");

      // Deploy the token
      const deployRes = await request(`/v1/issuance/tokens/${tokenId}/deploy/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signingCustodyWalletId: custodyWalletId }),
        timeoutMs: deployTimeoutMs,
      });

      expect(deployRes.status).toBe(200);
      const deployed = (await deployRes.json()) as TokenApiResponse;

      expect(deployed.data.token.status).toBe("active");
      expect(deployed.data.token.mintAddress).toBeTruthy();
      expect(deployed.data.token.mintAuthority).toBe(custodyAddress);

      console.log(`Deployed tokenized-security mint: ${deployed.data.token.mintAddress}`);
    }
  );

  it("deploys custom template with MosaicService", { timeout: 180000 }, async () => {
    // Create token with the custom Mosaic template
    const createRes = await request("/v1/issuance/tokens", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Test Custom Token",
        symbol: "TCUST",
        signingCustodyWalletId: custodyWalletId,
        decimals: 9,
        template: "custom",
        isMintable: true,
        isFreezable: false, // No freeze authority
      }),
    });

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as TokenApiResponse;
    const tokenId = created.data.token.id;
    expect(created.data.token.template).toBe("custom");

    // Deploy the token
    const deployRes = await request(`/v1/issuance/tokens/${tokenId}/deploy/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signingCustodyWalletId: custodyWalletId }),
      timeoutMs: deployTimeoutMs,
    });

    expect(deployRes.status).toBe(200);
    const deployed = (await deployRes.json()) as TokenApiResponse;

    expect(deployed.data.token.status).toBe("active");
    expect(deployed.data.token.mintAddress).toBeTruthy();
    expect(deployed.data.token.freezeAuthority).toBeNull();

    console.log(`Deployed custom mint: ${deployed.data.token.mintAddress}`);
  });

  it("lists available templates", { timeout: 10000 }, async () => {
    const res = await request("/v1/issuance/templates");

    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { templates: Array<{ id: string; name: string }> } };

    expect(body.data.templates).toBeDefined();
    expect(Array.isArray(body.data.templates)).toBe(true);
    expect(body.data.templates.length).toBe(3);
    const templateIds = body.data.templates.map((t) => t.id);
    expect(templateIds).toContain("stablecoin");
    expect(templateIds).toContain("tokenized-security");
    expect(templateIds).toContain("custom");
  });

  it("gets specific template info", { timeout: 10000 }, async () => {
    const res = await request("/v1/issuance/templates/stablecoin");

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { template: { id: string; name: string } };
    };

    expect(body.data.template.id).toBe("stablecoin");
    expect(body.data.template.name).toBeDefined();
    expect(body.data.template.name).toBe("Stablecoin");
  });
});
