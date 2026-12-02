import { SdpEarnError } from "@sdp/earn/errors";
import type { VaultProviderErrorCode } from "@sdp/earn/types";
import {
  RpcHttpStatusError,
  RpcTimeoutError,
  RpcUnavailableError,
  SdpRpcError,
} from "@sdp/rpc/errors";
import { describe, expect, it } from "vitest";
import { badRequest, providerUnavailable } from "@/lib/errors";
import { VaultDeadlineTimeoutError } from "./vault-deadline";
import {
  classifyWithdrawalRouteFailure,
  rethrowVaultProviderFailure,
  VaultRouteRefusedError,
} from "./vault-refusals";

class TestProviderError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/**
 * Every shared vault provider code and the answer the API gives it. A change
 * to this table is a public status change; review it as one.
 */
const STATUS_BY_CODE = {
  INVALID_AMOUNT: 400,
  DEPOSIT_REFUSED: 400,
  WITHDRAW_REFUSED: 400,
  SLIPPAGE_EXCEEDED: 400,
  REDEMPTION_REFUSED: 400,
  COMPLIANCE_APPROVAL_REQUIRED: 400,
  INVALID_QUEUE_PARAMETERS: 400,
  WITHDRAWAL_REQUEST_NOT_FOUND: 409,
  VAULT_UNREADABLE: 503,
  REQUEST_UNREADABLE: 503,
  POSITION_UNREADABLE: 503,
  SWAP_UNAVAILABLE: 503,
  DEPLOYMENT_NOT_CONFIGURED: "rethrown",
  CLUSTER_UNSUPPORTED: "rethrown",
  UNSUPPORTED_VAULT: "rethrown",
  INCOMPATIBLE_DEPLOYMENT: "rethrown",
  PROGRAM_MISMATCH: "rethrown",
  MINT_MISMATCH: "rethrown",
} as const satisfies Record<VaultProviderErrorCode, 400 | 409 | 503 | "rethrown">;

describe("classifyWithdrawalRouteFailure", () => {
  const rateLimited = Object.assign(
    new Error("The Solana RPC answered HTTP 429 while reading rent.", {
      cause: new RpcHttpStatusError(429, "Too Many Requests"),
    }),
    { code: "PROGRAM_MISMATCH" }
  );
  it.each([
    ["a route refusal", new VaultRouteRefusedError("Withdrawals are paused"), "next"],
    ["a provider refusal code", new TestProviderError("WITHDRAW_REFUSED", "paused"), "next"],
    ["a redemption refusal code", new TestProviderError("REDEMPTION_REFUSED", "closed"), "next"],
    [
      "queue terms the contract rejects",
      new TestProviderError("INVALID_QUEUE_PARAMETERS", "x"),
      "next",
    ],
    ["an unreadable vault", new TestProviderError("VAULT_UNREADABLE", "down"), "retry"],
    ["an unusable swap", new TestProviderError("SWAP_UNAVAILABLE", "garbage"), "retry"],
    ["a swap port's outage", new SdpEarnError("PROVIDER_UNAVAILABLE", "Jupiter down"), "retry"],
    ["an answered 503", providerUnavailable("Earn provider is temporarily unavailable"), "retry"],
    [
      "an expired deadline",
      new VaultDeadlineTimeoutError("Quoting timed out after 20000ms"),
      "retry",
    ],
    ["a code wrapping an RPC 429", rateLimited, "retry"],
    ["a fan-out failing on RPC", new AggregateError([rateLimited, rateLimited], "reads"), "retry"],
    ["a caller's amount", new TestProviderError("INVALID_AMOUNT", "too fine"), "stop"],
    ["a slippage miss", new TestProviderError("SLIPPAGE_EXCEEDED", "price moved"), "stop"],
    ["a closed request", new TestProviderError("WITHDRAWAL_REQUEST_NOT_FOUND", "gone"), "stop"],
    [
      "a caller fault",
      badRequest("A custody strategy operation cannot override its fee payer"),
      "stop",
    ],
    ["an unexplained failure", new Error("unexpected provider failure"), "stop"],
  ] as const)("sorts %s into %s", (_label, cause, outcome) => {
    expect(classifyWithdrawalRouteFailure(cause).outcome).toBe(outcome);
  });

  it("reports a raw refusal code as a route refusal", () => {
    const failure = classifyWithdrawalRouteFailure(
      new TestProviderError("WITHDRAW_REFUSED", "Vault teller is paused")
    );
    if (failure.outcome !== "next") throw new Error("Expected a route refusal");
    expect(failure.refusal).toBeInstanceOf(VaultRouteRefusedError);
    expect(failure.refusal.message).toBe("Vault teller is paused");
  });
});

