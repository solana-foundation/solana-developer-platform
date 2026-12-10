import assert from "node:assert/strict";
import type { CustodyOperation } from "@sdp/custody/client";
import {
  PROVIDER_CALL_FAILURES,
  type ProviderCallConflictReason,
  ProviderCallError,
  type ProviderCallFailure,
  type ProviderCallFault,
} from "@sdp/custody/outcome";
import { SigningError, type SigningErrorCode } from "@sdp/custody/signing";
import { SdpEarnError, type SdpEarnErrorCode } from "@sdp/earn/errors";
import { FeePaymentError, type FeePaymentErrorCode } from "@sdp/fee-payment/port";
import { SdpPaymentsError, type SdpPaymentsErrorCode } from "@sdp/payments/errors";
import {
  RpcTimeoutError,
  RpcUnavailableError,
  SdpRpcError,
  type SdpRpcErrorCode,
} from "@sdp/rpc/errors";
import type { CustodyProvider } from "@sdp/types/custody";
import { SDP_RAMP_PROVIDER_MATURITY } from "@sdp/types/release-channels";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createApp, type SdpPlugin } from "@/app";
import { DatabaseUnavailableError } from "@/db/client";
import { AppError, type ErrorCode, isErrorCode } from "@/lib/errors";
import { type ValidatedBodyContext, validateBody } from "@/middleware/validate";
import { rootLogger } from "@/runtime/logger";
import { env as baseEnv } from "@/test/helpers/env";
import { recordLoggedEvents } from "@/test/helpers/log-events";
import { rpcHttpError } from "@/test/helpers/rpc-errors";
import { clearKVStores } from "@/test/mocks/kv";

const THROW_PATH = "/__internal_error_test_throw";
const VALIDATED_BODY_PATH = "/__internal_error_test_validated_body";
const validatedBodySchema = z.object({ name: z.string() });
const SECRET_APP_ERROR_PATH = "/__secret_app_error_test_throw";
const SECRET_RPC_ERROR_PATH = "/__secret_rpc_error_test_throw";
const SECRET_PAYMENTS_ERROR_PATH = "/__secret_payments_error_test_throw";
const SECRET_SIGNING_ERROR_PATH = "/__secret_signing_error_test_throw";
const SECRET_UNEXPECTED_ERROR_PATH = "/__secret_unexpected_error_test_throw";
const FEE_ERROR_PATH = "/__fee_error_test_throw";
const FEE_REJECTED_PATH = "/__fee_rejected_test_throw";
const FEE_AMBIGUOUS_PATH = "/__fee_ambiguous_test_throw";
const FEE_UNAVAILABLE_PATH = "/__fee_unavailable_test_throw";
const FEE_NETWORK_PATH = "/__fee_network_test_throw";
const FEE_RATE_LIMITED_PATH = "/__fee_rate_limited_test_throw";
const PII_UNEXPECTED_ERROR_PATH = "/__pii_unexpected_error_test_throw";
const IDEMPOTENCY_REUSED_PATH = "/__idempotency_reused_test_throw";
const DATABASE_UNAVAILABLE_PATH = "/__database_unavailable_test_throw";
const RPC_RATE_LIMITED_PATH = "/__rpc_rate_limited_test_throw";
const RPC_TIMEOUT_PATH = "/__rpc_timeout_test_throw";
const RPC_UNAUTHORIZED_PATH = "/__rpc_unauthorized_test_throw";
const RPC_NOT_CONFIGURED_PATH = "/__rpc_not_configured_test_throw";
const RPC_CLUSTER_MISMATCH_PATH = "/__rpc_cluster_mismatch_test_throw";

