import {
  type Address,
  address,
  getBase64Decoder,
  none,
  type ReadonlyUint8Array,
  some,
  unixTimestamp,
} from "@solana/kit";
import { getSysvarClockEncoder, SYSVAR_CLOCK_ADDRESS } from "@solana/sysvars";
import {
  getMintEncoder as getLegacyMintEncoder,
  getTokenEncoder as getLegacyTokenEncoder,
  AccountState as LegacyAccountState,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  AccountState,
  type ExtensionArgs,
  extension,
  findAssociatedTokenPda,
  getMintEncoder,
  getTokenEncoder,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
import { z } from "zod";
import type { ClusterRpcResponder, JsonRpcResult } from "@/test/helpers/cluster-rpc";
import { syntheticAddress } from "@/test/helpers/parsed-transactions";

const SYSVAR_OWNER_ADDRESS = address("Sysvar1111111111111111111111111111111111111");

const SCALED_UI_AMOUNT_AUTHORITY = syntheticAddress(9_001);

/** A Token-2022 mint as a stubbed `getAccountInfo` serves it; `extensions` is null for none. */
export interface StubMint {
  decimals: number;
  extensions: ExtensionArgs[] | null;
}

/** A legacy SPL Token mint as a stubbed `getAccountInfo` serves it: 82 bytes, no extensions. */
export interface LegacyStubMint {
  tokenProgram: typeof TOKEN_PROGRAM_ADDRESS;
  decimals: number;
}

/**
 * A base64 `getAccountInfo` result for an account holding `data`.
 *
 * @param params.owner - The program that owns the account.
 * @param params.data - The account data.
 * @returns The JSON-RPC `result`.
 */
function base64AccountInfoResult(params: {
  owner: Address;
  data: ReadonlyUint8Array;
}): JsonRpcResult {
  return { context: { slot: 1 }, value: base64AccountValue(params) };
}

/** One base64 account as `getAccountInfo` and `getMultipleAccounts` serve it. */
function base64AccountValue(params: { owner: Address; data: ReadonlyUint8Array }) {
  return {
    data: [getBase64Decoder().decode(params.data), "base64"],
    executable: false,
    lamports: 1_461_600,
    owner: params.owner,
    rentEpoch: 0,
    space: params.data.length,
  };
}

/**
 * A `ScaledUiAmountConfig` extension: UI amounts are base units times `multiplier`, or times
 * `newMultiplier` once the cluster clock reaches `newMultiplierEffectiveTimestamp`.
 *
 * @param scale.multiplier - The multiplier in force before the effective timestamp.
 * @param scale.newMultiplier - The multiplier in force from the effective timestamp on.
 * @param scale.newMultiplierEffectiveTimestamp - The Unix timestamp `newMultiplier` takes over at.
 * @returns The extension, for {@link StubMint.extensions}.
 */
export function scaledUiAmountConfig(scale: {
  multiplier: number;
  newMultiplier: number;
  newMultiplierEffectiveTimestamp: bigint;
}): ExtensionArgs {
  return extension("ScaledUiAmountConfig", {
    authority: SCALED_UI_AMOUNT_AUTHORITY,
    multiplier: scale.multiplier,
    newMultiplier: scale.newMultiplier,
    newMultiplierEffectiveTimestamp: scale.newMultiplierEffectiveTimestamp,
  });
}

/**
 * A `TransferFeeConfig` extension charging the same fee before and after its schedule switch.
 *
 * @param fee.transferFeeBasisPoints - The fee rate.
 * @param fee.maximumFee - The cap on one transfer's fee, in base units.
 * @returns The extension, for {@link StubMint.extensions}.
 */
export function transferFeeConfig(fee: {
  transferFeeBasisPoints: number;
  maximumFee: bigint;
}): ExtensionArgs {
  const schedule = { epoch: 0n, ...fee };
  return extension("TransferFeeConfig", {
    transferFeeConfigAuthority: SCALED_UI_AMOUNT_AUTHORITY,
    withdrawWithheldAuthority: SCALED_UI_AMOUNT_AUTHORITY,
    withheldAmount: 0n,
    olderTransferFee: schedule,
    newerTransferFee: schedule,
  });
}

/**
 * A base64 `getAccountInfo` result for a Token-2022 or legacy SPL Token mint, encoded by its
 * owning program's own mint encoder.
 *
 * @param mint - The mint's decimals, and its extensions or legacy owner.
 * @returns The JSON-RPC `result` to pass to `answer("getAccountInfo", …)`.
 */
export function mintAccountInfoResult(mint: StubMint | LegacyStubMint): JsonRpcResult {
  return { context: { slot: 1 }, value: mintAccountValue(mint) };
}

function mintAccountValue(mint: StubMint | LegacyStubMint) {
  if ("tokenProgram" in mint) {
    return base64AccountValue({
      owner: mint.tokenProgram,
      data: getLegacyMintEncoder().encode({
        mintAuthority: none(),
        supply: 0n,
        decimals: mint.decimals,
        isInitialized: true,
        freezeAuthority: none(),
      }),
    });
  }
  return base64AccountValue({
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    data: getMintEncoder().encode({
      mintAuthority: none(),
      supply: 0n,
      decimals: mint.decimals,
      isInitialized: true,
      freezeAuthority: none(),
      extensions: mint.extensions === null ? none() : some(mint.extensions),
    }),
  });
}

/** A token account as a stubbed `getAccountInfo` serves it, encoded by its program's encoder. */
export interface StubTokenAccountData {
  /** The program that owns it; Token-2022 unless set. */
  tokenProgram?: typeof TOKEN_PROGRAM_ADDRESS | typeof TOKEN_2022_PROGRAM_ADDRESS;
  mint: Address;
  owner: Address;
  amount: bigint;
  frozen?: boolean;
}

/**
 * `owner`'s associated token account address for `mint` under `tokenProgram`.
 *
 * @param owner - The wallet.
 * @param mint - The mint.
 * @param tokenProgram - The mint's token program; Token-2022 unless set.
 * @returns The derived address.
 */
export async function associatedTokenAddress(
  owner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_2022_PROGRAM_ADDRESS
): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram });
  return ata;
}