describe("rethrowVaultProviderFailure", () => {
  it.each(Object.entries(STATUS_BY_CODE))("answers %s with %s", (code, status) => {
    const error = new TestProviderError(code, "provider failure");
    if (status === "rethrown") {
      expect(() => rethrowVaultProviderFailure(error)).toThrow(error);
    } else {
      expect(() => rethrowVaultProviderFailure(error)).toThrow(
        expect.objectContaining({ statusCode: status })
      );
    }
  });

  it.each([
    [
      "a swap port's own outage",
      new SdpEarnError("PROVIDER_UNAVAILABLE", "Jupiter is unavailable"),
    ],
    ["an expired vault deadline", new VaultDeadlineTimeoutError("Quoting timed out after 20000ms")],
  ])("answers %s with the sanitized 503", (_label, error) => {
    expect(() => rethrowVaultProviderFailure(error)).toThrow(
      expect.objectContaining({
        code: "PROVIDER_UNAVAILABLE",
        statusCode: 503,
        message: "Earn provider is temporarily unavailable. Try again.",
      })
    );
  });

  it("tags only route refusals for the next withdrawal route", () => {
    const answer = (code: string) => {
      try {
        rethrowVaultProviderFailure(new TestProviderError(code, "provider failure"));
      } catch (error) {
        return error;
      }
    };
    for (const code of [
      "DEPOSIT_REFUSED",
      "WITHDRAW_REFUSED",
      "REDEMPTION_REFUSED",
      "COMPLIANCE_APPROVAL_REQUIRED",
      "INVALID_QUEUE_PARAMETERS",
    ])
      expect(answer(code)).toBeInstanceOf(VaultRouteRefusedError);
    expect(answer("INVALID_AMOUNT")).not.toBeInstanceOf(VaultRouteRefusedError);
    expect(answer("SLIPPAGE_EXCEEDED")).not.toBeInstanceOf(VaultRouteRefusedError);
    expect(answer("SLIPPAGE_EXCEEDED")).toMatchObject({
      details: { reason: "slippage_exceeded" },
    });
  });

  it("carries a provider refusal's own sentence to the caller", () => {
    expect(() =>
      rethrowVaultProviderFailure(
        new TestProviderError("DEPOSIT_REFUSED", "provider refused the request")
      )
    ).toThrow(
      expect.objectContaining({
        code: "BAD_REQUEST",
        statusCode: 400,
        message: "provider refused the request",
      })
    );
  });

  it("maps a queue request that closed during cancellation build to a 409", () => {
    expect(() =>
      rethrowVaultProviderFailure(
        new TestProviderError(
          "WITHDRAWAL_REQUEST_NOT_FOUND",
          "The queued withdrawal no longer exists or is already closed"
        )
      )
    ).toThrow(
      expect.objectContaining({
        code: "CONFLICT",
        statusCode: 409,
        message: "The queued withdrawal no longer exists or is already closed",
      })
    );
  });

  it("maps unreadable provider state to a sanitized retryable 503", () => {
    expect(() =>
      rethrowVaultProviderFailure(
        new TestProviderError("VAULT_UNREADABLE", "RPC returned 429 from a secret endpoint")
      )
    ).toThrow(
      expect.objectContaining({
        code: "PROVIDER_UNAVAILABLE",
        statusCode: 503,
        message: "Earn provider is temporarily unavailable. Try again.",
      })
    );
  });

  it("preserves unknown failures for the global error boundary", () => {
    const cause = new TestProviderError("NEW_PROVIDER_FAILURE", "unexpected provider failure");
    expect(() => rethrowVaultProviderFailure(cause)).toThrow(cause);
  });

  it.each([
    new RpcUnavailableError("not_configured", "Private endpoint is unavailable", {
      cluster: "devnet",
    }),
    new RpcTimeoutError(100),
    new RpcHttpStatusError(503, "Private RPC endpoint returned 503"),
  ])("maps a raw $name to a sanitized retryable 503", (error) => {
    expect(() => rethrowVaultProviderFailure(error)).toThrow(
      expect.objectContaining({
        code: "PROVIDER_UNAVAILABLE",
        statusCode: 503,
        message: "Earn provider is temporarily unavailable. Try again.",
      })
    );
  });

  it("preserves missing cluster scope as an internal fault", () => {
    const error = new SdpRpcError("CLUSTER_SCOPE_MISSING", "Cluster scope is missing");
    expect(() => rethrowVaultProviderFailure(error)).toThrow(error);
  });
});
