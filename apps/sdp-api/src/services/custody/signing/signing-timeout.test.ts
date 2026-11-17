import { SigningError } from "@sdp/custody/signing";
import {
  generateKeyPairSigner,
  isTransactionModifyingSigner,
  isTransactionPartialSigner,
  isTransactionSendingSigner,
  type SignatureBytes,
  type SignatureDictionary,
  type TransactionModifyingSigner,
  type TransactionPartialSigner,
  type TransactionSendingSigner,
} from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import * as loggerModule from "@/runtime/logger";
import { RINGS_UNSIGNED_GRACE_MS } from "@/services/jobs/poll-rings-indexing";
import { STUCK_PROCESSING_AFTER_MS } from "@/services/jobs/track-pending-transfers";
import { required } from "@/test/helpers/required";
import { signingTimedOut } from "./sign-with-wallet";
import {
  boundSigningTime,
  custodySigningTimeoutMs,
  isCustodySigningDeadline,
  MAX_CUSTODY_SIGNING_TIMEOUT_MS,
  warnIfCustodySigningBudgetCapped,
} from "./signing-timeout";

const { address: SIGNER_ADDRESS } = await generateKeyPairSigner();

describe("boundSigningTime", () => {
  it("reports a bound running out, the signer's or a custody client wait's, as a signing deadline, and nothing else as one", async () => {
    vi.useFakeTimers();
    try {
      const signer: TransactionPartialSigner = {
        address: SIGNER_ADDRESS,
        signTransactions: vi.fn(() => new Promise<never>(() => undefined)),
      };
      const bounded = boundSigningTime(signer, 1_000);
      if (!isTransactionPartialSigner(bounded)) {
        throw new Error("the bounded signer lost signTransactions");
      }
      const failure = bounded.signTransactions([]).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(isCustodySigningDeadline(await failure)).toBe(true);
      expect(isCustodySigningDeadline(signingTimedOut(1_000))).toBe(true);
      expect(isCustodySigningDeadline(new SigningError("down", "NETWORK_ERROR"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a signing call that outlives the bound as a retryable network error, and aborts the provider", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const signer: TransactionPartialSigner = {
        address: SIGNER_ADDRESS,
        signTransactions: vi.fn((_transactions, config) => {
          signal = config?.abortSignal;
          return new Promise<never>(() => undefined);
        }),
      };
      const bounded = boundSigningTime(signer, 100);
      if (!isTransactionPartialSigner(bounded)) throw new Error("Expected partial signer");
      const signing = bounded.signTransactions([]);
      const rejected = expect(signing).rejects.toMatchObject({ code: "NETWORK_ERROR" });
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      await expect(signing).rejects.toBeInstanceOf(SigningError);
      expect(required(signal).aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves the caller's abort signal for modifying signers", async () => {
    const controller = new AbortController();
    let signal: AbortSignal | undefined;
    const signer: TransactionModifyingSigner = {
      address: SIGNER_ADDRESS,
      modifyAndSignTransactions: vi.fn(async (_transactions, config) => {
        signal = config?.abortSignal;
        controller.abort();
        required(signal).throwIfAborted();
        return [];
      }),
    };
    const bounded = boundSigningTime(signer);
    if (!isTransactionModifyingSigner(bounded)) throw new Error("Expected modifying signer");
    await expect(
      bounded.modifyAndSignTransactions([], { abortSignal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(required(signal).aborted).toBe(true);
  });

  it("keeps everything it does not bound, including a sending method on the prototype", async () => {
    const signed: readonly SignatureDictionary[] = [];
    const sent: readonly SignatureBytes[] = [];
    class SendingSigner implements TransactionPartialSigner, TransactionSendingSigner {
      readonly address = SIGNER_ADDRESS;
      signTransactions = vi.fn(async () => signed);
      signAndSendTransactions(): Promise<readonly SignatureBytes[]> {
        return Promise.resolve(sent);
      }
    }
    const original = new SendingSigner();
    const bounded = boundSigningTime(original);
    if (!isTransactionPartialSigner(bounded) || !isTransactionSendingSigner(bounded)) {
      throw new Error("the bounded signer lost a signing method");
    }

    expect(bounded.address).toBe(original.address);
    expect(await bounded.signTransactions([])).toBe(signed);
    expect(original.signTransactions).toHaveBeenCalledOnce();
    expect(bounded.signAndSendTransactions).toBe(original.signAndSendTransactions);
    expect(await bounded.signAndSendTransactions([])).toBe(sent);
  });
});

describe("custodySigningTimeoutMs", () => {
  it("covers the default poll budget with a margin, and never drops below it for a short budget", () => {
    expect(custodySigningTimeoutMs({})).toBe(75_000);
    expect(
      custodySigningTimeoutMs({ UTILA_POLL_INTERVAL_MS: "100", UTILA_MAX_POLL_ATTEMPTS: "5" })
    ).toBe(75_000);
  });

  it("covers a longer configured Utila budget with the same margin", () => {
    expect(
      custodySigningTimeoutMs({ UTILA_POLL_INTERVAL_MS: "1000", UTILA_MAX_POLL_ATTEMPTS: "70" })
    ).toBe(85_000);
  });

  // A signer still running past a recovery window is failed under it, and its
  // late signature can no longer be recorded.
  it("caps a long configured budget below every recovery window that fails unsigned rows", () => {
    const capped = custodySigningTimeoutMs({
      UTILA_POLL_INTERVAL_MS: "6000",
      UTILA_MAX_POLL_ATTEMPTS: "50",
    });
    expect(capped).toBe(90_000);
    expect(MAX_CUSTODY_SIGNING_TIMEOUT_MS).toBeLessThan(RINGS_UNSIGNED_GRACE_MS);
    expect(MAX_CUSTODY_SIGNING_TIMEOUT_MS).toBeLessThan(STUCK_PROCESSING_AFTER_MS);
  });
});

describe("warnIfCustodySigningBudgetCapped", () => {
  it("warns only when the configured budget exceeds the cap", () => {
    const warn = vi.fn();
    const logger = vi.spyOn(loggerModule, "getLogger").mockReturnValue({
      ...loggerModule.getLogger(),
      warn,
    });
    try {
      warnIfCustodySigningBudgetCapped({});
      expect(warn).not.toHaveBeenCalled();
      warnIfCustodySigningBudgetCapped({
        UTILA_POLL_INTERVAL_MS: "6000",
        UTILA_MAX_POLL_ATTEMPTS: "50",
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          event: "sdp_custody_signing_budget_capped",
          requested_ms: 315_000,
          cap_ms: 90_000,
        }),
        expect.any(String)
      );
    } finally {
      logger.mockRestore();
    }
  });
});
