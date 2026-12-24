import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as feePayment from "@sdp/fee-payment";
import { createKoraAdapter } from "@sdp/fee-payment";
import { KoraAdapter } from "@sdp/fee-payment/kora.adapter";
import { FeePaymentError } from "@sdp/fee-payment/port";
import { runInClusterScope } from "@sdp/rpc/scope";
import {
  type Address,
  address,
  type Blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase58Codec,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MoneyAdmissionSubject } from "@/lib/money-admission";
import { runAsMoneyPrincipal } from "@/lib/money-principal";
import type { SdpDeploymentMode } from "@/lib/runtime-env";
import * as moneyEvents from "@/runtime/money-path-events";
import * as executionMode from "@/services/custody/execution-mode";
import { ProjectService } from "@/services/project.service";
import {
  createSponsorshipFeePayment,
  isKoraSponsorshipConfigured,
  resolveProjectSponsorshipScope,
  resolveRequestSponsorshipScope,
  type SponsorshipScope,
} from "@/services/sponsorship.service";
import { ALL_API_KEY_GRANTS } from "@/test/fixtures/api-keys";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import { testClerkContext } from "@/test/helpers/clerk-context";
import { env as testEnv } from "@/test/helpers/env";
import { admittedMoneyFacts } from "@/test/helpers/money-admission";
import {
  garbageSignTestTransaction,
  sponsorSignTestTransaction,
  TEST_MOCK_FEE_PAYER,
} from "@/test/helpers/sponsor-signing";
import type { Env } from "@/types/env";

const projectMocks = { getProject: vi.fn() };

const readMoneyAdmissionFacts = vi.hoisted(() => vi.fn());

vi.mock("@/lib/money-admission", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/money-admission")>()),
  readMoneyAdmissionFacts,
}));

const FEE_PAYER = TEST_MOCK_FEE_PAYER;

const BLOCKHASH = getBase58Codec().decode(new Uint8Array(32).fill(7)) as Blockhash;

const SANDBOX = { projectId: "project_1", environment: "sandbox" } as const;
const PRODUCTION = { projectId: "project_1", environment: "production" } as const;

const SPONSORED_WALLET: SponsorshipScope = {
  organizationId: "org_test_sponsorship",
  projectId: "project_1",
  actor: { type: "wallet", id: "cwlt_1" },
};

/** The custody wallet the sponsored transfer signs with. */
const SIGNING_WALLET = { custodyWalletId: "cwlt_1" } as const;
const NO_CUSTODY_WALLET = { custodyWalletId: null } as const;

const KORA_URLS = {
  devnet: "https://kora-devnet.sponsorship.sdp.test",
  mainnet: "https://kora-mainnet.sponsorship.sdp.test",
} as const;

const BOTH_CLUSTERS_ENV: Env = {
  ...testEnv,
  KORA_DEVNET_URL: KORA_URLS.devnet,
  KORA_MAINNET_URL: KORA_URLS.mainnet,
};

function buildTransaction(): Uint8Array {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (current) => setTransactionMessageFeePayer(FEE_PAYER, current),
    (current) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: BLOCKHASH, lastValidBlockHeight: 100n },
        current
      )
  );
  return new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
}

function otherTransaction(): Uint8Array {
  const message = pipe(
    createTransactionMessage({ version: "legacy" }),
    (current) => setTransactionMessageFeePayer(FEE_PAYER, current),
    (current) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: BLOCKHASH, lastValidBlockHeight: 200n },
        current
      )
  );
  return new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
}