function buildApp() {
  const app = createApp({ rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY });
  // Mount a route that throws after createApp returns, so we exercise the
  // onError path without modifying the production createApp surface.
  app.all(THROW_PATH, () => {
    throw new Error("test trigger for onError");
  });
  app.all(SECRET_APP_ERROR_PATH, () => {
    throw new AppError("BAD_REQUEST", "Invalid appSecret=privy-secret", {
      appSecret: "privy-secret",
      tokenId: "tok_public",
    });
  });
  app.all(SECRET_RPC_ERROR_PATH, () => {
    throw new SdpRpcError("SOLANA_RPC_ERROR", "Invalid apiKey=rpc-secret", {
      apiKey: "rpc-secret",
      endpoint: "https://rpc.example",
    });
  });
  app.all(SECRET_PAYMENTS_ERROR_PATH, () => {
    throw new SdpPaymentsError(
      "PROVIDER_UNAVAILABLE",
      "Invalid apiKey=ramp-secret",
      { apiKey: "ramp-secret", provider: "moonpay" },
      { providerMessage: "quote service down for jane.doe@example.com" }
    );
  });
  app.all(SECRET_SIGNING_ERROR_PATH, () => {
    throw new SigningError(
      'Privy API error: 401 - {"appSecret":"privy-secret"}',
      "PROVIDER_NOT_CONFIGURED"
    );
  });
  app.all(SECRET_UNEXPECTED_ERROR_PATH, () => {
    throw Object.assign(new Error("privateKey=raw-private-key"), {
      context: { authorization: "Bearer raw-token" },
      cause: { password: "pw" },
    });
  });
  // A counterparty failure as a provider actually reports it: the submitted
  // identity echoed back in the message, and the request payload hung off the
  // error as `context`.
  app.all(PII_UNEXPECTED_ERROR_PATH, () => {
    throw Object.assign(new Error("Provider rejected jane.doe@example.com (phone=+15551234567)"), {
      context: {
        counterpartyId: "cp_1",
        identity: { firstName: "Jane", lastName: "Doe", dateOfBirth: "1988-04-02" },
        walletAddress: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
      },
      cause: { accountNumber: "000123456789" },
    });
  });
  app.all(FEE_ERROR_PATH, () => {
    throw new FeePaymentError(
      "Failed to sign and send transaction: RPC Error -32000: Invalid transaction: Transaction simulation failed: Error processing Instruction 0: custom program error: 0x1",
      "SIGNING_FAILED"
    );
  });
  app.all(IDEMPOTENCY_REUSED_PATH, () => {
    throw new AppError("IDEMPOTENCY_KEY_REUSED");
  });
  app.all(DATABASE_UNAVAILABLE_PATH, () => {
    throw new DatabaseUnavailableError(new Error("timeout exceeded when trying to connect"), {
      totalCount: 10,
      idleCount: 0,
      waitingCount: 42,
    });
  });
  app.all(RPC_RATE_LIMITED_PATH, (c) => {
    c.set("projectEnvironment", "production");
    throw rpcHttpError(429);
  });
  app.all(RPC_TIMEOUT_PATH, () => {
    throw new RpcTimeoutError(30_000);
  });
  app.all(RPC_UNAUTHORIZED_PATH, () => {
    throw rpcHttpError(401);
  });
  app.all(RPC_NOT_CONFIGURED_PATH, (c) => {
    c.set("projectEnvironment", "sandbox");
    throw new RpcUnavailableError(
      "not_configured",
      "SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL is not a devnet endpoint",
      { cluster: "devnet", envKey: "SOLANA_RPC_HELIUS_DEVNET_API_KEY_URL" }
    );
  });
  app.all(RPC_CLUSTER_MISMATCH_PATH, () => {
    throw new RpcUnavailableError("cluster_mismatch", "serves a different cluster", {
      cluster: "mainnet-beta",
      genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    });
  });
  app.all(FEE_REJECTED_PATH, () => {
    throw new FeePaymentError(
      "Failed to sign transaction as fee payer: Kora Error -32001: Validation error: Mutable transfer-hook authority found on mint account CXk2AMBfi3TwaEL2468s6zP8xq9NxTXjp9gjMgzeUynM",
      "PROVIDER_REJECTED"
    );
  });
  app.all(FEE_UNAVAILABLE_PATH, () => {
    throw new FeePaymentError("Kora breaker open", "PROVIDER_NOT_AVAILABLE");
  });
  app.all(FEE_NETWORK_PATH, () => {
    throw new FeePaymentError(
      "Failed to get fee payer address: Unexpected token '<'",
      "NETWORK_ERROR"
    );
  });
  app.all(FEE_RATE_LIMITED_PATH, () => {
    throw new FeePaymentError("Kora rate limited", "RATE_LIMITED");
  });
  app.all(FEE_AMBIGUOUS_PATH, () => {
    throw new FeePaymentError("KMS response timed out after signing", "SIGNING_FAILED");
  });
  return app;
}

