import { createClusterRpc } from "@sdp/rpc/factory";
import { runInClusterScope } from "@sdp/rpc/scope";
import { SDP_ENVIRONMENT_BY_CLUSTER } from "@sdp/types/well-known-tokens";
import { address, unwrapOption } from "@solana/kit";
import { fetchMaybeMint } from "@solana-program/token-2022";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DeployPrepareApiResponse, TokenApiResponse } from "#/helpers/api-types";
import {
  cleanupIntegrationSuite,
  initIntegrationSuite,
  RUN_INTEGRATION_TESTS,
  requestWithApiKey,
  resetIntegrationState,
  SOLANA_CONFIGURED,
  TEST_PROJECT,
} from "#/helpers/integration";
import { testChainCluster } from "#env-impl";

describe.skipIf(!SOLANA_CONFIGURED || !RUN_INTEGRATION_TESTS)("Token Deployment", () => {
  let apiKeyHash: string;
  let custodyAddress = "";
  let custodyWalletId = "";
  const request = requestWithApiKey();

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

  it("deploys a basic Token-2022 mint", { timeout: 60000 }, async () => {
    const createRes = await request("/v1/issuance/tokens", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Devnet Test Token",
        symbol: "DEVTEST",
        signingCustodyWalletId: custodyWalletId,
        decimals: 6,
        isMintable: true,
        isFreezable: true,
      }),
    });

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as TokenApiResponse;
    const tokenId = created.data.token.id;
    expect(created.data.token.status).toBe("pending");

    const deployRes = await request(`/v1/issuance/tokens/${tokenId}/deploy/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signingCustodyWalletId: custodyWalletId }),
    });

    expect(deployRes.status).toBe(200);
    const deployed = (await deployRes.json()) as TokenApiResponse;

    expect(deployed.data.token.status).toBe("active");
    expect(deployed.data.token.mintAddress).toBeTruthy();
    expect(deployed.data.token.mintAddress).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    expect(deployed.data.token.mintAuthority).toBe(custodyAddress);
    expect(deployed.data.token.freezeAuthority).toBe(custodyAddress);
    expect(deployed.data.token.deployedAt).toBeTruthy();

    console.log(`Deployed mint: ${deployed.data.token.mintAddress}`);
  });

  it("deploys with transfer fee extension", { timeout: 60000 }, async () => {
    const createRes = await request("/v1/issuance/tokens", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Transfer Fee Token",
        symbol: "TFEE",
        signingCustodyWalletId: custodyWalletId,
        decimals: 6,
        overrides: {
          extensions: {
            transferFee: {
              basisPoints: 100,
              maxFee: "1000000000",
              transferFeeConfigAuthority: custodyAddress,
              withdrawWithheldAuthority: custodyAddress,
            },
          },
        },
      }),
    });

    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as TokenApiResponse;
    const tokenId = created.data.token.id;

    const deployRes = await request(`/v1/issuance/tokens/${tokenId}/deploy/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signingCustodyWalletId: custodyWalletId }),
    });

    expect(deployRes.status).toBe(200);
    const deployed = (await deployRes.json()) as TokenApiResponse;
    expect(deployed.data.token.mintAddress).toBeTruthy();

    // The extension must exist on the deployed mint itself, not only in the
    // request the API echoed: read the mint account back from the chain and
    // check the TransferFeeConfig the deploy was asked to initialize.
    const mintAddress = address(deployed.data.token.mintAddress as string);
    const mint = await runInClusterScope(
      {
        projectId: TEST_PROJECT.id,
        environment: SDP_ENVIRONMENT_BY_CLUSTER[testChainCluster],
      },
      () => fetchMaybeMint(createClusterRpc(), mintAddress, { commitment: "confirmed" })
    );
    expect(mint.exists).toBe(true);
    if (!mint.exists) throw new Error("Mint account does not exist after deploy");
    const extensions = unwrapOption(mint.data.extensions) ?? [];
    const transferFeeConfig = extensions.find(
      (extension) => extension.__kind === "TransferFeeConfig"
    );
    expect(transferFeeConfig).toBeDefined();
    expect(transferFeeConfig?.newerTransferFee.transferFeeBasisPoints).toBe(100);
    expect(transferFeeConfig?.newerTransferFee.maximumFee).toBe(1_000_000_000n);
    expect(transferFeeConfig?.transferFeeConfigAuthority).toBe(custodyAddress);
    expect(transferFeeConfig?.withdrawWithheldAuthority).toBe(custodyAddress);

    console.log(`Deployed transfer fee mint: ${deployed.data.token.mintAddress}`);
  });

  it("prepares deploy transaction without executing", { timeout: 30000 }, async () => {
    const createRes = await request("/v1/issuance/tokens", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Prepare Deploy Token",
        symbol: "PREP",
        signingCustodyWalletId: custodyWalletId,
        decimals: 9,
      }),
    });

    const created = (await createRes.json()) as TokenApiResponse;
    const tokenId = created.data.token.id;

    const prepareRes = await request(
      `/v1/issuance/tokens/${tokenId}/deploy/build-unsigned-transaction`,
      {
        method: "POST",
      }
    );

    expect(prepareRes.status).toBe(200);
    const prepared = (await prepareRes.json()) as DeployPrepareApiResponse;

    expect(prepared.data.transaction.serialized).toBeTruthy();
    expect(prepared.data.transaction.blockhash).toBeTruthy();
    expect(prepared.data.mint).toBeTruthy();
    expect(prepared.data.simulation).toBeDefined();

    const getRes = await request(`/v1/issuance/tokens/${tokenId}`);

    const token = (await getRes.json()) as TokenApiResponse;
    expect(token.data.token.status).toBe("pending");
  });

  it("rejects deploy for already deployed token", { timeout: 90000 }, async () => {
    const createRes = await request("/v1/issuance/tokens", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Already Deployed",
        symbol: "DONE",
        signingCustodyWalletId: custodyWalletId,
        decimals: 9,
      }),
    });

    const created = (await createRes.json()) as TokenApiResponse;
    const tokenId = created.data.token.id;

    await request(`/v1/issuance/tokens/${tokenId}/deploy/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signingCustodyWalletId: custodyWalletId }),
    });

    const secondDeployRes = await request(`/v1/issuance/tokens/${tokenId}/deploy/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signingCustodyWalletId: custodyWalletId }),
    });

    expect(secondDeployRes.status).toBe(400);
  });
});
