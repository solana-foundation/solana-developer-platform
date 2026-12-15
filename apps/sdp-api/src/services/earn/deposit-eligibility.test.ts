import type { EarnRuntimeContext, EarnVaultProvider } from "@sdp/earn/types";
import { RpcUnavailableError } from "@sdp/rpc/errors";
import { describe, expect, it, vi } from "vitest";
import { AppError } from "@/lib/errors";
import { assertVaultDepositEligible, readVaultDepositEligibility } from "./deposit-eligibility";
import { VaultDeadlineExceededError } from "./vault-deadline";

const runtime: EarnRuntimeContext = { env: {}, environment: "production" };
const input = { providerReference: "FundMint1111", owner: "OwnerWallet1111" };

/** A provider error before translation, matched on the shared code shape. */
class TestProviderError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "TestProviderError";
  }
}

const baseClient = {
  provider: "wisdomtree",
  declaredSupport: { sourceKinds: ["rwa"], depositTokens: ["USDC"] },
  listStrategies: async () => [],
} as unknown as EarnVaultProvider;

describe("assertVaultDepositEligible", () => {
  it("preserves RPC outage identity for the API's RPC_UNAVAILABLE retry response", async () => {
    const outage = new RpcUnavailableError("upstream_unavailable", "RPC unavailable", {
      cluster: "mainnet-beta",
    });
    const client = Object.assign(Object.create(baseClient), {
      checkDepositEligibility: vi.fn().mockRejectedValue(outage),
    });
    await expect(readVaultDepositEligibility(client, runtime, input)).rejects.toBe(outage);
  });
  it("is a no-op for providers without the capability (today's permissionless vaults)", async () => {
    await expect(assertVaultDepositEligible(baseClient, runtime, input)).resolves.toBeUndefined();
  });

  it("passes an eligible verdict through silently", async () => {
    const check = vi.fn().mockResolvedValue({ eligible: true });
    const client = Object.assign(Object.create(baseClient), { checkDepositEligibility: check });
    await expect(assertVaultDepositEligible(client, runtime, input)).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledWith(runtime, input);
  });

  it("reports an eligibility conflict without disclosing the wallet restriction", async () => {
    const reason = "This wallet is currently ineligible to receive shares of this fund.";
    const client = Object.assign(Object.create(baseClient), {
      checkDepositEligibility: vi.fn().mockResolvedValue({
        eligible: false,
        reason,
        restriction: "fund_frozen",
      }),
    });
    await expect(assertVaultDepositEligible(client, runtime, input)).rejects.toMatchObject({
      statusCode: 409,
      code: "CONFLICT",
      message: reason,
      details: { provider: "wisdomtree", owner: input.owner, reason: "deposit_ineligible" },
    });
  });

  it("propagates a provider outage rather than failing open", async () => {
    const client = Object.assign(Object.create(baseClient), {
      checkDepositEligibility: vi.fn().mockRejectedValue(new Error("connect unreachable")),
    });
    await expect(assertVaultDepositEligible(client, runtime, input)).rejects.toThrowError(
      /connect unreachable/
    );
  });

  it("answers an unreadable issuer with the documented retryable 503, before translation", async () => {
    // The raw provider error, exactly the WisdomTree package throws it when
    // the compliance config is missing or untrustworthy (VAULT_UNREADABLE) —
    // fed to the shared read before any HTTP translation happens, so the
    // shared read is what maps it.
    const client = Object.assign(Object.create(baseClient), {
      checkDepositEligibility: vi
        .fn()
        .mockRejectedValue(
          new TestProviderError("VAULT_UNREADABLE", "WisdomTree wallet eligibility is unavailable.")
        ),
    });
    const failure = await readVaultDepositEligibility(client, runtime, input).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(AppError);
    expect(failure).toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
      statusCode: 503,
      // The sanitized answer, with no provider internals exposed.
      message: "Earn provider is temporarily unavailable. Try again.",
    });
  });

  it("answers a verdict whose deadline expired with the same retryable 503", async () => {
    // The chain read outlived the workflow's VaultDeadline, which throws the
    // deadline error type — a slow issuer is an outage a caller can retry,
    // never an internal 500.
    const client = Object.assign(Object.create(baseClient), {
      checkDepositEligibility: vi
        .fn()
        .mockRejectedValue(
          new VaultDeadlineExceededError("Checking WisdomTree wallet eligibility", 20_000)
        ),
    });
    const failure = await readVaultDepositEligibility(client, runtime, input).then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(AppError);
    expect(failure).toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
      statusCode: 503,
      message: "Earn provider is temporarily unavailable. Try again.",
    });
  });
});
