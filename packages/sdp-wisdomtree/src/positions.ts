import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import type { WisdomTreeFund } from "@sdp/types/wisdomtree-programs";
import type { Address } from "@solana/kit";
import { address } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token-2022";
import { formatBaseUnits } from "./amounts";
import {
  tokenAccountBaseUnits,
  type WisdomTreeChainAccount,
  type WisdomTreeChainReader,
} from "./chain";

/**
 * One owner's live holding in one fund, in base units of truth: the exact
 * integer amount from the owner's Token-2022 ATA, never `uiAmount` (the same
 * precision rule `@sdp/kamino`'s share-balance read follows).
 *
 * Fund tokens are the position — there is no vault share to convert and no
 * staking, so `shares` and `withdrawableShares` are the same figure, and a
 * missing ATA is an exact zero.
 */
export interface WisdomTreePositionRead {
  fund: WisdomTreeFund;
  owner: Address;
  /** Fund tokens held, as a decimal string at the mint's own scale. */
  shares: string;
}

export async function wisdomTreeShareAccount(
  fund: WisdomTreeFund,
  owner: Address
): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({
    owner,
    tokenProgram: address(SPL_TOKEN_PROGRAMS["token-2022"]),
    mint: address(fund.mint),
  });
  return ata;
}

export function wisdomTreePositionFromAccount(
  fund: WisdomTreeFund,
  owner: Address,
  account: WisdomTreeChainAccount | null
): WisdomTreePositionRead {
  const baseUnits = account === null ? 0n : tokenAccountBaseUnits(account.data);
  return { fund, owner, shares: formatBaseUnits(baseUnits, fund.decimals) };
}

export async function readWisdomTreePosition(
  reader: WisdomTreeChainReader,
  input: { fund: WisdomTreeFund; owner: Address }
): Promise<WisdomTreePositionRead> {
  const ata = await wisdomTreeShareAccount(input.fund, input.owner);
  return wisdomTreePositionFromAccount(input.fund, input.owner, await reader.getAccount(ata));
}
