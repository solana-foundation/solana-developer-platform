import * as solanaRpc from "@sdp/rpc/solana";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import type { OrganizationStatus } from "@sdp/types/organizations";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import {
  address,
  appendTransactionMessageInstruction,
  blockhash,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase58Decoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getInstructionsFromCompiledTransactionMessage,
  getTransactionDecoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signature,
} from "@solana/kit";
import { getTransferSolInstruction, SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import {
  getTransferCheckedWithFeeInstructionDataDecoder,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { getDb } from "@/db/client";
import type { PaymentRequestRow } from "@/db/repositories/payment-requests.repository";
import * as repositoryFactory from "@/db/repositories/repository-factory";
import { createSystemPaymentRequestsRepository } from "@/db/repositories/repository-factory";
import * as walletWatchNotifications from "@/db/wallet-watch-notifications";
import { app } from "@/index";
import { resolveTokenLabel } from "@/routes/payments/token-accounts";
import { AuditService } from "@/services/audit.service";
import { PAY_SPONSOR_SIGNATURES_PER_HOUR } from "@/services/payments/payment-request-sponsorship";
import { resetTransferFeeScheduleCache } from "@/services/payments/transfer-fee";
import * as sponsorshipService from "@/services/sponsorship.service";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import {
  clusterOfRpcClient,
  ENVIRONMENT_CLUSTER_CASES,
  installClusterRpcResponder,
} from "@/test/helpers/cluster-rpc";
import { seedUnreadPrivyWallet } from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";
import {
  cancelSeededPaymentRequest,
  seedPaymentRequest,
  seedPaymentRequestTransfer,
} from "@/test/helpers/payment-requests";
import {
  createKoraAdapterMock,
  DEVNET_USDC_MINT,
  getRecentBlockhashMock,
  getSignaturesForAddressMock,
  installPaymentsRouteTestHooks,
  TEST_CUSTODY_WALLET_ID,
  TEST_ORG,
  TEST_PRODUCTION_PROJECT_ID,
  TEST_PROJECT,
  TEST_USER,
  TEST_WALLET_ID,
} from "@/test/helpers/payments-routes";
import {
  sponsorSignTestTransaction,
  TEST_MOCK_FEE_PAYER,
  TEST_MOCK_FEE_PAYER_KEY_PAIR,
} from "@/test/helpers/sponsor-signing";
import {
  associatedTokenAddress,
  respondMintAccounts,
  scaledUiAmountConfig,
  transferFeeConfig,
} from "@/test/helpers/token-mints";

interface RequestWallet {
  projectId: string;
  custodyWalletId: string;
  walletId: string;
  publicKey: string;
}

const SANDBOX_REQUEST_WALLET: RequestWallet = {
  projectId: TEST_PROJECT.id,
  custodyWalletId: TEST_CUSTODY_WALLET_ID,
  walletId: TEST_WALLET_ID,
  publicKey: TEST_SOLANA_ADDRESSES.wallet1,
};

const PRODUCTION_REQUEST_WALLET: RequestWallet = {
  projectId: TEST_PRODUCTION_PROJECT_ID,
  custodyWalletId: "cwlt_pay_production",
  walletId: "privy_pay_production",
  publicKey: TEST_SOLANA_ADDRESSES.wallet3,
};

async function seedProductionRequestWallet(): Promise<RequestWallet> {
  await seedUnreadPrivyWallet(getDb(env), {
    organizationId: TEST_ORG.id,
    createdBy: TEST_USER.id,
    ...PRODUCTION_REQUEST_WALLET,
  });
  return PRODUCTION_REQUEST_WALLET;
}

const REQUEST_WALLET_BY_ENVIRONMENT = {
  sandbox: async () => SANDBOX_REQUEST_WALLET,
  production: seedProductionRequestWallet,
} as const satisfies Record<SdpEnvironment, () => Promise<RequestWallet>>;

const sponsoredTransactionResponseSchema = z.object({ transaction: z.string() });

const sponsoredGrantAuditSchema = z.object({
  action: z.string(),
  organization_id: z.string(),
  metadata: z.string(),
});

const sponsoredGrantMetadataSchema = z.object({
  sponsoredAccount: z.string(),
  signature: z.string().min(1),
});

const sponsoredOutcomeAuditSchema = z.object({ status: z.string(), metadata: z.string() });

const sponsoredIntentMetadataSchema = z.object({
  auditPhase: z.literal("intent"),
  target: z.object({
    action: z.string(),
    resourceType: z.string(),
    metadata: z.record(z.string(), z.unknown()),
  }),
});

describe("Public payment request routes", () => {
  installPaymentsRouteTestHooks();
  const rpc = installClusterRpcResponder();

  beforeEach(() => {
    rpc.answer("getSignaturesForAddress", []);
    rpc.answer("getBlockHeight", 900);
  });

  function createAwaitingPaymentRequest(wallet: RequestWallet) {
    return createAwaitingTokenPaymentRequest(wallet, SOL_MINT);
  }

  function createAwaitingTokenPaymentRequest(
    wallet: RequestWallet,
    token: string,
    expiresAt: string | null = null
  ) {
    return seedPaymentRequest(env, {
      organizationId: TEST_ORG.id,
      projectId: wallet.projectId,
      custodyWalletId: wallet.custodyWalletId,
      walletId: wallet.walletId,
      destinationAddress: wallet.publicKey,
      token,
      amount: "1.5",
      expiresAt,
      createdBy: TEST_USER.id,
    });
  }

  it.each(["1.0000000001", "18446744073.709551616"])(
    "returns 400 for a legacy invalid SOL pay-link amount %s",
    async (amount) => {
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      await getDb(env)
        .prepare("UPDATE payment_requests SET amount = ? WHERE id = ?")
        .bind(amount, request.id)
        .run();
      const response = await postTransaction(request.public_token);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
  );

  function calledClusters() {
    return new Set(rpc.calls.map((call) => call.cluster));
  }

  function postTransaction(publicToken: string, debit?: string) {
    return app.request(
      `/pay/${publicToken}/tx${debit === undefined ? "" : `?debit=${debit}`}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: TEST_SOLANA_ADDRESSES.wallet2 }),
      },
      env
    );
  }

  function stubSponsorship() {
    return vi.spyOn(sponsorshipService, "createSponsorshipFeePayment").mockImplementation(() => ({
      providerId: "test",
      getFeePayer: async () => TEST_MOCK_FEE_PAYER,
      signAsFeePayer: sponsorSignTestTransaction,
      getSponsorshipConfiguration: () => Promise.reject(new Error("not used")),
      prepareOwnedSubmission: () => Promise.reject(new Error("not used")),
    }));
  }

  it.for(ENVIRONMENT_CLUSTER_CASES)(
    "reports a $environment request on $cluster from stored state without reading the chain",
    async ({ environment, cluster }) => {
      const request = await createAwaitingPaymentRequest(
        await REQUEST_WALLET_BY_ENVIRONMENT[environment]()
      );

      const response = await app.request(`/pay/${request.public_token}`, {}, env);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        status: "awaiting_payment",
        // The legacy id for one release, while a dashboard built before the rename is served.
        network: cluster === "mainnet" ? "mainnet-beta" : cluster,
      });
      expect(rpc.calls).toEqual([]);
    }
  );

  it("shows a payer only the payment terms of the request its token names", async () => {
    const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
    const other = await createAwaitingTokenPaymentRequest(SANDBOX_REQUEST_WALLET, DEVNET_USDC_MINT);

    const response = await app.request(`/pay/${request.public_token}`, {}, env);
    const otherResponse = await app.request(`/pay/${other.public_token}`, {}, env);
    const unknown = await app.request("/pay/unknownPayToken0", {}, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      amount: "1.5",
      transferFee: null,
      payerAmount: "1.5",
      token: SOL_MINT,
      tokenSymbol: WELL_KNOWN_TOKENS.SOL.symbol,
      recipient: TEST_SOLANA_ADDRESSES.wallet1,
      reference: request.reference,
      status: "awaiting_payment",
      expiresAt: null,
      network: "devnet",
      solanaPayUrl: `solana:${encodeURIComponent(`https://localhost/pay/${request.public_token}/tx?debit=1.5`)}`,
    });
    expect(otherResponse.status).toBe(200);
    expect(await otherResponse.json()).toMatchObject({
      token: DEVNET_USDC_MINT,
      tokenSymbol: WELL_KNOWN_TOKENS.USDC.symbol,
      reference: other.reference,
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("withholds the Solana Pay link while the request's organization is suspended (HOO-2009)", async () => {
    const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
    const setStatus = (status: OrganizationStatus) =>
      getDb(env)
        .prepare("UPDATE organizations SET status = ? WHERE id = ?")
        .bind(status, TEST_ORG.id)
        .run();
    const read = async () => {
      const response = await app.request(`/pay/${request.public_token}`, {}, env);
      expect(response.status).toBe(200);
      return z
        .object({ status: z.string(), solanaPayUrl: z.string().nullable() })
        .parse(await response.json());
    };

    await setStatus("suspended");
    expect(await read()).toEqual({ status: "awaiting_payment", solanaPayUrl: null });

    await setStatus("active");
    expect((await read()).solanaPayUrl).toMatch(/^solana:/);
  });

  it("withholds the Solana Pay link the transaction request would refuse: production without the entitlement", async () => {
    const request = await createAwaitingPaymentRequest(await seedProductionRequestWallet());
    const read = async () => {
      const response = await app.request(`/pay/${request.public_token}`, {}, env);
      expect(response.status).toBe(200);
      return z.object({ solanaPayUrl: z.string().nullable() }).parse(await response.json());
    };
    expect((await read()).solanaPayUrl).toMatch(/^solana:/);

    await getDb(env)
      .prepare("UPDATE organizations SET settings = NULL WHERE id = ?")
      .bind(TEST_ORG.id)
      .run();
    expect((await read()).solanaPayUrl).toBeNull();
  });

  it("answers a production request as missing on a deployment that admits no production project", async () => {
    const request = await createAwaitingPaymentRequest(await seedProductionRequestWallet());
    const refusing = { ...env, SDP_ALLOW_PRODUCTION_PROJECTS: "false" };

    const read = await app.request(`/pay/${request.public_token}`, {}, refusing);
    const built = await app.request(
      `/pay/${request.public_token}/tx`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: TEST_SOLANA_ADDRESSES.wallet2 }),
      },
      refusing
    );

    expect([read.status, built.status]).toEqual([404, 404]);
  });

  it("refuses to build a transaction for a canceled request", async () => {
    const sponsorship = stubSponsorship();
    const request = await cancelSeededPaymentRequest(
      env,
      await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET),
      { apiKeyId: null, userId: TEST_USER.id }
    );

    const response = await postTransaction(request.public_token);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { message: "Payment request is no longer payable" },
    });
    expect(sponsorship).not.toHaveBeenCalled();
  });

  it("keeps an unresolved legacy request readable but refuses to build its transaction", async () => {
    const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
    await getDb(env)
      .prepare("UPDATE payment_requests SET custody_wallet_id = NULL WHERE id = ?")
      .bind(request.id)
      .run();

    const detailResponse = await app.request(`/pay/${request.public_token}`, {}, env);

    expect(detailResponse.status).toBe(200);
    await expect(detailResponse.json()).resolves.toMatchObject({
      status: "awaiting_payment",
      solanaPayUrl: null,
    });

    const transactionResponse = await app.request(
      `/pay/${request.public_token}/tx`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: TEST_SOLANA_ADDRESSES.wallet2 }),
      },
      env
    );

    expect(transactionResponse.status).toBe(409);
    await expect(transactionResponse.json()).resolves.toMatchObject({
      error: { code: "CONFLICT" },
    });
    expect(createKoraAdapterMock).not.toHaveBeenCalled();
    expect(getRecentBlockhashMock).not.toHaveBeenCalled();
  });

  describe("sponsored transaction window", () => {
    it.for(ENVIRONMENT_CLUSTER_CASES)(
      "refuses the sponsor as payer for a $environment request before claiming or signing",
      async ({ environment }) => {
        const sign = vi.fn(sponsorSignTestTransaction);
        stubSponsorship().mockImplementation(() => ({
          providerId: "test",
          getFeePayer: async () => TEST_MOCK_FEE_PAYER,
          signAsFeePayer: sign,
          getSponsorshipConfiguration: () => Promise.reject(new Error("not used")),
          prepareOwnedSubmission: () => Promise.reject(new Error("not used")),
        }));
        const request = await createAwaitingPaymentRequest(
          await REQUEST_WALLET_BY_ENVIRONMENT[environment]()
        );

        const response = await app.request(
          `/pay/${request.public_token}/tx`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ account: TEST_MOCK_FEE_PAYER }),
          },
          env
        );

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: { code: "BAD_REQUEST", message: "Payment payer cannot be the fee sponsor" },
        });
        expect(sign).not.toHaveBeenCalled();
        expect(getRecentBlockhashMock).not.toHaveBeenCalled();
        expect(
          await createSystemPaymentRequestsRepository(env).getSponsoredTransactionClaim(request.id)
        ).toBeNull();
        expect((await postTransaction(request.public_token)).status).toBe(200);
      }
    );

    it.for(["unsigned", "signed"] as const)(
      "refuses a stored $0 claim whose payer is its original sponsor",
      async (state) => {
        const sponsorship = stubSponsorship();
        const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
        const transaction = compileTransaction(
          pipe(
            createTransactionMessage({ version: 0 }),
            (message) => setTransactionMessageFeePayer(TEST_MOCK_FEE_PAYER, message),
            (message) =>
              setTransactionMessageLifetimeUsingBlockhash(
                {
                  blockhash: blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(7))),
                  lastValidBlockHeight: 1_000n,
                },
                message
              ),
            (message) =>
              appendTransactionMessageInstruction(
                getTransferSolInstruction({
                  source: createNoopSigner(TEST_MOCK_FEE_PAYER),
                  destination: address(SANDBOX_REQUEST_WALLET.publicKey),
                  amount: 1_500_000_000n,
                }),
                message
              )
          )
        );
        const unsignedTransaction = getBase64EncodedWireTransaction(transaction);
        const repository = createSystemPaymentRequestsRepository(env);
        expect(
          await repository.claimSponsoredTransactionWindow({
            requestId: request.id,
            account: TEST_MOCK_FEE_PAYER,
            unsignedTransaction,
            lastValidBlockHeight: 1_000n,
            currentBlockHeight: 900n,
          })
        ).toBe(true);
        if (state === "signed") {
          expect(
            await repository.storeSponsoredTransactionSignature({
              requestId: request.id,
              account: TEST_MOCK_FEE_PAYER,
              unsignedTransaction,
              signedTransaction: getBase64EncodedWireTransaction(
                await partiallySignTransaction([TEST_MOCK_FEE_PAYER_KEY_PAIR], transaction)
              ),
            })
          ).toBe(true);
        }

        const response = await app.request(
          `/pay/${request.public_token}/tx`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ account: TEST_MOCK_FEE_PAYER }),
          },
          env
        );

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: { code: "BAD_REQUEST", message: "Payment payer cannot be the fee sponsor" },
        });
        expect(sponsorship).not.toHaveBeenCalled();
      }
    );

    it.for(ENVIRONMENT_CLUSTER_CASES)(
      "builds a $environment request's sponsored transaction on $cluster only",
      async ({ environment, cluster }) => {
        const sponsorship = stubSponsorship();
        const wallet = await REQUEST_WALLET_BY_ENVIRONMENT[environment]();
        const request = await createAwaitingPaymentRequest(wallet);

        expect((await postTransaction(request.public_token)).status).toBe(200);
        expect(sponsorship).toHaveBeenCalledWith(
          env,
          expect.objectContaining({ projectId: wallet.projectId }),
          "payments.pay_request",
          { custodyWalletId: null }
        );
        expect(
          new Set(
            getSignaturesForAddressMock.mock.calls.map(([client]) => clusterOfRpcClient(client))
          )
        ).toEqual(new Set([cluster]));
        expect(rpc.calls).toContainEqual({ cluster, method: "getBlockHeight" });
        expect(calledClusters()).toEqual(new Set([cluster]));
        expect(
          new Set(getRecentBlockhashMock.mock.calls.map(([client]) => clusterOfRpcClient(client)))
        ).toEqual(new Set([cluster]));
      }
    );

    it("refuses with 409 before claiming or signing when the payer would keep less than the rent minimum (HOO-2375)", async () => {
      stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      // 1.5003 SOL held, 1.5 SOL owed: 0.0003 SOL left, below the 0.00089088 minimum.
      rpc.answer("getMultipleAccounts", {
        context: { slot: 1 },
        value: [
          {
            data: ["", "base64"],
            executable: false,
            lamports: 1_500_300_000,
            owner: SYSTEM_PROGRAM_ADDRESS,
            rentEpoch: 0,
            space: 0,
          },
        ],
      });

      const res = await postTransaction(request.public_token);

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: { code: "AMOUNT_BELOW_RENT_MINIMUM", details: { sourceRemainder: "0.0003" } },
      });
      // Refused before the claim: once the payer can afford the minimum, it is served.
      rpc.answer("getMultipleAccounts", {
        context: { slot: 1 },
        value: [
          {
            data: ["", "base64"],
            executable: false,
            lamports: 2_000_000_000,
            owner: SYSTEM_PROGRAM_ADDRESS,
            rentEpoch: 0,
            space: 0,
          },
        ],
      });
      expect((await postTransaction(request.public_token)).status).toBe(200);
    });

    it("signs once per window and replays the stored transaction for the same account", async () => {
      const sponsorship = stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      const first = await postTransaction(request.public_token);
      expect(first.status).toBe(200);
      const firstBody = sponsoredTransactionResponseSchema.parse(await first.json());

      const second = await postTransaction(request.public_token);
      expect(second.status).toBe(200);
      const secondBody = sponsoredTransactionResponseSchema.parse(await second.json());

      expect(secondBody.transaction).toBe(firstBody.transaction);
      expect(sponsorship).toHaveBeenCalledTimes(1);
    });

    it("asks the watcher to watch the destination on every signed answer, a replay included", async () => {
      stubSponsorship();
      const leases = vi.spyOn(walletWatchNotifications, "notifyWalletChannel");
      onTestFinished(() => leases.mockRestore());
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      expect((await postTransaction(request.public_token)).status).toBe(200);
      expect((await postTransaction(request.public_token)).status).toBe(200);

      const lease = {
        environment: "sandbox",
        walletId: request.custody_wallet_id,
        address: request.destination_address,
      };
      expect(leases.mock.calls).toEqual([
        [expect.anything(), walletWatchNotifications.WALLET_WATCH_CHANNEL, lease],
        [expect.anything(), walletWatchNotifications.WALLET_WATCH_CHANNEL, lease],
      ]);
    });

    it("stops sponsoring a production request once its organization loses the entitlement (APE-351)", async () => {
      const sponsorship = stubSponsorship();
      const request = await createAwaitingPaymentRequest(await seedProductionRequestWallet());

      expect((await postTransaction(request.public_token)).status).toBe(200);

      await getDb(env)
        .prepare("UPDATE organizations SET settings = NULL WHERE id = ?")
        .bind(TEST_ORG.id)
        .run();
      const refused = await postTransaction(request.public_token);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        error: { code: "FORBIDDEN", message: "Production is not enabled for this organization" },
      });
      expect(sponsorship).toHaveBeenCalledTimes(1);
    });

    it("stops sponsoring every request once its organization is deleted (HOO-1955)", async () => {
      const sponsorship = stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      await getDb(env)
        .prepare("UPDATE organizations SET status = 'deleted' WHERE id = ?")
        .bind(TEST_ORG.id)
        .run();

      const refused = await postTransaction(request.public_token);

      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        error: { code: "FORBIDDEN", message: "Organization is not active" },
      });
      expect(sponsorship).not.toHaveBeenCalled();
    });

    it("keeps sponsoring a sandbox request without the production entitlement", async () => {
      stubSponsorship();
      await getDb(env)
        .prepare("UPDATE organizations SET settings = NULL WHERE id = ?")
        .bind(TEST_ORG.id)
        .run();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      expect((await postTransaction(request.public_token)).status).toBe(200);
    });

    it("answers a different account with 429 and Retry-After while the claim is live", async () => {
      stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      expect((await postTransaction(request.public_token)).status).toBe(200);

      const other = await app.request(
        `/pay/${request.public_token}/tx`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ account: TEST_SOLANA_ADDRESSES.wallet3 }),
        },
        env
      );
      expect(other.status).toBe(429);
      expect(Number(other.headers.get("Retry-After"))).toBeGreaterThan(0);
    });

    it("answers 429 with Retry-After instead of a new transaction while a payment is still confirming", async () => {
      const sponsorship = stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      getSignaturesForAddressMock.mockResolvedValueOnce([
        {
          signature: signature(getBase58Decoder().decode(new Uint8Array(64).fill(5))),
          slot: 1n,
          blockTime: null,
          err: null,
          confirmationStatus: "confirmed",
        },
      ]);
      const verify = vi
        .spyOn(solanaRpc, "getSignatureStatuses")
        .mockResolvedValue([
          { slot: 1n, confirmations: null, confirmationStatus: "confirmed", err: null },
        ]);
      onTestFinished(() => verify.mockRestore());

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(429);
      expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await response.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
      expect(verify).toHaveBeenCalledTimes(1);
      expect(sponsorship).not.toHaveBeenCalled();
    });

    /**
     * An open request due in ten minutes, so `/pay` admits it, and the call that moves the API's
     * clock just past that deadline for the rest of the test.
     */
    async function createRequestDueSoon() {
      const deadline = new Date(Date.now() + 600_000).toISOString();
      const request = await createAwaitingTokenPaymentRequest(
        SANDBOX_REQUEST_WALLET,
        SOL_MINT,
        deadline
      );
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const passDeadline = () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.parse(deadline) + 1_000);
      };
      return { request, passDeadline };
    }

    /** The deadline passes as the post admitted before it reads the block height. */
    function passDeadlineOnBlockHeightRead(passDeadline: () => void) {
      rpc.respond("getBlockHeight", () => {
        passDeadline();
        return { result: 900 };
      });
    }

    const NO_LONGER_PAYABLE = {
      error: { code: "BAD_REQUEST", message: "Payment request is no longer payable" },
      meta: { requestId: expect.any(String) },
    };

    it("does not replay the stored transaction once the request passes its deadline after admission", async () => {
      const sign = stubCountedSponsorship(sponsorSignTestTransaction);
      const { request, passDeadline } = await createRequestDueSoon();
      expect((await postTransaction(request.public_token)).status).toBe(200);
      passDeadlineOnBlockHeightRead(passDeadline);

      const replay = await postTransaction(request.public_token);

      expect(replay.status).toBe(400);
      expect(await replay.json()).toEqual(NO_LONGER_PAYABLE);
      expect(sign).toHaveBeenCalledTimes(1);
    });

    it("does not sign a fresh claim once the request passes its deadline after admission", async () => {
      const sign = stubCountedSponsorship(sponsorSignTestTransaction);
      const { request, passDeadline } = await createRequestDueSoon();
      passDeadlineOnBlockHeightRead(passDeadline);

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(NO_LONGER_PAYABLE);
      expect(sign).not.toHaveBeenCalled();
    });

    async function readSponsorOutcome(requestId: string) {
      const rows = await getDb(env)
        .prepare(
          "SELECT status, metadata FROM audit_logs WHERE resource_type = 'payment_request' AND resource_id = ?"
        )
        .bind(requestId)
        .all();
      expect(rows.results).toHaveLength(1);
      return sponsoredOutcomeAuditSchema.parse(rows.results[0]);
    }

    it("closes the audit intent without signing if the request expires while recording it", async () => {
      const { request, passDeadline } = await createRequestDueSoon();
      const sign = stubCountedSponsorship(sponsorSignTestTransaction);
      const begin = AuditService.prototype.beginCritical;
      const intent = vi
        .spyOn(AuditService.prototype, "beginCritical")
        .mockImplementationOnce(async function (this: AuditService, ...args) {
          const recorded = await begin.call(this, ...args);
          passDeadline();
          return recorded;
        });
      onTestFinished(() => intent.mockRestore());

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(NO_LONGER_PAYABLE);
      expect(sign).not.toHaveBeenCalled();
      const outcome = await readSponsorOutcome(request.id);
      expect(outcome.status).toBe("failure");
      expect(JSON.parse(outcome.metadata)).toMatchObject({ errorCode: "BAD_REQUEST" });
    });

    it("audits a late sponsor signature without saving or returning it", async () => {
      const { request, passDeadline } = await createRequestDueSoon();
      const sign = stubCountedSponsorship(async (bytes) => {
        const signed = await sponsorSignTestTransaction(bytes);
        passDeadline();
        return signed;
      });

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(NO_LONGER_PAYABLE);
      expect(sign).toHaveBeenCalledTimes(1);
      expect(
        await createSystemPaymentRequestsRepository(env).getSponsoredTransactionClaim(request.id)
      ).toMatchObject({ signedTransaction: null });
      const outcome = await readSponsorOutcome(request.id);
      expect(outcome.status).toBe("success");
      expect(JSON.parse(outcome.metadata)).toMatchObject({ signature: expect.any(String) });
    });

    it("does not serve the payer's concurrently signed claim once the request passes its deadline while signing", async () => {
      stubCountedSponsorship(sponsorSignTestTransaction);
      const { request, passDeadline } = await createRequestDueSoon();
      const systemRepository = repositoryFactory.createSystemPaymentRequestsRepository;
      const factory = vi
        .spyOn(repositoryFactory, "createSystemPaymentRequestsRepository")
        .mockImplementation((bindings) => {
          const repository = systemRepository(bindings);
          // Another post from the same payer stores its signature first, then the deadline passes.
          vi.spyOn(repository, "storeSponsoredTransactionSignature").mockImplementationOnce(
            async (params) => {
              await systemRepository(bindings).storeSponsoredTransactionSignature({
                ...params,
                signedTransaction: "c2lnbmVkLWVsc2V3aGVyZQ==",
              });
              passDeadline();
              return false;
            }
          );
          return repository;
        });
      onTestFinished(() => factory.mockRestore());

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(NO_LONGER_PAYABLE);
    });

    it("answers no longer payable when the claim is lost to a cancel", async () => {
      const sponsorship = stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      const systemRepository = repositoryFactory.createSystemPaymentRequestsRepository;
      const factory = vi
        .spyOn(repositoryFactory, "createSystemPaymentRequestsRepository")
        .mockImplementation((bindings) => {
          const repository = systemRepository(bindings);
          vi.spyOn(repository, "claimSponsoredTransactionWindow").mockImplementation(async () => {
            await cancelSeededPaymentRequest(env, request, {
              apiKeyId: null,
              userId: TEST_USER.id,
            });
            return false;
          });
          return repository;
        });
      onTestFinished(() => factory.mockRestore());

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { message: "Payment request is no longer payable" },
      });
      expect(sponsorship).toHaveBeenCalledTimes(1);
    });

    async function markSeededRequestPaid(request: PaymentRequestRow) {
      const paid = await createSystemPaymentRequestsRepository(env).markPaymentRequest({
        requestId: request.id,
        organizationId: request.organization_id,
        projectId: request.project_id,
        status: "paid",
        fulfilledByTransferId: await seedPaymentRequestTransfer(env, request),
        paidLate: false,
        chainRead: true,
      });
      expect(paid?.status).toBe("paid");
    }

    /** Another payment settles the request once `/pay` admitted it, as `method` runs. */
    function settleDuring(
      request: PaymentRequestRow,
      method: "getSponsoredTransactionClaim" | "claimSponsoredTransactionWindow"
    ) {
      const systemRepository = repositoryFactory.createSystemPaymentRequestsRepository;
      const factory = vi
        .spyOn(repositoryFactory, "createSystemPaymentRequestsRepository")
        .mockImplementation((bindings) => {
          const repository = systemRepository(bindings);
          if (method === "getSponsoredTransactionClaim") {
            const read = repository.getSponsoredTransactionClaim.bind(repository);
            vi.spyOn(repository, "getSponsoredTransactionClaim").mockImplementationOnce(
              async (requestId) => {
                await markSeededRequestPaid(request);
                return read(requestId);
              }
            );
          } else {
            const claim = repository.claimSponsoredTransactionWindow.bind(repository);
            vi.spyOn(repository, "claimSponsoredTransactionWindow").mockImplementationOnce(
              async (params) => {
                const claimed = await claim(params);
                await markSeededRequestPaid(request);
                return claimed;
              }
            );
          }
          return repository;
        });
      onTestFinished(() => factory.mockRestore());
    }

    function stubCountedSponsorship(sign: typeof sponsorSignTestTransaction) {
      const signAsFeePayer = vi.fn(sign);
      stubSponsorship().mockImplementation(() => ({
        providerId: "test",
        getFeePayer: async () => TEST_MOCK_FEE_PAYER,
        signAsFeePayer,
        getSponsorshipConfiguration: () => Promise.reject(new Error("not used")),
        prepareOwnedSubmission: () => Promise.reject(new Error("not used")),
      }));
      return signAsFeePayer;
    }

    it("refuses a paid request's claim and signature and signs nothing", async () => {
      const sign = stubCountedSponsorship(sponsorSignTestTransaction);
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      await markSeededRequestPaid(request);

      expect((await postTransaction(request.public_token)).status).toBe(400);
      expect(sign).not.toHaveBeenCalled();
      expect(
        await createSystemPaymentRequestsRepository(env).getSponsoredTransactionClaim(request.id)
      ).toBeNull();
    });

    it.for(["signed", "unsigned"] as const)(
      "refuses a stored %s claim when another payment settles the request after admission",
      async (state) => {
        let failSign = state === "unsigned";
        const sign = stubCountedSponsorship(async (bytes) => {
          if (failSign) throw new Error("sponsor unavailable");
          return sponsorSignTestTransaction(bytes);
        });
        const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
        expect((await postTransaction(request.public_token)).status).toBe(
          state === "signed" ? 200 : 500
        );
        failSign = false;
        settleDuring(request, "getSponsoredTransactionClaim");

        const response = await postTransaction(request.public_token);

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: { code: "BAD_REQUEST", message: "Payment request is no longer payable" },
        });
        expect(sign).toHaveBeenCalledTimes(1);
      }
    );

    it("rereads the request before the sponsor signs and refuses one paid since its claim", async () => {
      const sign = stubCountedSponsorship(sponsorSignTestTransaction);
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      settleDuring(request, "claimSponsoredTransactionWindow");

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { message: "Payment request is no longer payable" },
      });
      expect(sign).not.toHaveBeenCalled();
    });

    /** The transaction another post of the payer signed and stored, once it has. */
    let concurrentlySigned: string | undefined;

    function signClaimConcurrently(onSignedRead?: () => void) {
      concurrentlySigned = undefined;
      const systemRepository = repositoryFactory.createSystemPaymentRequestsRepository;
      const factory = vi
        .spyOn(repositoryFactory, "createSystemPaymentRequestsRepository")
        .mockImplementation((bindings) => {
          const repository = systemRepository(bindings);
          const claim = repository.claimSponsoredTransactionWindow.bind(repository);
          vi.spyOn(repository, "claimSponsoredTransactionWindow").mockImplementationOnce(
            async (params) => {
              const claimed = await claim(params);
              concurrentlySigned = getBase64Decoder().decode(
                await sponsorSignTestTransaction(
                  new Uint8Array(getBase64Encoder().encode(params.unsignedTransaction))
                )
              );
              await systemRepository(bindings).storeSponsoredTransactionSignature({
                requestId: params.requestId,
                account: params.account,
                unsignedTransaction: params.unsignedTransaction,
                signedTransaction: concurrentlySigned,
              });
              return claimed;
            }
          );
          const read = repository.getSponsoredTransactionClaim.bind(repository);
          vi.spyOn(repository, "getSponsoredTransactionClaim").mockImplementation(async (id) => {
            const current = await read(id);
            if (current?.signedTransaction) onSignedRead?.();
            return current;
          });
          return repository;
        });
      onTestFinished(() => factory.mockRestore());
    }

    it("refuses a concurrent signature when the deadline passes during the sign-time read", async () => {
      const sign = stubCountedSponsorship(sponsorSignTestTransaction);
      const { request, passDeadline } = await createRequestDueSoon();
      signClaimConcurrently(passDeadline);

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(NO_LONGER_PAYABLE);
      expect(sign).not.toHaveBeenCalled();
    });

    it("serves the payer's claim another of its posts signed before this one's sign-time read", async () => {
      const sign = stubCountedSponsorship(sponsorSignTestTransaction);
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      signClaimConcurrently();

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(200);
      expect(sponsoredTransactionResponseSchema.parse(await response.json()).transaction).toBe(
        concurrentlySigned
      );
      expect(sign).not.toHaveBeenCalled();
    });

    it("refuses to store or return a signature when the request settles while the sponsor signs", async () => {
      const sign = stubCountedSponsorship(async (bytes) => {
        const signed = await sponsorSignTestTransaction(bytes);
        await markSeededRequestPaid(request);
        return signed;
      });
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(400);
      expect(await response.json()).not.toHaveProperty("transaction");
      expect(sign).toHaveBeenCalledTimes(1);
      expect(
        await createSystemPaymentRequestsRepository(env).getSponsoredTransactionClaim(request.id)
      ).toMatchObject({ requestStatus: "paid", signedTransaction: null });
    });

    it("lets a new account claim after the window expires", async () => {
      const sponsorship = stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      expect((await postTransaction(request.public_token)).status).toBe(200);

      rpc.answer("getBlockHeight", 2_000);

      const other = await app.request(
        `/pay/${request.public_token}/tx`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ account: TEST_SOLANA_ADDRESSES.wallet3 }),
        },
        env
      );
      expect(other.status).toBe(200);
      expect(sponsorship).toHaveBeenCalledTimes(2);
    });

    it("keys the sponsor's Kora quota on the payment request, not its wallet", async () => {
      const sponsorship = stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      expect((await postTransaction(request.public_token)).status).toBe(200);
      expect(sponsorship).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ actor: { type: "payment_request", id: request.id } }),
        "payments.pay_request",
        { custodyWalletId: null }
      );
    });

    it("caps one request's sponsor signatures per hour and still replays its signed claim", async () => {
      const sign = vi.fn(sponsorSignTestTransaction);
      stubSponsorship().mockImplementation(() => ({
        providerId: "test",
        getFeePayer: async () => TEST_MOCK_FEE_PAYER,
        signAsFeePayer: sign,
        getSponsorshipConfiguration: () => Promise.reject(new Error("not used")),
        prepareOwnedSubmission: () => Promise.reject(new Error("not used")),
      }));
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      const other = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      // Past the claims' last valid block height, every post re-claims and asks Kora again.
      rpc.answer("getBlockHeight", 2_000);
      for (let attempt = 0; attempt < PAY_SPONSOR_SIGNATURES_PER_HOUR; attempt++) {
        expect((await postTransaction(request.public_token)).status).toBe(200);
      }
      expect(sign).toHaveBeenCalledTimes(PAY_SPONSOR_SIGNATURES_PER_HOUR);

      const refused = await postTransaction(request.public_token);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await refused.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
      expect(sign).toHaveBeenCalledTimes(PAY_SPONSOR_SIGNATURES_PER_HOUR);

      // Another request on the same wallet keeps its own allowance.
      expect((await postTransaction(other.public_token)).status).toBe(200);
      // A live signed claim replays without asking Kora, so the cap never refuses it.
      rpc.answer("getBlockHeight", 900);
      expect((await postTransaction(request.public_token)).status).toBe(200);
      expect(sign).toHaveBeenCalledTimes(PAY_SPONSOR_SIGNATURES_PER_HOUR + 1);
    });

    it("counts only posts that reach the sponsor signature", async () => {
      stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      const sponsorAsPayer = () =>
        app.request(
          `/pay/${request.public_token}/tx`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ account: TEST_MOCK_FEE_PAYER }),
          },
          env
        );

      for (let attempt = 0; attempt <= PAY_SPONSOR_SIGNATURES_PER_HOUR; attempt++) {
        expect((await sponsorAsPayer()).status).toBe(400);
      }
      expect((await postTransaction(request.public_token)).status).toBe(200);
    });

    it("holds each clock hour to the cap across an hour boundary", async () => {
      const sign = vi.fn(sponsorSignTestTransaction);
      stubSponsorship().mockImplementation(() => ({
        providerId: "test",
        getFeePayer: async () => TEST_MOCK_FEE_PAYER,
        signAsFeePayer: sign,
        getSponsorshipConfiguration: () => Promise.reject(new Error("not used")),
        prepareOwnedSubmission: () => Promise.reject(new Error("not used")),
      }));
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3_600_000;
      const now = vi.spyOn(Date, "now");
      onTestFinished(() => now.mockRestore());
      const postAt = async (ms: number) => {
        now.mockReturnValue(ms);
        return (await postTransaction(request.public_token)).status;
      };
      rpc.answer("getBlockHeight", 2_000);

      // Six in the last minute of one hour fill it.
      for (let attempt = 0; attempt < PAY_SPONSOR_SIGNATURES_PER_HOUR; attempt++) {
        expect(await postAt(hour - 30_000)).toBe(200);
      }
      // Just past the boundary the previous hour still counts nearly in full: one more fits.
      expect(await postAt(hour + 30_000)).toBe(200);
      expect(await postAt(hour + 30_000)).toBe(429);
      // Near the next hour's end its weight has decayed, but the hour holds to six.
      const lateStatuses: number[] = [];
      for (let attempt = 0; attempt < PAY_SPONSOR_SIGNATURES_PER_HOUR; attempt++) {
        lateStatuses.push(await postAt(hour + 3_540_000));
      }
      expect(lateStatuses.filter((status) => status === 200)).toHaveLength(
        PAY_SPONSOR_SIGNATURES_PER_HOUR - 1
      );
      expect(lateStatuses.at(-1)).toBe(429);
      expect(sign).toHaveBeenCalledTimes(2 * PAY_SPONSOR_SIGNATURES_PER_HOUR);
    });

    it("keeps the claim when signing fails and signs the stored bytes on retry", async () => {
      const sponsorship = stubSponsorship();
      sponsorship.mockImplementationOnce(() => ({
        providerId: "test",
        getFeePayer: async () => TEST_MOCK_FEE_PAYER,
        signAsFeePayer: () => Promise.reject(new Error("signing timed out")),
        getSponsorshipConfiguration: () => Promise.reject(new Error("not used")),
        prepareOwnedSubmission: () => Promise.reject(new Error("not used")),
      }));
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      expect((await postTransaction(request.public_token)).status).toBe(500);
      const retried = await postTransaction(request.public_token);
      expect(retried.status).toBe(200);
      expect(sponsorship).toHaveBeenCalledTimes(2);
    });

    it("audits a fresh sponsored grant exactly once and keeps replay polls off the ledger", async () => {
      stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      expect((await postTransaction(request.public_token)).status).toBe(200);
      expect((await postTransaction(request.public_token)).status).toBe(200);

      const rows = await getDb(env)
        .prepare(
          "SELECT action, organization_id, metadata FROM audit_logs WHERE resource_type = 'payment_request' AND resource_id = ?"
        )
        .bind(request.id)
        .all();
      expect(rows.results).toHaveLength(1);
      const entry = sponsoredGrantAuditSchema.parse(rows.results[0]);
      expect(entry).toMatchObject({ action: "sign", organization_id: TEST_ORG.id });
      expect(sponsoredGrantMetadataSchema.parse(JSON.parse(entry.metadata))).toMatchObject({
        sponsoredAccount: TEST_SOLANA_ADDRESSES.wallet2,
      });
    });

    it("keeps only the payer's network, and no user agent, on the grant's audit rows (PA-6)", async () => {
      stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      const response = await app.request(
        `/pay/${request.public_token}/tx`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "Mozilla/5.0 (Payer Phone)",
            "X-Forwarded-For": "203.0.113.77",
          },
          body: JSON.stringify({ account: TEST_SOLANA_ADDRESSES.wallet2 }),
        },
        { ...env, TRUST_PROXY_HEADERS: "true" }
      );
      expect(response.status).toBe(200);

      const rows = await getDb(env)
        .prepare(
          `SELECT ip_address, user_agent FROM audit_logs
            WHERE (resource_type = 'payment_request' AND resource_id = ?)
               OR (resource_type = 'audit_ledger' AND metadata::jsonb -> 'target' ->> 'resourceId' = ?)`
        )
        .bind(request.id, request.id)
        .all<{ ip_address: string | null; user_agent: string | null }>();
      expect(rows.results).toHaveLength(2);
      expect(rows.results).toEqual(
        Array(2).fill({ ip_address: "203.0.113.0/24", user_agent: null })
      );
    });

    it("files a fresh grant's audit intent under its tenant with the message digest and mint", async () => {
      stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      expect((await postTransaction(request.public_token)).status).toBe(200);

      const rows = await getDb(env)
        .prepare(
          "SELECT action, organization_id, metadata FROM audit_logs WHERE resource_type = 'audit_ledger' AND metadata::jsonb -> 'target' ->> 'resourceId' = ?"
        )
        .bind(request.id)
        .all();
      expect(rows.results).toHaveLength(1);
      const intent = sponsoredGrantAuditSchema.parse(rows.results[0]);
      expect(intent.organization_id).toBe(TEST_ORG.id);
      const metadata = sponsoredIntentMetadataSchema.parse(JSON.parse(intent.metadata));
      expect(metadata.target).toMatchObject({ action: "sign", resourceType: "payment_request" });
      expect(metadata.target.metadata).toMatchObject({
        organizationId: TEST_ORG.id,
        projectId: SANDBOX_REQUEST_WALLET.projectId,
        tokenMint: SOL_MINT,
        transactionDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(metadata.target.metadata).not.toHaveProperty("token");
    });

    it("records a failed sponsor sign as a failure outcome and errors the route", async () => {
      const sponsorship = stubSponsorship();
      sponsorship.mockImplementationOnce(() => ({
        providerId: "test",
        getFeePayer: async () => TEST_MOCK_FEE_PAYER,
        signAsFeePayer: () => Promise.reject(new Error("kora refused")),
        getSponsorshipConfiguration: () => Promise.reject(new Error("not used")),
        prepareOwnedSubmission: () => Promise.reject(new Error("not used")),
      }));
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      expect((await postTransaction(request.public_token)).status).toBe(500);

      const outcome = await readSponsorOutcome(request.id);
      expect(outcome.status).toBe("failure");
      expect(JSON.parse(outcome.metadata)).toMatchObject({
        auditPhase: "outcome",
        errorCode: "UNCLASSIFIED_ERROR",
      });
      expect(outcome.metadata).not.toContain("kora refused");
    });

    it("refuses and does not store the grant when its audit entry cannot be persisted", async () => {
      stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
      const failure = vi
        .spyOn(AuditService.prototype, "log")
        .mockRejectedValueOnce(new Error("checkpoint store down"));

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(500);
      expect(failure).toHaveBeenCalledTimes(1);
      const claim = await getDb(env)
        .prepare("SELECT sponsored_tx_signed FROM payment_requests WHERE id = ?")
        .bind(request.id)
        .first<{ sponsored_tx_signed: string | null }>();
      expect(claim).toEqual({ sponsored_tx_signed: null });

      const retried = await postTransaction(request.public_token);
      expect(retried.status).toBe(200);
      const rows = await getDb(env)
        .prepare(
          "SELECT id FROM audit_logs WHERE resource_type = 'payment_request' AND resource_id = ?"
        )
        .bind(request.id)
        .all();
      expect(rows.results).toHaveLength(1);
    });

    it("does not open a claim for a payload it cannot build a transaction from", async () => {
      const sponsorship = stubSponsorship();
      const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);

      const malformed = await app.request(
        `/pay/${request.public_token}/tx`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ account: "not-a-solana-address" }),
        },
        env
      );
      expect(malformed.status).toBe(400);
      expect(sponsorship).not.toHaveBeenCalled();

      expect((await postTransaction(request.public_token)).status).toBe(200);
    });

    describe("in a transfer-fee mint", () => {
      const mint = syntheticAddress(356);

      /** Serves `mint` with `bps` basis points of fee, and the payer's funded token account. */
      async function serveFeeMint(bps: number, decimals = 6) {
        resetTransferFeeScheduleCache();
        const payerAta = await associatedTokenAddress(address(TEST_SOLANA_ADDRESSES.wallet2), mint);
        respondMintAccounts(rpc, {
          mints: new Map([
            [
              mint,
              {
                decimals,
                extensions: [
                  transferFeeConfig({ transferFeeBasisPoints: bps, maximumFee: 1_000_000n }),
                ],
              },
            ],
          ]),
          tokenAccounts: new Map([
            [payerAta, { mint, owner: address(TEST_SOLANA_ADDRESSES.wallet2), amount: 2_000_000n }],
          ]),
          clockUnixTimestamp: 1_750_000_000n,
        });
      }

      async function issuedTransfer(response: Response) {
        expect(response.status).toBe(200);
        const body = z
          .object({ transaction: z.string(), message: z.string() })
          .parse(await response.json());
        const transfer = getInstructionsFromCompiledTransactionMessage(
          getCompiledTransactionMessageDecoder().decode(
            getTransactionDecoder().decode(getBase64Encoder().encode(body.transaction)).messageBytes
          )
        ).at(-1);
        expect(transfer?.programAddress).toBe(TOKEN_2022_PROGRAM_ADDRESS);
        return {
          message: body.message,
          data: getTransferCheckedWithFeeInstructionDataDecoder().decode(
            transfer?.data ?? new Uint8Array()
          ),
        };
      }

      it("charges the payer the fee on top, so the recipient receives the amount", async () => {
        stubSponsorship();
        await serveFeeMint(100);
        const request = await createAwaitingTokenPaymentRequest(SANDBOX_REQUEST_WALLET, mint);

        const view = await app.request(`/pay/${request.public_token}`, {}, env);
        expect(await view.json()).toMatchObject({
          amount: "1.5",
          transferFee: "0.015152",
          payerAmount: "1.515152",
          solanaPayUrl: expect.stringContaining(encodeURIComponent("?debit=1.515152")),
        });

        const { message, data } = await issuedTransfer(
          await postTransaction(request.public_token, "1.515152")
        );
        expect(message).toBe(
          `Pay 1.515152 ${resolveTokenLabel(mint)} (1.5 plus a 0.015152 ${resolveTokenLabel(mint)} token transfer fee) to Solana Developer Platform`
        );
        expect(data).toMatchObject({ amount: 1_515_152n, decimals: 6, fee: 15_152n });
      });

      it("states a zero fee, so a fee that starts before the transfer lands fails it on chain", async () => {
        stubSponsorship();
        await serveFeeMint(0);
        const request = await createAwaitingTokenPaymentRequest(SANDBOX_REQUEST_WALLET, mint);

        const { message, data } = await issuedTransfer(await postTransaction(request.public_token));

        expect(data).toMatchObject({ amount: 1_500_000n, fee: 0n });
        expect(message).toBe(`Pay 1.5 ${resolveTokenLabel(mint)} to Solana Developer Platform`);
      });

      it("refuses a link whose total is no longer the one the payer would send", async () => {
        const sign = vi.fn(sponsorSignTestTransaction);
        stubSponsorship().mockImplementation(() => ({
          providerId: "test",
          getFeePayer: async () => TEST_MOCK_FEE_PAYER,
          signAsFeePayer: sign,
          getSponsorshipConfiguration: () => Promise.reject(new Error("not used")),
          prepareOwnedSubmission: () => Promise.reject(new Error("not used")),
        }));
        await serveFeeMint(100);
        const request = await createAwaitingTokenPaymentRequest(SANDBOX_REQUEST_WALLET, mint);

        const response = await postTransaction(request.public_token, "1.5");

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          error: { code: "CONFLICT", details: { payerAmount: "1.515152" } },
        });
        expect(sign).not.toHaveBeenCalled();
        expect(
          await createSystemPaymentRequestsRepository(env).getSponsoredTransactionClaim(request.id)
        ).toBeNull();
      });

      it("links a canonical total for a SOL amount stored with leading zeros", async () => {
        const request = await createAwaitingPaymentRequest(SANDBOX_REQUEST_WALLET);
        await getDb(env)
          .prepare("UPDATE payment_requests SET amount = ? WHERE id = ?")
          .bind(`${"0".repeat(40)}1.5`, request.id)
          .run();

        const view = await app.request(`/pay/${request.public_token}`, {}, env);

        expect(await view.json()).toMatchObject({
          payerAmount: "1.5",
          solanaPayUrl: expect.stringContaining(encodeURIComponent("?debit=1.5")),
        });
      });

      it("accepts the exact link it generates for a mint at high precision", async () => {
        stubSponsorship();
        await serveFeeMint(100, 39);
        const request = await createAwaitingTokenPaymentRequest(SANDBOX_REQUEST_WALLET, mint);
        await getDb(env)
          .prepare("UPDATE payment_requests SET amount = ? WHERE id = ?")
          .bind(`0.${"0".repeat(38)}1`, request.id)
          .run();

        const view = z
          .object({ payerAmount: z.string(), solanaPayUrl: z.string() })
          .parse(await (await app.request(`/pay/${request.public_token}`, {}, env)).json());
        expect(view.payerAmount).toBe(`0.${"0".repeat(38)}2`);
        const link = new URL(decodeURIComponent(view.solanaPayUrl.slice("solana:".length)));

        const response = await app.request(
          `${link.pathname}${link.search}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ account: TEST_SOLANA_ADDRESSES.wallet2 }),
          },
          env
        );

        expect(response.status).toBe(200);
      });

      it("refuses a malformed debit at the route", async () => {
        stubSponsorship();
        await serveFeeMint(100);
        const request = await createAwaitingTokenPaymentRequest(SANDBOX_REQUEST_WALLET, mint);

        const response = await postTransaction(request.public_token, "one-and-a-half");

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
      });

      it("holds a saved claim built under another fee instead of replaying it", async () => {
        stubSponsorship();
        await serveFeeMint(0);
        const request = await createAwaitingTokenPaymentRequest(SANDBOX_REQUEST_WALLET, mint);
        await issuedTransfer(await postTransaction(request.public_token));
        const saved = await createSystemPaymentRequestsRepository(env).getSponsoredTransactionClaim(
          request.id
        );

        await serveFeeMint(100);
        const retry = await postTransaction(request.public_token);

        expect(retry.status).toBe(429);
        expect(retry.headers.get("Retry-After")).not.toBeNull();
        expect(
          await createSystemPaymentRequestsRepository(env).getSponsoredTransactionClaim(request.id)
        ).toEqual(saved);
      });
    });

    it("refuses a request in a mint whose extension rescales amounts before claiming or signing", async () => {
      const sign = vi.fn(sponsorSignTestTransaction);
      stubSponsorship().mockImplementation(() => ({
        providerId: "test",
        getFeePayer: async () => TEST_MOCK_FEE_PAYER,
        signAsFeePayer: sign,
        getSponsorshipConfiguration: () => Promise.reject(new Error("not used")),
        prepareOwnedSubmission: () => Promise.reject(new Error("not used")),
      }));
      const mint = syntheticAddress(355);
      const clockUnixTimestamp = 1_750_000_000n;
      respondMintAccounts(rpc, {
        mints: new Map([
          [
            mint,
            {
              decimals: 6,
              extensions: [
                scaledUiAmountConfig({
                  multiplier: 2,
                  newMultiplier: 2,
                  newMultiplierEffectiveTimestamp: clockUnixTimestamp,
                }),
              ],
            },
          ],
        ]),
        clockUnixTimestamp,
      });
      const request = await createAwaitingTokenPaymentRequest(SANDBOX_REQUEST_WALLET, mint);

      const response = await postTransaction(request.public_token);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: {
          code: "BAD_REQUEST",
          message: "Payments do not support the ScaledUiAmountConfig mint extension",
        },
      });
      expect(sign).not.toHaveBeenCalled();
      expect(
        await createSystemPaymentRequestsRepository(env).getSponsoredTransactionClaim(request.id)
      ).toBeNull();
    });
  });
});