describe("createApp onError HTTPException mapping", () => {
  it("maps malformed JSON on a validated route to the standard 400 envelope", async () => {
    const app = buildApp();
    app.post(
      VALIDATED_BODY_PATH,
      validateBody(validatedBodySchema),
      (c: ValidatedBodyContext<typeof validatedBodySchema>) => c.json(c.req.valid("json"))
    );

    const res = await app.request(
      VALIDATED_BODY_PATH,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      },
      baseEnv
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("BAD_REQUEST");
    expect(body.error.message).toBe("Malformed JSON in request body");
  });
});

describe("createApp plugin registration", () => {
  it("registers plugin routes under /v1", async () => {
    const plugin: SdpPlugin = {
      name: "test-plugin",
      register(v1) {
        v1.get("/test-plugin", (c) => c.json({ ok: true }));
      },
    };
    const app = createApp({
      rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
      plugins: [plugin],
    });

    const res = await app.request("/v1/test-plugin", {}, baseEnv);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it("rejects a /v1 body above the global backstop limit with 413", async () => {
    const plugin: SdpPlugin = {
      name: "body-limit-test",
      register(v1) {
        v1.post("/body-limit-test", (c) => c.json({ ok: true }));
      },
    };
    const app = createApp({
      rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
      plugins: [plugin],
    });

    const res = await app.request(
      "/v1/body-limit-test",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "x".repeat(1024 * 1024 + 1),
      },
      baseEnv
    );

    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("rejects a /pay body above 4 KiB with 413", async () => {
    const app = createApp({ rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY });

    const res = await app.request(
      "/pay/pay_tok_body_limit/tx",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "x".repeat(4097),
      },
      baseEnv
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: { code: "PAYLOAD_TOO_LARGE", message: "Request body is too large" },
      meta: { requestId: expect.any(String) },
    });
  });

  it("returns 404 for an unregistered route when no plugins are passed", async () => {
    const app = createApp({ rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY });

    const res = await app.request("/v1/test-plugin", {}, baseEnv);

    expect(res.status).toBe(404);
  });

  it("throws when two plugins share the same name", () => {
    const make = (name: string): SdpPlugin => ({ name, register: () => {} });

    expect(() =>
      createApp({
        rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
        plugins: [make("dup"), make("dup")],
      })
    ).toThrow(/dup/);
  });
});

describe("createApp route log privacy", () => {
  it("keeps unmatched and dynamic path secrets out of timing and error logs", async () => {
    const info = vi.spyOn(rootLogger, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(rootLogger, "error").mockImplementation(() => undefined);
    try {
      const app = createApp({ rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY });
      app.get("/health/fail/:secret", () => {
        throw new Error("test trigger");
      });
      const unmatched = "/health/sk_path_secret?api_key=sk_query_secret";
      const failed = "/health/fail/sk_path_secret?api_key=sk_query_secret";

      expect((await app.request(unmatched, {}, baseEnv)).status).toBe(404);
      expect((await app.request(failed, {}, baseEnv)).status).toBe(500);

      const logged = JSON.stringify([info.mock.calls, error.mock.calls]);
      expect(logged).not.toContain("sk_path_secret");
      expect(logged).not.toContain("sk_query_secret");
      expect(error).toHaveBeenCalled();
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  });
});

describe("createApp onError", () => {
  beforeEach(async () => {
    // These requests are anonymous, so they share the per-IP anonymous window
    // with every suite this worker ran in the same minute; start it empty.
    await clearKVStores(baseEnv);
  });

  it("answers an unexpected error with the 500 INTERNAL_ERROR envelope", async () => {
    const app = buildApp();

    const res = await app.request(THROW_PATH, {}, baseEnv);

    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INTERNAL_ERROR");
  });

  it("maps fee payment program errors to product-safe messages", async () => {
    const app = buildApp();

    const res = await app.request(FEE_ERROR_PATH, {}, baseEnv);

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("TRANSACTION_FAILED");
    expect(body.error.message).toBe(
      "The wallet used for this payment does not have enough funds. Add funds and try again."
    );
    expect(body.error.message).not.toContain("custom program error");
  });

  it("answers 503 with Retry-After when the database could not take the request", async () => {
    const app = buildApp();

    const res = await app.request(DATABASE_UNAVAILABLE_PATH, {}, baseEnv);

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("2");
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: { code: "SERVICE_UNAVAILABLE" } });
    // The pool's own wording stays in the logs, not in the response.
    expect(text).not.toContain("timeout exceeded");
  });

  // HOO-1886: every way RPC can be unavailable is one 503 with a reason.
  it.each([
    [RPC_RATE_LIMITED_PATH, { reason: "upstream_unavailable", cluster: "mainnet-beta" }, "2"],
    [RPC_TIMEOUT_PATH, { reason: "upstream_unavailable" }, "2"],
    [RPC_NOT_CONFIGURED_PATH, { reason: "not_configured", cluster: "devnet" }, null],
    [RPC_CLUSTER_MISMATCH_PATH, { reason: "cluster_mismatch", cluster: "mainnet-beta" }, null],
  ])("answers %s with 503 RPC_UNAVAILABLE and its reason", async (path, details, retryAfter) => {
    const app = buildApp();

    const res = await app.request(path, {}, baseEnv);

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe(retryAfter);
    const text = await res.text();
    const body = z
      .object({ error: z.object({ code: z.string(), details: z.record(z.string(), z.unknown()) }) })
      .parse(JSON.parse(text));
    expect(body.error.code).toBe("RPC_UNAVAILABLE");
    expect(body.error.details).toEqual(details);
    // Env keys and genesis hashes stay in the logs.
    expect(text).not.toContain("SOLANA_RPC_");
    expect(text).not.toContain("EtWTRABZ");
  });

  it("leaves a persistent RPC error out of RPC_UNAVAILABLE", async () => {
    const app = buildApp();

    const res = await app.request(RPC_UNAUTHORIZED_PATH, {}, baseEnv);

    expect(res.status).toBe(500);
    expect(res.headers.get("Retry-After")).toBeNull();
  });

  // HOO-1918: the IETF draft's 422 for a reused Idempotency-Key must reach the
  // client as 422, not fall through the status whitelist to 500.
  it("answers an AppError's 422 as 422", async () => {
    const app = buildApp();

    const res = await app.request(IDEMPOTENCY_REUSED_PATH, {}, baseEnv);

    expect(res.status).toBe(422);
    const body = z.object({ error: z.object({ code: z.string() }) }).parse(await res.json());
    expect(body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("maps deterministic signing rejections to a 422 that does not ask for a retry", async () => {
    const app = buildApp();

    const res = await app.request(FEE_REJECTED_PATH, {}, baseEnv);

    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("SIGNING_REJECTED");
    expect(body.error.message).not.toContain("Try again");
    expect(body.error.message).not.toContain("temporarily unavailable");
    expect(body.error.message).not.toContain("CXk2AMBfi3TwaEL2468s6zP8xq9NxTXjp9gjMgzeUynM");
  });

  // A sponsor outage is not a custody outage. The copy used to say "signing
  // provider", which sent whoever read it to check custody.
  it.each([
    [FEE_UNAVAILABLE_PATH, "unavailable"],
    [FEE_NETWORK_PATH, "unreachable"],
  ])("names the fee sponsor, not the signer, when the sponsor is %s", async (path) => {
    const app = buildApp();

    const res = await app.request(path, {}, baseEnv);

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("PROVIDER_UNAVAILABLE");
    expect(body.error.message).toBe("Transaction fees can't be sponsored right now. Try again.");
    expect(body.error.message).not.toContain("signing provider");
  });

  it("names the fee sponsor when it rate limits or rejects", async () => {
    const app = buildApp();

    const limited = await app.request(FEE_RATE_LIMITED_PATH, {}, baseEnv);
    expect(limited.status).toBe(429);
    const limitedBody = (await limited.json()) as { error: { code: string; message: string } };
    expect(limitedBody.error).toEqual({
      code: "RATE_LIMITED",
      message: "The transaction fee sponsor is busy. Try again.",
    });

    const rejected = await app.request(FEE_REJECTED_PATH, {}, baseEnv);
    const rejectedBody = (await rejected.json()) as { error: { message: string } };
    expect(rejectedBody.error.message).toContain("fee sponsor rejected this transaction");
  });

  it("keeps unclassified signing failures on the retryable 502 path", async () => {
    const app = buildApp();

    const res = await app.request(FEE_AMBIGUOUS_PATH, {}, baseEnv);

    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("TRANSACTION_FAILED");
    expect(body.error.message).toContain("Try again");
  });

  it("redacts app error messages and details", async () => {
    const app = buildApp();

    const res = await app.request(SECRET_APP_ERROR_PATH, {}, baseEnv);

    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: { message: string; details: Record<string, unknown> };
    };
    expect(JSON.stringify(body)).not.toContain("privy-secret");
    expect(body.error.message).toBe("Invalid appSecret=[REDACTED]");
    expect(body.error.details).toEqual({
      appSecret: "[REDACTED]",
      tokenId: "tok_public",
    });
  });

  it("redacts RPC error messages and details", async () => {
    const app = buildApp();

    const res = await app.request(SECRET_RPC_ERROR_PATH, {}, baseEnv);

    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      error: { message: string; details: Record<string, unknown> };
    };
    expect(JSON.stringify(body)).not.toContain("rpc-secret");
    expect(body.error.message).toBe("Invalid apiKey=[REDACTED]");
    expect(body.error.details).toEqual({
      apiKey: "[REDACTED]",
      endpoint: "https://rpc.example",
    });
  });

  it("redacts payments error messages and details, and logs diagnostics it never returns", async () => {
    const loggerError = vi.spyOn(rootLogger, "error").mockImplementation(() => undefined);
    const app = buildApp();

    const res = await app.request(SECRET_PAYMENTS_ERROR_PATH, {}, baseEnv);

    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      error: { code: string; message: string; details: Record<string, unknown> };
    };
    expect(JSON.stringify(body)).not.toContain("ramp-secret");
    expect(JSON.stringify(body)).not.toContain("quote service down");
    expect(body.error.code).toBe("PROVIDER_UNAVAILABLE");
    expect(body.error.message).toBe("Invalid apiKey=[REDACTED]");
    expect(body.error.details).toEqual({
      apiKey: "[REDACTED]",
      provider: "moonpay",
    });
    const logged = loggerError.mock.calls.find(
      ([payload]) =>
        typeof payload === "object" &&
        payload !== null &&
        "event" in payload &&
        payload.event === "sdp_api_payments_provider_error"
    );
    expect(logged?.[0]).toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
      status: 503,
      error_diagnostics: { providerMessage: "quote service down for [REDACTED_EMAIL]" },
    });
    loggerError.mockRestore();
  });

  it("uses safe signing provider messages", async () => {
    const app = buildApp();

    const res = await app.request(SECRET_SIGNING_ERROR_PATH, {}, baseEnv);

    expect(res.status).toBe(503);
    const body = z
      .object({ error: z.object({ code: z.string(), message: z.string() }) })
      .parse(await res.json());
    expect(body.error.code).toBe("PROVIDER_NOT_CONFIGURED");
    expect(body.error.message).toBe(
      "The signing provider is not configured. Check provider configuration and try again."
    );
    expect(JSON.stringify(body)).not.toContain("privy-secret");
  });

  it("redacts unexpected error log context", async () => {
    const consoleError = vi.spyOn(rootLogger, "error").mockImplementation(() => undefined);
    const app = buildApp();

    await app.request(SECRET_UNEXPECTED_ERROR_PATH, {}, baseEnv);

    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).not.toContain("raw-private-key");
    expect(logged).not.toContain("raw-token");
    expect(logged).not.toContain("pw");
    expect(logged).toContain("[REDACTED]");
    consoleError.mockRestore();
  });

  it("scrubs counterparty PII from the unexpected-error log", async () => {
    const loggerError = vi.spyOn(rootLogger, "error").mockImplementation(() => undefined);
    const app = buildApp();

    const res = await app.request(PII_UNEXPECTED_ERROR_PATH, {}, baseEnv);

    const logged = JSON.stringify(loggerError.mock.calls);
    expect(logged).not.toContain("jane.doe@example.com");
    expect(logged).not.toContain("+15551234567");
    expect(logged).not.toContain("Jane");
    expect(logged).not.toContain("1988-04-02");
    expect(logged).not.toContain("000123456789");
    expect(logged).toContain("cp_1");
    expect(logged).toContain("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");

    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("jane.doe@example.com");
    loggerError.mockRestore();
  });
});

