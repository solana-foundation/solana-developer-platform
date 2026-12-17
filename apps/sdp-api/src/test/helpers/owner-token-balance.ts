import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import { address, getBase64Decoder, type ReadonlyUint8Array } from "@solana/kit";
import { AccountState, getMintEncoder, getTokenEncoder } from "@solana-program/token";
import type { ClusterRpcReply } from "./cluster-rpc";

const TOKEN_PROGRAMS = [SPL_TOKEN_PROGRAMS["spl-token"], SPL_TOKEN_PROGRAMS["token-2022"]];

function encoded(data: ReadonlyUint8Array, owner: string, lamports: number) {
  return {
    data: [getBase64Decoder().decode(data), "base64"],
    executable: false,
    lamports,
    owner,
    rentEpoch: 0,
    space: data.length,
  };
}

/**
 * The `getMultipleAccounts` answer `readOwnerTokenBalance` reads: the mint, then the owner's
 * associated account under SPL Token and under Token-2022. `atoms: null` means the owner has no
 * account yet; `accountProgram` and `accountMint` misplace it, for the refusal cases.
 */
export function ownerTokenBalanceReply(input: {
  mint: string;
  owner: string;
  atoms: bigint | null;
  decimals?: number;
  mintProgram?: string;
  accountProgram?: string;
  accountMint?: string;
}): ClusterRpcReply {
  const mintProgram = input.mintProgram ?? SPL_TOKEN_PROGRAMS["spl-token"];
  const accountProgram = input.accountProgram ?? mintProgram;
  const mint = encoded(
    getMintEncoder().encode({
      mintAuthority: null,
      supply: 1_000_000_000_000n,
      decimals: input.decimals ?? 6,
      isInitialized: true,
      freezeAuthority: null,
    }),
    mintProgram,
    1_461_600
  );
  const account =
    input.atoms === null
      ? null
      : encoded(
          getTokenEncoder().encode({
            mint: address(input.accountMint ?? input.mint),
            owner: address(input.owner),
            amount: input.atoms,
            delegate: null,
            state: AccountState.Initialized,
            isNative: null,
            delegatedAmount: 0n,
            closeAuthority: null,
          }),
          accountProgram,
          2_039_280
        );
  return {
    result: {
      context: { slot: 1 },
      value: [
        mint,
        ...TOKEN_PROGRAMS.map((program) => (program === accountProgram ? account : null)),
      ],
    },
  };
}
