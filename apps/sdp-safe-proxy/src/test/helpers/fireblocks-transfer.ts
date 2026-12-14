import { SOL_MINT } from "@sdp/types/well-known-tokens";

export const FIREBLOCKS_TRANSFER = {
  operation: "TRANSFER",
  externalTxId: "xfer_8d41",
  assetId: "SOL_TEST",
  source: { type: "VAULT_ACCOUNT", id: "12" },
  destination: { type: "ONE_TIME_ADDRESS", oneTimeAddress: { address: SOL_MINT } },
  amount: "0.25",
  treatAsGrossAmount: false,
  note: "payout 7f3",
} as const;

export const FIREBLOCKS_TRANSFER_BODY = JSON.stringify(FIREBLOCKS_TRANSFER);
