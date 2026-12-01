import { z } from "zod";

/** One token a wallet holds, as the API's balance reads return it. */
export const walletTokenBalanceSchema = z.object({
  token: z.string(),
  mint: z.string(),
  amount: z.string(),
  uiAmount: z.string(),
  decimals: z.number(),
  usdPrice: z.number().optional(),
  usdValue: z.number().optional(),
});

/** The API's answer for one wallet's balances. */
export const walletBalanceResponseSchema = z.object({
  data: z.object({
    walletBalances: z.object({
      balances: z.array(walletTokenBalanceSchema),
    }),
  }),
});
