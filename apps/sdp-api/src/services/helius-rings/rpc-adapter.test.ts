import {
  address,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase58Codec,
  getBase64Codec,
  getTransactionEncoder,
  type Nonce,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingDurableNonce,
} from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as guardedEgress from "@/services/guarded-egress";
import { signedRingsTransaction } from "@/test/fixtures/rings-transactions";
import type { Env } from "@/types/env";
import { RingsAdapterError } from "./adapter-error";
import {
  type BlockhashValidityRpc,
  readRingsTransactionLive,
  submitRingsOuterTransaction,
} from "./rpc-adapter";

const productionEnv: Env = { ENVIRONMENT: "production", API_VERSION: "v1" };
const SIGNED_TX_BASE64 = signedRingsTransaction(1).signedTxBase64;
const TENANT_RPC_URL = "https://rings-tenant.example.com/rpc";
const LOOPBACK_RPC_URL = "https://127.0.0.1/rpc";
const SIGNATURE = "1".repeat(64);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("submitRingsOuterTransaction with a persisted connection URL", () => {
  it("dials the tenant URL through the egress guard outside development", async () => {
    const guardedFetch = vi.spyOn(guardedEgress, "guardedFetch").mockResolvedValue(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: "0", result: SIGNATURE }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(
      submitRingsOuterTransaction({
        env: productionEnv,
        signedTxBase64: SIGNED_TX_BASE64,
        rpcUrl: TENANT_RPC_URL,
      })
    ).resolves.toBe(SIGNATURE);

    expect(guardedFetch).toHaveBeenCalledExactlyOnceWith(
      TENANT_RPC_URL,
      expect.objectContaining({ method: "POST" })
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a loopback tenant URL before any request leaves", async () => {
    const guardedFetch = vi.spyOn(guardedEgress, "guardedFetch");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const outcome = submitRingsOuterTransaction({
      env: productionEnv,
      signedTxBase64: SIGNED_TX_BASE64,
      rpcUrl: LOOPBACK_RPC_URL,
    });

    await expect(outcome).rejects.toBeInstanceOf(RingsAdapterError);
    await expect(outcome).rejects.toHaveProperty("failureCode", "submit_failed");
    await expect(outcome).rejects.toHaveProperty(
      "cause",
      expect.any(guardedEgress.EgressBlockedError)
    );
    expect(guardedFetch).toHaveBeenCalledExactlyOnceWith(
      LOOPBACK_RPC_URL,
      expect.objectContaining({ method: "POST" })
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("readRingsTransactionLive", () => {
  const carriedValue = getBase58Codec().decode(new Uint8Array(32).fill(7));
  const carried = blockhash(carriedValue);
  function rpcAnswering(answer: () => Promise<{ value: boolean }>) {
    const isBlockhashValid = vi.fn<BlockhashValidityRpc["isBlockhashValid"]>(() => ({
      send: answer,
    }));
    const rpc: BlockhashValidityRpc = { isBlockhashValid };
    return { rpc, isBlockhashValid };
  }

  it("asks the cluster about the blockhash the signed bytes carry", async () => {
    const { rpc, isBlockhashValid } = rpcAnswering(async () => ({ value: false }));

    await expect(
      readRingsTransactionLive({ signedTransaction: SIGNED_TX_BASE64, rpc })
    ).resolves.toBe(false);
    expect(isBlockhashValid).toHaveBeenCalledExactlyOnceWith(carried, {
      commitment: "processed",
    });
  });

  it("cannot tell when the RPC fails or the bytes do not decode", async () => {
    const { rpc } = rpcAnswering(async () => {
      throw new Error("rpc down");
    });
    await expect(
      readRingsTransactionLive({ signedTransaction: SIGNED_TX_BASE64, rpc })
    ).resolves.toBeNull();
    await expect(
      readRingsTransactionLive({ signedTransaction: "not-a-transaction", rpc })
    ).resolves.toBeNull();
  });

  // A durable-nonce transaction stays valid until its nonce advances, however
  // old the value in its blockhash slot.
  it("cannot tell for a durable-nonce transaction", async () => {
    const { rpc, isBlockhashValid } = rpcAnswering(async () => ({ value: false }));
    const payer = address("11111111111111111111111111111112");
    // SAFETY: kit exports no checked constructor for Nonce; any base58 value
    // stands in for a nonce account's stored value here.
    const nonce = carriedValue as Nonce;
    const compiled = compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (message) => setTransactionMessageFeePayer(payer, message),
        (message) =>
          setTransactionMessageLifetimeUsingDurableNonce(
            {
              nonce,
              nonceAccountAddress: address("SysvarRent111111111111111111111111111111111"),
              nonceAuthorityAddress: payer,
            },
            message
          )
      )
    );
    const signedTransaction = getBase64Codec().decode(getTransactionEncoder().encode(compiled));

    await expect(readRingsTransactionLive({ signedTransaction, rpc })).resolves.toBeNull();
    expect(isBlockhashValid).not.toHaveBeenCalled();
  });
});
