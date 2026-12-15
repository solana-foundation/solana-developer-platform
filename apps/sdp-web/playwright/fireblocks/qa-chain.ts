import { createClusterRpc } from "@sdp/rpc/factory";
import { runInClusterScope } from "@sdp/rpc/scope";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "@sdp/rpc/transaction-version";
import { address, signature } from "@solana/kit";
import { z } from "zod";

type Target =
  | { environment: "sandbox"; projectId: string }
  | { environment: "production"; projectId: string; rpcUrl: string };

// The quorum fixture pins one HTTPS endpoint. Select it only while the pool
// captures its configuration, before any await or browser launch.
function quorumClient(endpoint: string) {
  const inherited = Object.entries(process.env).filter(([key]) =>
    /^SOLANA_RPC_.*_MAINNET_API_KEY_URL$/.test(key)
  );
  try {
    for (const [key] of inherited) delete process.env[key];
    process.env.SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL = endpoint;
    return createClusterRpc();
  } finally {
    delete process.env.SOLANA_RPC_DEFAULT_MAINNET_API_KEY_URL;
    Object.assign(process.env, Object.fromEntries(inherited));
  }
}

// Read independently of SDP. The shared pool verifies each endpoint's genesis
// before the first balance read and on failover. Never expose URLs in failures.
export function qaChain(target: Target) {
  const scope = { environment: target.environment, projectId: target.projectId };
  const sandbox = target.environment === "sandbox";
  const timeoutMs = sandbox ? 20_000 : 10_000;
  const rpc = runInClusterScope(scope, () => {
    try {
      return target.environment === "sandbox" ? createClusterRpc() : quorumClient(target.rpcUrl);
    } catch {
      throw new Error("Check the QA RPC configuration for this network");
    }
  });
  return {
    balance(source: string) {
      return runInClusterScope(scope, async () => {
        try {
          const { value } = await rpc
            .getBalance(address(source), { commitment: "confirmed" })
            .send({ abortSignal: AbortSignal.timeout(timeoutMs) });
          return z.bigint().nonnegative().parse(value);
        } catch {
          throw new Error("Cannot verify the vault balance and Solana network for QA");
        }
      });
    },
    receipt(transactionId: string) {
      return runInClusterScope(scope, async () => {
        try {
          return await rpc
            .getTransaction(signature(transactionId), {
              encoding: "jsonParsed",
              commitment: sandbox ? "finalized" : "confirmed",
              maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
            })
            .send({ abortSignal: AbortSignal.timeout(timeoutMs) });
        } catch {
          throw new Error("Solana RPC getTransaction failed");
        }
      });
    },
  };
}

// Kit returns bigint for chain integers. JSONL evidence retains the original
// number shape only for fields that round-trip as safe integers.
export const receiptInteger = z.union([
  z.int().nonnegative(),
  z.bigint().nonnegative().max(BigInt(Number.MAX_SAFE_INTEGER)).transform(Number),
]);

export const transferLamports = z.union([
  z.bigint().nonnegative(),
  z.int().nonnegative().transform(BigInt),
]);