const HANDLED_ERROR_PATH = "/__handled_error_test_throw";

/** A family's codes, from a record that a new code in the family leaves incomplete. */
function codesOf<Code extends string>(codes: Record<Code, true>): Code[] {
  return Object.keys(codes).filter((code): code is Code => Object.hasOwn(codes, code));
}

/** The status an answer must carry: its code's own (`AppError`'s), or none checked. */
type ExpectedStatus = "own" | "unchecked";

type HandledError = [label: string, thrown: () => Error, status: ExpectedStatus];

// One case per code each error family the handler recognizes can carry. Each record lists its
// family's whole code union, so a new code fails to compile here until it runs through the handler.
const HANDLED_ERRORS: HandledError[] = [
  ...codesOf<SigningErrorCode>({
    PROVIDER_NOT_CONFIGURED: true,
    WALLET_NOT_FOUND: true,
    INVALID_REQUEST: true,
    NETWORK_ERROR: true,
    ALREADY_INITIALIZED: true,
    NOT_FOUND: true,
    CONFLICT: true,
    PROVIDER_CREDENTIAL_INVALID: true,
    POLICY_REFUSED: true,
  }).map(
    (code): HandledError => [
      `SigningError ${code}`,
      () => new SigningError("test failure", code),
      "own",
    ]
  ),
  ...codesOf<FeePaymentErrorCode>({
    PROVIDER_NOT_AVAILABLE: true,
    INSUFFICIENT_BALANCE: true,
    TRANSACTION_TOO_LARGE: true,
    PROVIDER_REJECTED: true,
    SIGNING_FAILED: true,
    SUBMISSION_FAILED: true,
    NETWORK_ERROR: true,
    RATE_LIMITED: true,
  }).map(
    (code): HandledError => [
      `FeePaymentError ${code}`,
      () => new FeePaymentError("test failure", code),
      // An ambiguous sponsor failure is TRANSACTION_FAILED at 502 on purpose (mapFeePaymentError).
      "unchecked",
    ]
  ),
  ...codesOf<SdpRpcErrorCode>({
    BAD_REQUEST: true,
    SOLANA_RPC_ERROR: true,
    RPC_UNAVAILABLE: true,
    CLUSTER_SCOPE_MISSING: true,
    CLUSTER_SCOPE_CONFLICT: true,
  }).map(
    (code): HandledError => [
      `SdpRpcError ${code}`,
      () => new SdpRpcError(code, "test failure"),
      "own",
    ]
  ),
  ...codesOf<SdpPaymentsErrorCode>({
    BAD_REQUEST: true,
    CONFLICT: true,
    RATE_LIMITED: true,
    INTERNAL_ERROR: true,
    PROVIDER_NOT_CONFIGURED: true,
    PROVIDER_UNAVAILABLE: true,
    PROVIDER_RESPONSE_INVALID: true,
    ESTIMATE_NOT_AVAILABLE: true,
  }).map(
    (code): HandledError => [
      `SdpPaymentsError ${code}`,
      () => new SdpPaymentsError(code, "test failure"),
      "own",
    ]
  ),
  ...codesOf<SdpEarnErrorCode>({
    BAD_REQUEST: true,
    CONFLICT: true,
    RATE_LIMITED: true,
    INTERNAL_ERROR: true,
    NOT_IMPLEMENTED: true,
    PROVIDER_NOT_CONFIGURED: true,
    PROVIDER_UNAVAILABLE: true,
  }).map(
    (code): HandledError => [
      `SdpEarnError ${code}`,
      () => new SdpEarnError(code, "test failure"),
      "own",
    ]
  ),
  [
    "RpcUnavailableError",
    () => new RpcUnavailableError("not_configured", "test failure", { cluster: "devnet" }),
    "own",
  ],
  [
    "DatabaseUnavailableError",
    () =>
      new DatabaseUnavailableError(new Error("test failure"), {
        totalCount: 1,
        idleCount: 0,
        waitingCount: 1,
      }),
    "own",
  ],
  ["HTTPException 400", () => new HTTPException(400, { message: "test failure" }), "own"],
  ["unknown Error", () => new Error("test failure"), "own"],
];

