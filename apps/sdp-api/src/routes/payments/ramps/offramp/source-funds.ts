import { createClusterRpc } from "@sdp/rpc/factory";
import { AmountError, formatDecimalAmount, parseDecimalAmount } from "@sdp/solana/amount";
import { SOL_DECIMALS, SOL_MINT, WELL_KNOWN_TOKEN_BY_MINT } from "@sdp/types/well-known-tokens";
import { type Address, address } from "@solana/kit";
import { AppError, accountFrozen, badRequest } from "@/lib/errors";
import { readOwnerAssociatedTokenAccount } from "@/routes/payments/token-accounts";
import { loadPaymentMint } from "@/services/payments/token-amount";

interface SourceHolding {
  amount: bigint;
  frozen: boolean;
}

/**
 * What the wallet can send of `mint`, in one RPC read: its SOL balance, or
 * what its associated token account for the mint holds (nothing when it has
 * none). The deposit sends from that account and from no other.
 */
async function readSourceHolding(
  owner: string,
  mint: string,
  tokenProgram: Address | null
): Promise<SourceHolding> {
  if (tokenProgram === null) {
    const { value } = await createClusterRpc()
      .getBalance(address(owner), { commitment: "confirmed" })
      .send();
    return { amount: value, frozen: false };
  }
  const account = await readOwnerAssociatedTokenAccount(
    address(owner),
    address(mint),
    tokenProgram
  );
  return account ?? { amount: 0n, frozen: false };
}

/**
 * Refuses an off-ramp sale the source wallet cannot fund. SDP sends the
 * sale's deposit from this wallet, so an unfunded sale would only fail there.
 *
 * @param owner - The source wallet's address.
 * @param mint - The mint the sale sells.
 * @param cryptoAmount - The amount the sale sells, in display units.
 */
export async function assertOfframpSourceFunded(
  owner: string,
  mint: string,
  cryptoAmount: string
): Promise<void> {
  const token = WELL_KNOWN_TOKEN_BY_MINT.get(mint);
  if (mint !== SOL_MINT && token === undefined) {
    throw badRequest("Off-ramp asset is not a well-known token");
  }
  // A mint catalogued for this cluster reads nothing here; on any other cluster the mint is read
  // once, and its program and decimals both come from that read.
  const paymentMint = mint === SOL_MINT ? null : await loadPaymentMint(address(mint));
  const decimals = paymentMint?.decimals ?? SOL_DECIMALS;
  const tokenProgram = paymentMint?.tokenProgram ?? null;
  const symbol = token?.symbol ?? "SOL";
  let needed: bigint;
  try {
    needed = parseDecimalAmount(cryptoAmount, decimals);
  } catch (cause) {
    // The schema checks the shape; only the asset knows its precision.
    if (cause instanceof AmountError) {
      throw badRequest(`${cause.message}: ${symbol} allows ${decimals}`);
    }
    throw cause;
  }
  const holding = await readSourceHolding(owner, mint, tokenProgram);
  if (holding.frozen) {
    throw accountFrozen(`Source wallet's ${symbol} account is frozen`);
  }
  if (holding.amount >= needed) return;
  const held = formatDecimalAmount(holding.amount, decimals);
  const neededAmount = formatDecimalAmount(needed, decimals);
  throw new AppError(
    "INSUFFICIENT_TOKEN_BALANCE",
    `Source wallet holds ${held} ${symbol}; this sale needs ${neededAmount} ${symbol}`,
    { held, needed: neededAmount }
  );
}
