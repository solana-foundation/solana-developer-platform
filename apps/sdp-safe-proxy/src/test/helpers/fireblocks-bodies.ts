import { SOL_MINT } from "@sdp/types/well-known-tokens";

export const fromVault = (fields: string) =>
  `{${fields},"source":{"type":"VAULT_ACCOUNT","id":"41"}}`;

export const SIGN_ONLY_BODY = fromVault(
  '"operation":"PROGRAM_CALL","extraParameters":{"signOnly":true}'
);
export const DURABLE_NONCE_BODY = fromVault(
  '"operation":"PROGRAM_CALL","extraParameters":{"signOnly":false,"useDurableNonce":true,"programCallData":"AQ"}'
);

export const TRANSFER = {
  operation: "TRANSFER",
  externalTxId: "xfer_8d41",
  assetId: "SOL_TEST",
  source: { type: "VAULT_ACCOUNT", id: "41" },
  destination: { type: "ONE_TIME_ADDRESS", oneTimeAddress: { address: SOL_MINT } },
  amount: "0.25",
  treatAsGrossAmount: false,
  note: "payout 7f3",
} as const;

export const TRANSFER_BODY = JSON.stringify(TRANSFER);
