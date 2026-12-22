/** Anchor discriminators shared by the review, deposit checks and withdrawal builder. */
export const KVAULT_DISCRIMINATORS = {
  deposit: [242, 35, 198, 137, 82, 225, 242, 182],
  deposit_with_min_shares_out: [74, 127, 128, 80, 4, 221, 193, 91],
  withdraw: [183, 18, 70, 156, 148, 109, 161, 34],
  withdraw_from_available: [19, 131, 112, 155, 170, 220, 34, 57],
} as const satisfies Record<string, readonly number[]>;

/** Label known K-Vault calls only when the payload has the expected argument width. */
export function identifyKaminoVaultInstruction(data: Uint8Array): string | null {
  for (const [name, discriminator] of Object.entries(KVAULT_DISCRIMINATORS)) {
    const length = name === "deposit_with_min_shares_out" ? 24 : 16;
    if (data.length === length && discriminator.every((byte, index) => data[index] === byte))
      return name;
  }
  return null;
}
