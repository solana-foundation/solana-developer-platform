import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import type { WisdomTreeFund } from "@sdp/types/wisdomtree-programs";
import { WISDOMTREE_TRANSFER_HOOK_PROGRAM_IDS } from "@sdp/types/wisdomtree-programs";
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/kit";
import {
  AccountState,
  findAssociatedTokenPda,
  getMintDecoder,
  getTokenDecoder,
  getTokenSize,
} from "@solana-program/token-2022";
import type { WisdomTreeChainReader } from "./chain";
import { SdpWisdomTreeError } from "./errors";

// The measured issuer-owned Anchor config is 138 bytes, including its trailing policy fields.
const COMPLIANCE_CONFIG_MIN_SIZE = 138;

// Only the base Token-2022 mint layout matters here; unknown extensions must
// not fail the read.
const MINT_BASE_SIZE = 82;

function eligibilityUnavailable(cause?: unknown): SdpWisdomTreeError {
  return new SdpWisdomTreeError(
    "VAULT_UNREADABLE",
    "WisdomTree wallet eligibility is unavailable.",
    { cause }
  );
}

/** First 8 bytes of sha256("account:ComplianceConfigPDA") — pinned by the real mainnet config fixture. */
const CONFIG_DISCRIMINATOR = Uint8Array.from([110, 88, 226, 115, 225, 234, 164, 138]);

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
  if (hook === undefined)
    throw new SdpWisdomTreeError(
      "CLUSTER_UNSUPPORTED",
      "WisdomTree compliance is not configured for this cluster."
    );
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
    config.data.length < COMPLIANCE_CONFIG_MIN_SIZE ||
    !CONFIG_DISCRIMINATOR.every((byte, index) => config.data[index] === byte) ||
    !Buffer.from(encoder.encode(fundMint)).equals(config.data.subarray(8, 40))
  ) {
    throw eligibilityUnavailable();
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
    throw eligibilityUnavailable();
  }
  try {
    const mintInfo = getMintDecoder().decode(mint.data.subarray(0, MINT_BASE_SIZE));
    if (!mintInfo.isInitialized || mintInfo.decimals !== 0) throw eligibilityUnavailable();
  } catch (cause) {
    throw eligibilityUnavailable(cause);
  }
  if (credential === null || credential === undefined) return false;
  if (credential.owner !== tokenProgram) return false;
  try {
    const token = getTokenDecoder().decode(credential.data.subarray(0, getTokenSize()));
    return (
      token.mint === credentialMint &&
      token.owner === owner &&
      token.amount === 1n &&
      token.state === AccountState.Initialized
    );
  } catch (cause) {
    throw eligibilityUnavailable(cause);
  }
}
