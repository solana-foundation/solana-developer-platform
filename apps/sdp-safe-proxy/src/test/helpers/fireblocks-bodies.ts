export const fromVault = (fields: string) =>
  `{${fields},"source":{"type":"VAULT_ACCOUNT","id":"41"}}`;

export const SIGN_ONLY_BODY = fromVault(
  '"operation":"PROGRAM_CALL","extraParameters":{"signOnly":true}'
);
export const DURABLE_NONCE_BODY = fromVault(
  '"operation":"PROGRAM_CALL","extraParameters":{"signOnly":false,"useDurableNonce":true,"programCallData":"AQ"}'
);
export const TRANSFER_BODY = fromVault('"operation":"TRANSFER"');
