import { wisdomTreeDepositIneligible } from "@sdp/earn/providers/wisdomtree/connect";
import type { EarnDepositEligibilityInput } from "@sdp/earn/types";
import type { EarnDepositEligibility } from "@sdp/types/earn-deposit-eligibility";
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
import type { WisdomTreeChainAccount, WisdomTreeChainReader } from "./chain";
import { SdpWisdomTreeError } from "./errors";
import { verifyFundMintAccount } from "./mint";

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

function matchingTokenAccount(account: WisdomTreeChainAccount, mint: string, owner: string) {
  if (account.owner !== SPL_TOKEN_PROGRAMS["token-2022"]) return null;
  try {
    const token = getTokenDecoder().decode(account.data.subarray(0, getTokenSize()));
    return token.mint === mint && token.owner === owner ? token : null;
  } catch (cause) {
    throw eligibilityUnavailable(cause);
  }
}

/** A first purchase creates the ATA. An existing account must accept shares. */
export function fundTokenEligibility(
  account: WisdomTreeChainAccount | null | undefined,
  mint: string,
  owner: string
): EarnDepositEligibility {
  if (account === undefined) throw eligibilityUnavailable();
  if (account === null) return { eligible: true };
  const token = matchingTokenAccount(account, mint, owner);
  if (token?.state === AccountState.Frozen) return wisdomTreeDepositIneligible("fund_frozen");
  return token?.state === AccountState.Initialized
    ? { eligible: true }
    : wisdomTreeDepositIneligible();
}

/**
 * Live money-in proof. Never cache a wallet verdict or use a fund-token balance as approval.
 * Layout verified against WTGXX's mainnet config on 2026-12-08: Anchor discriminator,
 * fund mint, then primary_sbt_mint. Config is issuer-owned at ["compliance_config", mint].
 * On 2026-12-21 the hook's own account list derived the sender's and the receiver's credential
 * accounts from those same config bytes (40..72), so this reads the mint the hook enforces.
 * WisdomTree's published Solana audit L-14 treats a frozen SBT account as ineligible:
 * https://dataspanapi.wisdomtree.com/pdr/documents/REGULATORY_MISC/WDT/US/EN-US/SOLANA-TOKENIZED-FUNDS-AUDIT-REPORT/
 */
export async function readWisdomTreeOnChainEligibility(
  reader: WisdomTreeChainReader,
  fund: WisdomTreeFund,
  owner: string,
  phase?: EarnDepositEligibilityInput["phase"]
): Promise<EarnDepositEligibility> {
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
  const tokenProgram = address(SPL_TOKEN_PROGRAMS["token-2022"]);
  const wallet = address(owner);
  const [credentialAddress] = await findAssociatedTokenPda({
    owner: wallet,
    mint: credentialMint,
    tokenProgram,
  });
  // Only preparation can reuse the builder's mint and destination checks.
  // After signing, the issuer may have paused the fund or frozen the wallet.
  const checkFund = phase !== "before_build";
  const accounts = [credentialMint, credentialAddress];
  if (checkFund) {
    const [destination] = await findAssociatedTokenPda({
      owner: wallet,
      mint: fundMint,
      tokenProgram,
    });
    accounts.push(destination, fundMint);
  }
  const [mint, credential, destination, fundMintAccount] = await reader.getAccounts(accounts);
  if (checkFund) {
    if (fundMintAccount === undefined) throw eligibilityUnavailable();
    verifyFundMintAccount(fundMintAccount, fund.cluster, fund, "deposit");
  }
  if (mint === null || mint === undefined || mint.owner !== tokenProgram) {
    throw eligibilityUnavailable();
  }
  try {
    const mintInfo = getMintDecoder().decode(mint.data.subarray(0, MINT_BASE_SIZE));
    if (!mintInfo.isInitialized || mintInfo.decimals !== 0) throw eligibilityUnavailable();
  } catch (cause) {
    throw eligibilityUnavailable(cause);
  }
  if (credential === undefined) throw eligibilityUnavailable();
  const sbt = credential && matchingTokenAccount(credential, credentialMint, owner);
  if (sbt?.state !== AccountState.Initialized || sbt.amount !== 1n) {
    return wisdomTreeDepositIneligible();
  }
  return checkFund ? fundTokenEligibility(destination, fundMint, owner) : { eligible: true };
}
