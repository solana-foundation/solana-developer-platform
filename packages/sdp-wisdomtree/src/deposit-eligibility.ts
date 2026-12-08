import { createHash } from "node:crypto";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import type { WisdomTreeFund } from "@sdp/types/wisdomtree-programs";
import { WISDOMTREE_TRANSFER_HOOK_PROGRAM_IDS } from "@sdp/types/wisdomtree-programs";
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/kit";
import { AccountState, findAssociatedTokenPda, getTokenDecoder } from "@solana-program/token-2022";
import type { WisdomTreeChainReader } from "./chain";
import { SdpWisdomTreeError } from "./errors";
import type { ParsedFundMint } from "./mint";
import { parseFundMint } from "./mint";

const CONFIG_DISCRIMINATOR = createHash("sha256")
  .update("account:ComplianceConfigPDA")
  .digest()
  .subarray(0, 8);

/**
 * Live money-in proof. Never cache a wallet verdict or use a fund-token balance as approval.
 * Layout verified against WTGXX's mainnet config on 2026-12-08: Anchor discriminator,
 * fund mint, then primary_sbt_mint. Config is issuer-owned at ["compliance_config", mint].
 * WisdomTree's published Solana audit L-14 treats a frozen SBT account as ineligible:
 * https://dataspanapi.wisdomtree.com/pdr/documents/REGULATORY_MISC/WDT/US/EN-US/SOLANA-TOKENIZED-FUNDS-AUDIT-REPORT/
 */
export async function hasWisdomTreeDepositCredential(
  reader: WisdomTreeChainReader,
  fund: WisdomTreeFund,
  owner: string
): Promise<boolean> {
  const hook = WISDOMTREE_TRANSFER_HOOK_PROGRAM_IDS[fund.cluster];
  if (hook === undefined) return false;
  const fundMint = address(fund.mint);
  const encoder = getAddressEncoder();
  const [configAddress] = await getProgramDerivedAddress({
    programAddress: address(hook),
    seeds: ["compliance_config", encoder.encode(fundMint)],
  });
  const config = await reader.getAccount(configAddress);
  if (
    config === null ||
    config.owner !== hook ||
    config.data.length < 138 ||
    !CONFIG_DISCRIMINATOR.equals(config.data.subarray(0, 8)) ||
    !Buffer.from(encoder.encode(fundMint)).equals(config.data.subarray(8, 40))
  ) {
    throw new SdpWisdomTreeError(
      "VAULT_UNREADABLE",
      "WisdomTree wallet eligibility is unavailable."
    );
  }
  const credentialMint = getAddressDecoder().decode(config.data.subarray(40, 72));
  const tokenProgram = SPL_TOKEN_PROGRAMS["token-2022"];
  const [credentialAddress] = await findAssociatedTokenPda({
    owner: address(owner),
    mint: credentialMint,
    tokenProgram: address(tokenProgram),
  });
  // These depend only on the config, so read both in one round trip. Nothing is cached:
  // mint changes, a burn, closure or freeze must stop the next new send.
  const [mint, credential] = await reader.getAccounts([credentialMint, credentialAddress]);
  if (mint === null || mint === undefined || mint.owner !== tokenProgram) {
    throw new SdpWisdomTreeError(
      "VAULT_UNREADABLE",
      "WisdomTree wallet eligibility is unavailable."
    );
  }
  let mintInfo: ParsedFundMint;
  try {
    // The package's mint parser: it reads the named base fields and the TLV
    // extensions the stock token-2022 decoder cannot parse, and fails closed
    // on anything structurally surprising.
    mintInfo = parseFundMint(mint.data);
  } catch {
    throw new SdpWisdomTreeError(
      "VAULT_UNREADABLE",
      "WisdomTree wallet eligibility is unavailable."
    );
  }
  if (!mintInfo.initialized || mintInfo.decimals !== 0) {
    throw new SdpWisdomTreeError(
      "VAULT_UNREADABLE",
      "WisdomTree wallet eligibility is unavailable."
    );
  }
  if (credential === null || credential === undefined) return false;
  if (credential.owner !== tokenProgram) return false;
  try {
    const token = getTokenDecoder().decode(credential.data);
    return (
      token.mint === credentialMint &&
      token.owner === owner &&
      token.amount === 1n &&
      token.state === AccountState.Initialized
    );
  } catch {
    throw new SdpWisdomTreeError(
      "VAULT_UNREADABLE",
      "WisdomTree wallet eligibility is unavailable."
    );
  }
}