const errorCodeBody = z.object({ error: z.object({ code: z.string() }) });

/** The provider and operation every failure below is thrown under. */
const TRANSFER_READ = { provider: "fireblocks", operation: "transfer.read" } as const;

// Each kind with the fault and provider HTTP status it carries here, and what the caller and the log see.
const PROVIDER_CALL_ANSWERS = {
  no_answer: {
    fault: { kind: "no_answer" },
    providerStatus: null,
    status: 502,
    code: "CUSTODY_ERROR",
    message: "Fireblocks did not answer. Check provider status and try again.",
    details: TRANSFER_READ,
    logged: "no_answer",
  },
  refused_by_proxy: {
    fault: { kind: "refused_by_proxy" },
    providerStatus: 403,
    status: 502,
    code: "CUSTODY_ERROR",
    message: "SDP could not send the request to Fireblocks. Try again shortly.",
    details: TRANSFER_READ,
    logged: "refused_by_proxy_403",
  },
  provider_fault: {
    fault: { kind: "provider_fault" },
    providerStatus: 503,
    status: 502,
    code: "CUSTODY_ERROR",
    message: "Fireblocks could not complete the request. Check provider status and try again.",
    details: TRANSFER_READ,
    logged: "provider_fault_503",
  },
  unreadable_answer: {
    fault: { kind: "unreadable_answer" },
    providerStatus: 207,
    status: 502,
    code: "CUSTODY_ERROR",
    message: "Fireblocks returned an answer SDP could not read.",
    details: TRANSFER_READ,
    logged: "unreadable_answer_207",
  },
  invalid_signature: {
    fault: { kind: "invalid_signature" },
    providerStatus: 201,
    status: 502,
    code: "CUSTODY_ERROR",
    message: "Fireblocks returned a signature SDP could not accept.",
    details: TRANSFER_READ,
    logged: "invalid_signature_201",
  },
  conflict: {
    fault: { kind: "conflict", reason: "provider_reported" },
    providerStatus: 409,
    status: 409,
    code: "CONFLICT",
    message:
      "Fireblocks reports a conflicting request. Check the request's status before trying again.",
    details: { ...TRANSFER_READ, reason: "provider_reported" },
    logged: "conflict_provider_reported_409",
  },
  credential: {
    fault: { kind: "credential" },
    providerStatus: 401,
    status: 400,
    code: "BAD_REQUEST",
    message: "Fireblocks refused this credential. Check the provider API user and try again.",
    details: TRANSFER_READ,
    logged: "credential_401",
  },
  rate_limited: {
    fault: { kind: "rate_limited" },
    providerStatus: 429,
    status: 503,
    code: "PROVIDER_UNAVAILABLE",
    message: "Fireblocks is limiting requests. Try again shortly.",
    details: TRANSFER_READ,
    logged: "rate_limited_429",
  },
  rejected: {
    fault: { kind: "rejected" },
    providerStatus: 422,
    status: 502,
    code: "CUSTODY_ERROR",
    message: "Fireblocks rejected the request.",
    details: TRANSFER_READ,
    logged: "rejected_422",
  },
} as const satisfies Record<
  ProviderCallFailure,
  {
    fault: ProviderCallFault;
    providerStatus: number | null;
    status: number;
    code: ErrorCode;
    message: string;
    details:
      | { provider: CustodyProvider; operation: CustodyOperation }
      | {
          provider: CustodyProvider;
          operation: CustodyOperation;
          reason: ProviderCallConflictReason;
        };
    logged: string;
  }