function tokenAccountValue(account: StubTokenAccountData) {
  const base = {
    mint: account.mint,
    owner: account.owner,
    amount: account.amount,
    delegate: none<Address>(),
    isNative: none<bigint>(),
    delegatedAmount: 0n,
    closeAuthority: none<Address>(),
  };
  if (account.tokenProgram === TOKEN_PROGRAM_ADDRESS) {
    return base64AccountValue({
      owner: TOKEN_PROGRAM_ADDRESS,
      data: getLegacyTokenEncoder().encode({
        ...base,
        state: account.frozen ? LegacyAccountState.Frozen : LegacyAccountState.Initialized,
      }),
    });
  }
  return base64AccountValue({
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    data: getTokenEncoder().encode({
      ...base,
      state: account.frozen ? AccountState.Frozen : AccountState.Initialized,
      extensions: none(),
    }),
  });
}

/**
 * A base64 `getAccountInfo` result for a legacy SPL Token or Token-2022 token account.
 *
 * @param account - The account's program, mint, owner, amount and state.
 * @returns The JSON-RPC `result` to pass to `answer("getAccountInfo", …)`.
 */
export function tokenAccountInfoResult(account: StubTokenAccountData): JsonRpcResult {
  return { context: { slot: 1 }, value: tokenAccountValue(account) };
}

/**
 * A base64 `getAccountInfo` result for the Clock sysvar at `clockUnixTimestamp`.
 *
 * @param clockUnixTimestamp - The cluster's Unix timestamp.
 * @returns The JSON-RPC `result`.
 */
function clockAccountInfoResult(clockUnixTimestamp: bigint): JsonRpcResult {
  return base64AccountInfoResult({
    owner: SYSVAR_OWNER_ADDRESS,
    data: getSysvarClockEncoder().encode({
      slot: 1n,
      epochStartTimestamp: unixTimestamp(clockUnixTimestamp),
      epoch: 0n,
      leaderScheduleEpoch: 1n,
      unixTimestamp: unixTimestamp(clockUnixTimestamp),
    }),
  });
}

/**
 * Answer every `getAccountInfo` of the current test by the address it asks for: each of `mints`
 * as its Token-2022 or legacy SPL Token mint, each of `tokenAccounts` as its token account, the
 * Clock sysvar at `clockUnixTimestamp`, and any other address as no account.
 *
 * @param rpc - The suite's cluster RPC responder.
 * @param params.mints - The mints the cluster holds, by address.
 * @param params.tokenAccounts - The token accounts the cluster holds, by address.
 * @param params.clockUnixTimestamp - The Unix timestamp the Clock sysvar reads.
 */
export function respondMintAccounts(
  rpc: ClusterRpcResponder,
  params: {
    mints: ReadonlyMap<string, StubMint | LegacyStubMint>;
    tokenAccounts?: ReadonlyMap<string, StubTokenAccountData>;
    clockUnixTimestamp: bigint;
  }
): void {
  rpc.respond("getAccountInfo", (request) => {
    const accountAddress = z.string().parse(request.params[0]);
    if (accountAddress === SYSVAR_CLOCK_ADDRESS) {
      return { result: clockAccountInfoResult(params.clockUnixTimestamp) };
    }
    const tokenAccount = params.tokenAccounts?.get(accountAddress);
    if (tokenAccount !== undefined) return { result: tokenAccountInfoResult(tokenAccount) };
    const mint = params.mints.get(accountAddress);
    return {
      result:
        mint === undefined ? { context: { slot: 1 }, value: null } : mintAccountInfoResult(mint),
    };
  });
}

/**
 * Answer every `getMultipleAccounts` of the current test address by address: each of `mints` as
 * its mint, each of `missing` as no account, and any other address as a token account owned by
 * `tokenProgram` (its data is not read).
 *
 * @param rpc - The suite's cluster RPC responder.
 * @param params.tokenProgram - The program that owns every other address.
 * @param params.mints - The mints the cluster holds, by address.
 * @param params.missing - Addresses that hold no account.
 */
export function respondTokenAccounts(
  rpc: ClusterRpcResponder,
  params: {
    tokenProgram: Address;
    mints?: ReadonlyMap<string, StubMint | LegacyStubMint>;
    missing?: ReadonlySet<string>;
  }
): void {
  rpc.respond("getMultipleAccounts", (request) => {
    const addresses = z.array(z.string()).parse(request.params[0]);
    return {
      result: {
        context: { slot: 1 },
        value: addresses.map((accountAddress) => {
          if (params.missing?.has(accountAddress)) return null;
          const mint = params.mints?.get(accountAddress);
          if (mint !== undefined) return mintAccountValue(mint);
          return base64AccountValue({ owner: params.tokenProgram, data: new Uint8Array(165) });
        }),
      },
    };
  });
}
