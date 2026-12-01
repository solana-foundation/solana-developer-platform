import {
  CUSTODY_PROVIDERS,
  CUSTODY_WALLET_STATUSES,
  type CustodyWalletSummary,
} from "@sdp/types/custody";
import { z } from "zod";

/** A wallet as the Wallets page lists it: what its cards, search, menus and playground read. */
export type WalletListEntry = Pick<
  CustodyWalletSummary,
  | "walletId"
  | "publicKey"
  | "label"
  | "provider"
  | "purpose"
  | "status"
  | "isRuntimeExecutionAllowed"
>;

const walletListEntrySchema = z.object({
  walletId: z.string(),
  publicKey: z.string(),
  label: z.string().nullable(),
  provider: z.enum(CUSTODY_PROVIDERS).optional(),
  purpose: z.string().nullable(),
  status: z.enum(CUSTODY_WALLET_STATUSES),
  isRuntimeExecutionAllowed: z.boolean(),
}) satisfies z.ZodType<WalletListEntry>;

/** The API's answer for the Project's wallets, without balances. */
export const walletListResponseSchema = z.object({
  data: z.object({ wallets: z.array(walletListEntrySchema) }),
});
