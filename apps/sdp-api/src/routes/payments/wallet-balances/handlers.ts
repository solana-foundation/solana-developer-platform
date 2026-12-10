import { createClusterRpc } from "@sdp/rpc/factory";
import { formatDecimalAmount } from "@sdp/solana/amount";
import { SOL_MINT } from "@sdp/types/well-known-tokens";
import type { Address } from "@solana/kit";
import { z } from "zod";
import { badRequestQuery, providerUnavailable } from "@/lib/errors";
import { success } from "@/lib/response";
import type { AppContext } from "@/routes/payments/context";
import { getSplTokenBalances } from "@/routes/payments/token-accounts";
import { resolveIssuedTokenLabelsByMint } from "@/routes/payments/token-labels";
import { resolveWalletFromParams } from "@/routes/payments/wallets";
import { getLogger } from "@/runtime/logger";
import { attachDisplayValuesToBalances } from "@/services/helius-das.service";
import { walletBalancesQuerySchema } from "./schemas";

const BALANCE_READ_TIMEOUT_MS = 3_000;

export async function getWalletBalances(c: AppContext) {
  const { wallet } = await resolveWalletFromParams(c);

  const parsed = walletBalancesQuerySchema.safeParse(c.req.query());
  if (!parsed.success) throw badRequestQuery({ errors: z.flattenError(parsed.error).fieldErrors });
  const { minimumSlot } = parsed.data;
  const walletBalances = await readWalletBalanceSnapshot(c, wallet, minimumSlot);
  return success(c, {
    ...(minimumSlot === undefined ? {} : { balanceReadContext: { minimumSlot } }),
    walletBalances,
  });
}

/**
 * One wallet's SOL and associated-token balances, live from the chain (3 RPC reads), with the
 * same labels and display values as the balances route. The balance stream sends this on each
 * change, read at the change's slot.
 *
 * @throws AppError `SERVICE_UNAVAILABLE` when either read fails.
 */
export async function readWalletBalanceSnapshot(
  c: AppContext,
  wallet: { walletId: string; publicKey: string },
  minimumSlot?: number
) {
  const rpc = createClusterRpc();
  const minContextSlot = minimumSlot === undefined ? undefined : BigInt(minimumSlot);
  const tokenLabelsByMint = await resolveIssuedTokenLabelsByMint(c);
  const abortSignal = AbortSignal.timeout(BALANCE_READ_TIMEOUT_MS);

  const [solBalanceResult, splBalancesResult] = await Promise.allSettled([
    rpc
      .getAccountInfo(wallet.publicKey as Address, {
        encoding: "base64",
        commitment: "confirmed",
        minContextSlot,
      })
      .send({ abortSignal })
      .then((response) => response.value),
    getSplTokenBalances(rpc, wallet.publicKey as Address, {
      tokenLabelsByMint,
      minContextSlot,
      abortSignal,
    }),
  ]);

  if (solBalanceResult.status === "rejected") {
    getLogger().error(
      {
        requestId: c.get("requestId"),
        walletId: wallet.walletId,
        publicKey: wallet.publicKey,
        error:
          solBalanceResult.reason instanceof Error
            ? solBalanceResult.reason.message
            : String(solBalanceResult.reason),
      },
      "getWalletBalances: failed to fetch SOL balance"
    );
  }

  if (splBalancesResult.status === "rejected") {
    getLogger().error(
      {
        requestId: c.get("requestId"),
        walletId: wallet.walletId,
        publicKey: wallet.publicKey,
        error:
          splBalancesResult.reason instanceof Error
            ? splBalancesResult.reason.message
            : String(splBalancesResult.reason),
      },
      "getWalletBalances: failed to fetch SPL balances"
    );
  }

  if (solBalanceResult.status === "rejected" || splBalancesResult.status === "rejected") {
    throw providerUnavailable("Wallet balances are temporarily unavailable. Try again.");
  }
  const lamports = solBalanceResult.value?.lamports ?? 0n;
  const splBalances = splBalancesResult.value;
  const balances = await attachDisplayValuesToBalances(c.env, [
    {
      token: "SOL",
      mint: SOL_MINT,
      amount: lamports.toString(),
      uiAmount: formatDecimalAmount(lamports, 9),
      decimals: 9,
    },
    ...splBalances,
  ]);
  return { walletId: wallet.walletId, address: wallet.publicKey, balances };
}