>;

describe("createApp onError error codes", () => {
  beforeEach(async () => {
    // These requests are anonymous, so they share the per-IP anonymous window
    // with every suite this worker ran in the same minute; start it empty.
    await clearKVStores(baseEnv);
  });

  it.each(HANDLED_ERRORS)(
    "answers a thrown %s with an ErrorCode",
    async (label, thrown, status) => {
      const app = createApp({ rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY });
      app.all(HANDLED_ERROR_PATH, () => {
        throw thrown();
      });

      const res = await app.request(HANDLED_ERROR_PATH, {}, baseEnv);

      const { code } = errorCodeBody.parse(await res.json()).error;
      // ERROR_CODES is exactly what the OpenAPI error envelope lists (spec.test.ts).
      assert(isErrorCode(code), `${label} answered ${code}, which ERROR_CODES does not list`);
      if (status === "own") {
        expect(res.status).toBe(new AppError(code).statusCode);
      }
    }
  );

  it.each(
    Object.keys(PROVIDER_CALL_FAILURES).filter((kind): kind is ProviderCallFailure =>
      Object.hasOwn(PROVIDER_CALL_FAILURES, kind)
    )
  )(
    "answers a %s provider call failure with its code, naming the provider and operation, and none of the provider's answer",
    async (kind) => {
      const { fault, providerStatus, status, code, message, details, logged } =
        PROVIDER_CALL_ANSWERS[kind];
      const thrown = new ProviderCallError("fireblocks", "transfer.read", fault, providerStatus, {
        cause: new Error("Fireblocks answered: vault account frozen"),
      });
      const vendorErrors = recordLoggedEvents(["sdp_api_vendor_error"]);
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      const app = createApp({ rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY });
      app.all(HANDLED_ERROR_PATH, () => {
        throw thrown;
      });

      const res = await app.request(HANDLED_ERROR_PATH, {}, baseEnv);

      expect(res.status).toBe(status);
      // The whole body, so provider wording or the provider's HTTP status in any field fails it.
      expect(await res.json()).toStrictEqual({
        error: { code, message, details },
        meta: { requestId: expect.any(String) },
      });
      expect(vendorErrors()).toEqual([
        ["error", expect.objectContaining({ vendor: "fireblocks", code: logged, status })],
      ]);
    }
  );

  it("answers an unmatched route with an ErrorCode", async () => {
    const app = createApp({ rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY });

    const res = await app.request("/__no_such_route", {}, baseEnv);

    const { code } = errorCodeBody.parse(await res.json()).error;
    assert(isErrorCode(code), `an unmatched route answered ${code}`);
    expect(res.status).toBe(new AppError(code).statusCode);
  });
});