describe("sponsorship identity boundary", () => {
  beforeEach(() => {
    vi.spyOn(executionMode, "assertSynchronousCustodyWallet").mockResolvedValue("local");
    readMoneyAdmissionFacts.mockResolvedValue(admittedMoneyFacts({ organizationStatus: "active" }));
    vi.spyOn(feePayment, "createKoraAdapter");
    vi.spyOn(ProjectService.prototype, "getProject").mockImplementation(projectMocks.getProject);
    projectMocks.getProject.mockReset();
  });
  afterEach(() => vi.restoreAllMocks());
  it("builds a versioned tenant and actor scoped Kora user_id", () => {
    runInClusterScope({ projectId: "project/one", environment: "production" }, () =>
      createSponsorshipFeePayment<"payments">(
        BOTH_CLUSTERS_ENV,
        {
          organizationId: "org:alpha",
          projectId: "project/one",
          actor: { type: "api_key", id: "key:primary" },
        },
        "payments.transfer",
        SIGNING_WALLET
      )
    );
    expect(createKoraAdapter).toHaveBeenCalledWith(
      BOTH_CLUSTERS_ENV,
      "sdp:v1:production:org%3Aalpha:project:project%2Fone:api_key:key%3Aprimary"
    );
  });
  it("rejects an incomplete scope instead of emitting an unscoped identity", () => {
    expect(() =>
      runInClusterScope(SANDBOX, () =>
        createSponsorshipFeePayment<"payments">(
          testEnv,
          {
            organizationId: "org_test_sponsorship",
            projectId: "project_1",
            actor: { type: "user", id: " " },
          },
          "payments.transfer",
          SIGNING_WALLET
        )
      )
    ).toThrow("Sponsorship actor id is required");
    expect(createKoraAdapter).not.toHaveBeenCalled();
  });
  it("reaches each concurrent scope's own cluster's Kora", async () => {
    const devnetSigner = address(getBase58Codec().decode(new Uint8Array(32).fill(1)));
    const mainnetSigner = address(getBase58Codec().decode(new Uint8Array(32).fill(2)));
    const signerByKoraUrl = new Map<string, Address>([
      [KORA_URLS.devnet, devnetSigner],
      [KORA_URLS.mainnet, mainnetSigner],
    ]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { signer_address: signerByKoraUrl.get(String(input)) },
      })
    );
    const sponsorFor = (clusterScope: typeof SANDBOX | typeof PRODUCTION) =>
      runInClusterScope(clusterScope, () =>
        createSponsorshipFeePayment<"payments">(
          BOTH_CLUSTERS_ENV,
          SPONSORED_WALLET,
          "payments.transfer",
          SIGNING_WALLET
        ).getFeePayer()
      );

    await expect(Promise.all([sponsorFor(SANDBOX), sponsorFor(PRODUCTION)])).resolves.toEqual([
      devnetSigner,
      mainnetSigner,
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("refuses a production scope before signing when the mainnet paymaster is not wired", () => {
    expect(() =>
      runInClusterScope(PRODUCTION, () =>
        createSponsorshipFeePayment<"payments">(
          testEnv,
          SPONSORED_WALLET,
          "payments.transfer",
          SIGNING_WALLET
        )
      )
    ).toThrow(expect.objectContaining({ code: "PROVIDER_NOT_AVAILABLE" }));
  });
  it.each([
    { scope: SANDBOX, configured: true },
    { scope: PRODUCTION, configured: false },
  ])(
    "reports a $scope.environment scope's paymaster as configured: $configured",
    ({ scope, configured }) => {
      expect(runInClusterScope(scope, () => isKoraSponsorshipConfigured(testEnv))).toBe(configured);
    }
  );
  function localFeePayment(
    signAsFeePayer: (transaction: Uint8Array) => Promise<Uint8Array>,
    subject: MoneyAdmissionSubject,
    movement: "payments.transfer" | "earn.deposit"
  ) {
    return feePaymentIn("local", signAsFeePayer, subject, movement);
  }
  function feePaymentIn(
    mode: SdpDeploymentMode,
    signAsFeePayer: (transaction: Uint8Array) => Promise<Uint8Array>,
    subject: MoneyAdmissionSubject,
    movement: "payments.transfer" | "earn.deposit"
  ) {
    vi.spyOn(KoraAdapter.prototype, "getFeePayer").mockResolvedValue(FEE_PAYER);
    vi.spyOn(KoraAdapter.prototype, "signAsFeePayer").mockImplementation(signAsFeePayer);
    return runInClusterScope(SANDBOX, () =>
      createSponsorshipFeePayment<"payments" | "earn">(
        { ...testEnv, SDP_DEPLOYMENT_MODE: mode },
        {
          organizationId: "org_test_sponsorship",
          projectId: "project_1",
          actor: { type: "user", id: "usr_test_sponsorship" },
        },
        movement,
        subject
      )
    );
  }
  it.each(["HTTP", "worker"] as const)(
    "emits one structured refusal from %s sponsorship without logging provider payloads",
    async (source) => {
      const refusal = new FeePaymentError(
        "Kora Error -32092: private-provider-payload",
        "PROVIDER_REJECTED"
      );
      const event = vi.spyOn(moneyEvents, "logEvent");
      const sponsor = localFeePayment(
        async () => {
          throw refusal;
        },
        SIGNING_WALLET,
        "earn.deposit"
      );
      if (source === "HTTP") {
        let result: PromiseSettledResult<Uint8Array> | undefined;
        const app = new Hono().post("/v1/operations/operation/submit", async (c) => {
          [result] = await Promise.allSettled([sponsor.signAsFeePayer(buildTransaction())]);
          return c.body(null, 204);
        });
        await app.request("/v1/operations/operation/submit", { method: "POST" });
        expect(result).toEqual({ status: "rejected", reason: refusal });
      } else {
        await expect(sponsor.signAsFeePayer(buildTransaction())).rejects.toBe(refusal);
      }
      const refusals = event.mock.calls.filter(
        ([, payload]) => payload.event === "sdp_api_sponsorship_refused"
      );
      expect(refusals).toEqual([
        [
          "warn",
          {
            event: "sdp_api_sponsorship_refused",
            environment: "sandbox",
            cluster: "devnet",
            organization_id: "org_test_sponsorship",
            project_id: "project_1",
            custody_wallet_id: "cwlt_1",
            movement: "earn.deposit",
            provider: "kora",
            code: "PROVIDER_REJECTED",
          },
        ],
      ]);
      expect(JSON.stringify(refusals)).not.toContain("private-provider-payload");
    }
  );

  it.each([
    ["NETWORK_ERROR", "Response lost"],
    ["PROVIDER_NOT_AVAILABLE", "Kora Error -32092: discovery refused"],
    ["PROVIDER_NOT_AVAILABLE", "Kora Error -32032: Unauthorized"],
  ] as const)("does not emit a deterministic refusal for %s (%s)", async (code, message) => {
    const event = vi.spyOn(moneyEvents, "logEvent");
    const error = new FeePaymentError(message, code);
    const sponsor = localFeePayment(
      async () => {
        throw error;
      },
      SIGNING_WALLET,
      "earn.deposit"
    );
    await expect(sponsor.signAsFeePayer(buildTransaction())).rejects.toBe(error);
    expect(
      event.mock.calls.filter(([, payload]) => payload.event === "sdp_api_sponsorship_refused")
    ).toEqual([]);
  });

  // With the network unreachable, only a managed sponsor refuses: a local one signs
  // with no budget preflight.
  it("prices a managed sponsor signature for the budget before Kora signs", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const signAsFeePayer = vi.fn(async (transaction: Uint8Array) => transaction);
    const feePayment = feePaymentIn("managed", signAsFeePayer, SIGNING_WALLET, "payments.transfer");

    await expect(feePayment.signAsFeePayer(buildTransaction())).rejects.toMatchObject({
      code: "PROVIDER_NOT_AVAILABLE",
      message: "Sponsorship preflight is unavailable",
    });
    expect(signAsFeePayer).not.toHaveBeenCalled();
  });
  it("signs a local sponsor signature with no budget preflight", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const signedTransaction = await sponsorSignTestTransaction(buildTransaction());
    const feePayment = feePaymentIn(
      "local",
      async () => signedTransaction,
      SIGNING_WALLET,
      "payments.transfer"
    );

    await expect(feePayment.signAsFeePayer(buildTransaction())).resolves.toStrictEqual(
      signedTransaction
    );
  });
  it("refuses a local sponsor signature for a start the organization may not make", async () => {
    readMoneyAdmissionFacts.mockResolvedValue(
      admittedMoneyFacts({ organizationStatus: "deleted" })
    );
    const signAsFeePayer = vi.fn(async (transaction: Uint8Array) => transaction);
    const feePayment = localFeePayment(signAsFeePayer, SIGNING_WALLET, "payments.transfer");

    await expect(feePayment.signAsFeePayer(buildTransaction())).rejects.toMatchObject({
      code: "FORBIDDEN",
      reason: "organization_inactive",
    });
    expect(signAsFeePayer).not.toHaveBeenCalled();
  });
  it("refuses `/pay` sponsorship when that project movement is disabled", async () => {
    readMoneyAdmissionFacts.mockResolvedValue(
      admittedMoneyFacts({ disabledMovements: ["payments.pay_request"] })
    );
    vi.spyOn(KoraAdapter.prototype, "getFeePayer").mockResolvedValue(FEE_PAYER);
    const signAsFeePayer = vi
      .spyOn(KoraAdapter.prototype, "signAsFeePayer")
      .mockImplementation(async (transaction) => transaction);
    const feePayment = runInClusterScope(SANDBOX, () =>
      createSponsorshipFeePayment<"payments">(
        { ...testEnv, SDP_DEPLOYMENT_MODE: "local" },
        SPONSORED_WALLET,
        "payments.pay_request",
        NO_CUSTODY_WALLET
      )
    );

    await expect(feePayment.signAsFeePayer(buildTransaction())).rejects.toMatchObject({
      code: "FORBIDDEN",
      reason: "movement_disabled",
    });
    expect(readMoneyAdmissionFacts).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: SPONSORED_WALLET.organizationId, projectId: SPONSORED_WALLET.projectId },
      "payments.pay_request",
      NO_CUSTODY_WALLET
    );
    expect(signAsFeePayer).not.toHaveBeenCalled();
  });
  // SOLA9-834: the sponsor names the custody wallet it pays for, so a key whose
  // wallet scope dropped that wallet after the custody signer admitted it gets
  // no sponsor signature either.
  const selectedKey = (walletListed: boolean | null) =>
    admittedMoneyFacts({
      principal: {
        kind: "api_key",
        key: {
          status: "active",
          expires_at: null,
          rotation_deadline: null,
          grants: ["transfers.execute"],
          walletScope: "selected",
          walletListed,
        },
      },
    });
  it("reads the sponsored custody wallet and refuses a key whose scope no longer lists it", async () => {
    readMoneyAdmissionFacts.mockResolvedValue(selectedKey(false));
    const signAsFeePayer = vi.fn(async (transaction: Uint8Array) => transaction);
    const feePayment = localFeePayment(signAsFeePayer, SIGNING_WALLET, "payments.transfer");

    await expect(feePayment.signAsFeePayer(buildTransaction())).rejects.toMatchObject({
      code: "FORBIDDEN",
      reason: "wallet_out_of_scope",
    });
    expect(readMoneyAdmissionFacts).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: "org_test_sponsorship", projectId: "project_1" },
      "payments.transfer",
      SIGNING_WALLET
    );
    expect(signAsFeePayer).not.toHaveBeenCalled();
  });
  it("sponsors a key that still lists the custody wallet", async () => {
    readMoneyAdmissionFacts.mockResolvedValue(selectedKey(true));
    const signedTransaction = await sponsorSignTestTransaction(buildTransaction());
    const feePayment = localFeePayment(
      async () => signedTransaction,
      SIGNING_WALLET,
      "payments.transfer"
    );

    await expect(feePayment.signAsFeePayer(buildTransaction())).resolves.toStrictEqual(
      signedTransaction
    );
  });
  it("refuses an exit's sponsor signature for a wallet outside the key's scope, as the custody signer does", async () => {
    readMoneyAdmissionFacts.mockResolvedValue(selectedKey(false));
    vi.spyOn(KoraAdapter.prototype, "getFeePayer").mockResolvedValue(FEE_PAYER);
    const signAsFeePayer = vi
      .spyOn(KoraAdapter.prototype, "signAsFeePayer")
      .mockImplementation(async (transaction) => transaction);
    const feePayment = runInClusterScope(SANDBOX, () =>
      createSponsorshipFeePayment<"dvp">(
        { ...testEnv, SDP_DEPLOYMENT_MODE: "local" },
        SPONSORED_WALLET,
        "dvp.cancel",
        SIGNING_WALLET
      )
    );

    await expect(
      runAsMoneyPrincipal({ kind: "api_key", apiKeyId: "key_1" }, () =>
        feePayment.signAsFeePayer(buildTransaction())
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN", reason: "wallet_out_of_scope" });
    expect(signAsFeePayer).not.toHaveBeenCalled();
  });
  it("sponsors a `/pay` transaction, which names no custody wallet, without a wallet check", async () => {
    readMoneyAdmissionFacts.mockResolvedValue(selectedKey(null));
    const signedTransaction = await sponsorSignTestTransaction(buildTransaction());
    const feePayment = localFeePayment(
      async () => signedTransaction,
      NO_CUSTODY_WALLET,
      "payments.transfer"
    );

    await expect(feePayment.signAsFeePayer(buildTransaction())).resolves.toStrictEqual(
      signedTransaction
    );
    expect(readMoneyAdmissionFacts).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "payments.transfer",
      { custodyWalletId: null }
    );
  });
  it("refuses local sponsor bytes without the sponsor signature", async () => {
    const feePayment = localFeePayment(
      async (transaction) => transaction,
      SIGNING_WALLET,
      "payments.transfer"
    );
    await expect(feePayment.signAsFeePayer(buildTransaction())).rejects.toThrow(
      "missing the sponsor fee-payer signature"
    );
  });
  it("refuses local sponsor bytes whose signature does not verify", async () => {
    const feePayment = localFeePayment(
      async (transaction) => garbageSignTestTransaction(transaction),
      SIGNING_WALLET,
      "payments.transfer"
    );
    await expect(feePayment.signAsFeePayer(buildTransaction())).rejects.toThrow(
      "invalid sponsor fee-payer signature"
    );
  });
  it("refuses local sponsor bytes returned over a different message", async () => {
    const feePayment = localFeePayment(
      () => sponsorSignTestTransaction(otherTransaction()),
      SIGNING_WALLET,
      "payments.transfer"
    );
    const lifecycle = {
      persistSigned: vi.fn(),
      markStarted: vi.fn(),
      hasStarted: vi.fn(),
    };
    await expect(feePayment.prepareOwnedSubmission(buildTransaction(), lifecycle)).rejects.toThrow(
      "came back over a different message"
    );
    expect(lifecycle.persistSigned).not.toHaveBeenCalled();
  });
  it("adapts local providers to the owned persist-before-marker lifecycle", async () => {
    const signedTransaction = await sponsorSignTestTransaction(buildTransaction());
    const feePayment = localFeePayment(
      async () => signedTransaction,
      SIGNING_WALLET,
      "payments.transfer"
    );
    const lifecycle = {
      persistSigned: vi.fn().mockResolvedValue(undefined),
      markStarted: vi.fn().mockResolvedValue(undefined),
      hasStarted: vi.fn(),
    };
    const submission = await feePayment.prepareOwnedSubmission(buildTransaction(), lifecycle);
    expect(submission.signedTransaction).toStrictEqual(signedTransaction);
    expect(lifecycle.persistSigned).toHaveBeenCalledWith(submission);
    expect(lifecycle.persistSigned.mock.invocationCallOrder[0]).toBeLessThan(
      lifecycle.markStarted.mock.invocationCallOrder[0]
    );
    expect(lifecycle.hasStarted).not.toHaveBeenCalled();
    await expect(submission.releaseDefinitelyUnbroadcast(new Error("preflight"))).resolves.toBe(
      undefined
    );
  });
  it("derives request actors from authenticated middleware state, not request input", async () => {
    const app = new Hono<{
      Bindings: Env;
    }>();
    app.use("*", async (c, next) => {
      c.set("apiKey", {
        id: "key_trusted",
        organizationId: "org_trusted",
        projectId: "project_stale",
        grants: ALL_API_KEY_GRANTS,
        environment: "sandbox",
        walletAccess: { scope: "all" } as const,
      });
      await runInClusterScope({ projectId: "project_trusted", environment: "production" }, next);
    });
    app.get("/probe", (c) => c.json(resolveRequestSponsorshipScope(c)));
    const response = await app.request(
      "/probe?user_id=attacker",
      { headers: { "x-project-id": "project_attacker" } },
      testEnv
    );
    expect(await response.json()).toEqual({
      organizationId: "org_trusted",
      projectId: "project_trusted",
      actor: { type: "api_key", id: "key_trusted" },
    });
  });
  it("derives a user-scoped identity for authenticated Clerk users", async () => {
    const app = new Hono<{
      Bindings: Env;
    }>();
    app.use("*", async (c, next) => {
      c.set("clerk", await testClerkContext(testEnv));
      c.set("projectId", "project_trusted");
      c.set("projectEnvironment", "sandbox");
      await runInClusterScope({ projectId: "project_trusted", environment: "sandbox" }, next);
    });
    app.get("/probe", (c) => c.json(resolveRequestSponsorshipScope(c)));
    const response = await app.request("/probe", {}, testEnv);
    expect(await response.json()).toEqual({
      organizationId: TEST_ORG.id,
      projectId: "project_trusted",
      actor: { type: "user", id: TEST_USER.id },
    });
  });
  it("refuses Clerk sponsorship outside a cluster scope", async () => {
    const app = new Hono<{
      Bindings: Env;
    }>();
    app.use("*", async (c, next) => {
      c.set("clerk", await testClerkContext(testEnv));
      await next();
    });
    app.get("/probe", (c) => {
      expect(() => resolveRequestSponsorshipScope(c)).toThrow(
        expect.objectContaining({ code: "CLUSTER_SCOPE_MISSING" })
      );
      return c.text("checked");
    });
    const response = await app.request("/probe", {}, testEnv);
    expect(response.status).toBe(200);
  });
  it("derives background and public scopes from persisted project ownership", async () => {
    projectMocks.getProject.mockResolvedValue({
      id: "project_stored",
      organizationId: "org_stored",
      environment: "production",
      status: "active",
    });
    const scope = await runInClusterScope(
      { projectId: "project_stored", environment: "production" },
      () =>
        resolveProjectSponsorshipScope(testEnv, {
          organizationId: "org_stored",
          projectId: "project_stored",
          actor: { type: "wallet", id: "wallet_stored" },
        })
    );
    expect(scope).toEqual({
      organizationId: "org_stored",
      projectId: "project_stored",
      actor: { type: "wallet", id: "wallet_stored" },
    });
  });
  it("refuses a persisted project from another environment than the open scope", async () => {
    projectMocks.getProject.mockResolvedValue({
      id: "project_stored",
      organizationId: "org_stored",
      environment: "production",
      status: "active",
    });
    await expect(
      runInClusterScope({ projectId: "project_stored", environment: "sandbox" }, () =>
        resolveProjectSponsorshipScope(testEnv, {
          organizationId: "org_stored",
          projectId: "project_stored",
          actor: { type: "wallet", id: "wallet_stored" },
        })
      )
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
  it.each([
    { label: "is missing", project: null },
    {
      label: "belongs to another organization",
      project: {
        id: "project_stored",
        organizationId: "org_other",
        environment: "production",
        status: "active",
      },
    },
    {
      label: "is archived",
      project: {
        id: "project_stored",
        organizationId: "org_claimed",
        environment: "production",
        status: "archived",
      },
    },
  ])("refuses a persisted project that $label", async ({ project }) => {
    projectMocks.getProject.mockResolvedValue(project);
    await expect(
      resolveProjectSponsorshipScope(testEnv, {
        organizationId: "org_claimed",
        projectId: "project_stored",
        actor: { type: "wallet", id: "wallet_stored" },
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("sponsorship construction guard", () => {
  const FEE_PAYMENT_CONSTRUCTORS = new Set(["createKoraAdapter", "KoraAdapter"]);
  const FEE_PAYMENT_SPECIFIER = `@sdp/fee-payment(?:/[^"']*)?`;
  const OPAQUE_IMPORT_PATTERNS = [
    new RegExp(String.raw`import\s+\*\s+as\s+[\w$]+\s+from\s+["']${FEE_PAYMENT_SPECIFIER}["']`),
    new RegExp(String.raw`import\s+(?!type\b)[\w$]+\s+from\s+["']${FEE_PAYMENT_SPECIFIER}["']`),
    new RegExp(
      String.raw`import\s+(?!type\b)[\w$]+\s*,[^;]*\sfrom\s+["']${FEE_PAYMENT_SPECIFIER}["']`
    ),
    new RegExp(
      String.raw`export\s+\*(?:\s+as\s+[\w$]+)?\s+from\s+["']${FEE_PAYMENT_SPECIFIER}["']`
    ),
    new RegExp(String.raw`require\(\s*["']${FEE_PAYMENT_SPECIFIER}["']\s*\)`),
    new RegExp(String.raw`import\(\s*["']${FEE_PAYMENT_SPECIFIER}["']\s*\)`),
  ];
  const NAMED_IMPORT_PATTERN =
    /(?:import|export)\s*{([^}]+)}\s*from\s*["']@sdp\/fee-payment(?:\/[^"']*)?["']/g;
  function sourceFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return sourceFiles(entryPath);
      }
      return entry.isFile() && entry.name.endsWith(".ts") ? [entryPath] : [];
    });
  }
  function constructsFeePaymentAdapter(relativePath: string, source: string): boolean {
    if (
      relativePath === "services/sponsorship.service.ts" ||
      relativePath.startsWith("test/") ||
      relativePath.includes("/test/") ||
      relativePath.endsWith(".test.ts") ||
      relativePath.endsWith(".spec.ts")
    ) {
      return false;
    }
    if (OPAQUE_IMPORT_PATTERNS.some((pattern) => pattern.test(source))) {
      return true;
    }
    for (const match of source.matchAll(NAMED_IMPORT_PATTERN)) {
      const importedNames = match[1].split(",").map(
        (entry) =>
          entry
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)[0]
      );
      if (importedNames.some((name) => FEE_PAYMENT_CONSTRUCTORS.has(name))) {
        return true;
      }
    }
    return false;
  }
  it("keeps production Kora adapter construction behind the owned boundary", () => {
    const apiSourceRoot = path.resolve(import.meta.dirname, "..");
    const files = sourceFiles(apiSourceRoot);
    // An empty walk cannot tell "covered" from "scanned nothing".
    expect(files.length).toBeGreaterThan(400);
    const violations = files
      .map((file) => path.relative(apiSourceRoot, file).split(path.sep).join("/"))
      .filter((relativePath) =>
        constructsFeePaymentAdapter(
          relativePath,
          readFileSync(path.join(apiSourceRoot, relativePath), "utf8")
        )
      );
    expect(violations).toEqual([]);
  });
});
