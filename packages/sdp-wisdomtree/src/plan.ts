import { WISDOMTREE_DEPOSIT_INELIGIBLE_REASON } from "@sdp/earn/providers/wisdomtree/connect";
import { SPL_TOKEN_PROGRAMS } from "@sdp/types/well-known-tokens";
import type { WisdomTreeFund } from "@sdp/types/wisdomtree-programs";
import { WISDOMTREE_TRANSFER_HOOK_PROGRAM_IDS } from "@sdp/types/wisdomtree-programs";
import type { Address, Instruction, TransactionSigner } from "@solana/kit";
import { AccountRole, address } from "@solana/kit";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
} from "@solana-program/token-2022";
import { acceptAtMintScale } from "./amounts";
import type { WisdomTreeChainAccount, WisdomTreeChainReader } from "./chain";
import { canReceiveFundTokens } from "./deposit-eligibility";
import { SdpWisdomTreeError } from "./errors";
import { assertPlanTargetsCluster } from "./guards";
import { parseFundMint } from "./mint";
import { encodeWisdomTreeFundTokenAccount } from "./token-account";
import {
  deriveExtraAccountMetasAddress,
  type ResolvedHookAccount,
  resolveTransferHookAccounts,
} from "./transfer-hook";
import type { WisdomTreeInstructionPlan, WisdomTreeRuntime } from "./types";

const SPL_TOKEN_PROGRAM = address(SPL_TOKEN_PROGRAMS["spl-token"]);
const TOKEN_2022_PROGRAM = address(SPL_TOKEN_PROGRAMS["token-2022"]);

export interface WisdomTreeDepositPlanInput {
  fund: WisdomTreeFund;
  /** Wallet whose USDC leaves and whose fund tokens later settle. A signer-shaped address (noop signer). */
  owner: TransactionSigner;
  /** WisdomTree's on-receipt Purchase wallet, resolved from the Connect API at build time. */
  onReceiptWallet: Address;
  /** The deposit stablecoin's mint and scale on this cluster. */
  depositMint: Address;
  depositDecimals: number;
  /** Deposit amount in the stablecoin's own units, as a decimal string. */
  amount: string;
  /** Rent funder for any ATA this plan must create. NOT the fee payer. Defaults to the owner. */
  rentPayer?: TransactionSigner;
}

/** The two money directions a WisdomTree plan can be built for. */
export type WisdomTreeBuildDirection = "deposit" | "redemption";

/**
 * Verify the live fund mint against the measured registry before any plan is
 * built against it: owner program, initialization, decimals, transfer-hook,
 * and live pause state must be safe, or the build refuses. A paused fund is
 * especially dangerous for subscriptions: the USDC leg itself is an ordinary
 * transfer and could land even though WisdomTree cannot deliver shares.
 *
 * Registry DRIFT (missing mint, wrong program, wrong decimals, wrong hook) is
 * `MINT_MISMATCH` — SDP's problem, a 500. A live PAUSE is not drift: the
 * instrument is exactly as registered, it just refuses to move money right
 * now, so it surfaces as the caller-fixable `DEPOSIT_REFUSED` /
 * `WITHDRAW_REFUSED` for the direction being built.
 */
export async function verifyFundMint(
  reader: WisdomTreeChainReader,
  runtime: WisdomTreeRuntime,
  fund: WisdomTreeFund,
  direction: WisdomTreeBuildDirection
): Promise<void> {
  verifyFundMintAccount(await reader.getAccount(address(fund.mint)), runtime, fund, direction);
}

/** `verifyFundMint` over a mint account this build has already read. */
function verifyFundMintAccount(
  account: WisdomTreeChainAccount | null,
  runtime: WisdomTreeRuntime,
  fund: WisdomTreeFund,
  direction: WisdomTreeBuildDirection
): void {
  if (account === null) {
    throw new SdpWisdomTreeError(
      "MINT_MISMATCH",
      `Fund mint ${fund.mint} does not exist on ${runtime.cluster}.`
    );
  }
  if (account.owner !== String(TOKEN_2022_PROGRAM)) {
    throw new SdpWisdomTreeError(
      "MINT_MISMATCH",
      `Fund mint ${fund.mint} is owned by ${account.owner}, not the Token-2022 program.`
    );
  }
  const parsed = parseFundMint(account.data);
  if (!parsed.initialized) {
    throw new SdpWisdomTreeError("MINT_MISMATCH", `Fund mint ${fund.mint} is not initialized.`);
  }
  if (parsed.paused === true) {
    throw new SdpWisdomTreeError(
      direction === "deposit" ? "DEPOSIT_REFUSED" : "WITHDRAW_REFUSED",
      `Fund mint ${fund.mint} is paused; refusing to move money while settlement is disabled.`
    );
  }
  if (parsed.decimals !== fund.decimals) {
    throw new SdpWisdomTreeError(
      "MINT_MISMATCH",
      `Fund mint ${fund.mint} carries ${parsed.decimals} decimals; the registry states ${fund.decimals}.`
    );
  }
  const expectedHook = WISDOMTREE_TRANSFER_HOOK_PROGRAM_IDS[runtime.cluster];
  if (parsed.transferHookProgram !== expectedHook) {
    throw new SdpWisdomTreeError(
      "MINT_MISMATCH",
      `Fund mint ${fund.mint} names transfer hook ${parsed.transferHookProgram ?? "none"}; ` +
        `the registry states ${expectedHook ?? "none"} for ${runtime.cluster}.`
    );
  }
}

/**
 * Build the on-chain leg of a WisdomTree primary-market SUBSCRIPTION: a
 * TransferChecked of USDC from the owner to WisdomTree's on-receipt Purchase
 * wallet. There is no vault instruction — receiving the USDC from a
 * KYC-registered wallet is what opens the order on WisdomTree's side, and the
 * fund tokens settle back to the owner after NAV strike, OUTSIDE this
 * transaction.
 *
 * The plan also creates (idempotently, and only when measured absent):
 * - the on-receipt wallet's USDC ATA — so a first-ever transfer to a fresh
 *   settlement wallet cannot fail on a missing account;
 * - the owner's fund-token ATA — so WisdomTree's settlement leg has an account
 *   to land in. This is the `createsShareAccount` the caller records for rent
 *   attribution, same contract (and same read-then-broadcast residual) as the
 *   Kamino share ATA.
 */
export async function buildWisdomTreeDepositPlan(
  reader: WisdomTreeChainReader,
  runtime: WisdomTreeRuntime,
  input: WisdomTreeDepositPlanInput
): Promise<WisdomTreeInstructionPlan> {
  const rentPayer = input.rentPayer ?? input.owner;
  const fundMint = address(input.fund.mint);

  const [ownerUsdcAta] = await findAssociatedTokenPda({
    owner: input.owner.address,
    tokenProgram: SPL_TOKEN_PROGRAM,
    mint: input.depositMint,
  });
  const [onReceiptUsdcAta] = await findAssociatedTokenPda({
    owner: input.onReceiptWallet,
    tokenProgram: SPL_TOKEN_PROGRAM,
    mint: input.depositMint,
  });
  const [ownerFundAta] = await findAssociatedTokenPda({
    owner: input.owner.address,
    tokenProgram: TOKEN_2022_PROGRAM,
    mint: fundMint,
  });

  // Measured, not assumed — the contract's `createsShareAccount` is a claim
  // about who paid rent, and only a chain read can make it.
  const [mintAccount = null, ownerFundAccount, onReceiptUsdcAccount = null] =
    await reader.getAccounts([fundMint, ownerFundAta, onReceiptUsdcAta]);
  verifyFundMintAccount(mintAccount, runtime, input.fund, "deposit");
  if (!canReceiveFundTokens(ownerFundAccount, fundMint, input.owner.address)) {
    throw new SdpWisdomTreeError(
      "COMPLIANCE_APPROVAL_REQUIRED",
      WISDOMTREE_DEPOSIT_INELIGIBLE_REASON
    );
  }
  const accepted = acceptAtMintScale(input.amount, input.depositDecimals, "Deposit amount");
  const createsShareAccount = ownerFundAccount === null;

  const instructions: Instruction[] = [];
  if (createsShareAccount) {
    instructions.push(
      getCreateAssociatedTokenIdempotentInstruction({
        payer: rentPayer,
        ata: ownerFundAta,
        owner: input.owner.address,
        mint: fundMint,
        tokenProgram: TOKEN_2022_PROGRAM,
      })
    );
  }
  if (onReceiptUsdcAccount === null) {
    instructions.push(
      getCreateAssociatedTokenIdempotentInstruction({
        payer: rentPayer,
        ata: onReceiptUsdcAta,
        owner: input.onReceiptWallet,
        mint: input.depositMint,
        tokenProgram: SPL_TOKEN_PROGRAM,
      })
    );
  }
  instructions.push(
    getTransferCheckedInstruction(
      {
        source: ownerUsdcAta,
        mint: input.depositMint,
        destination: onReceiptUsdcAta,
        authority: input.owner,
        amount: accepted.baseUnits,
        decimals: input.depositDecimals,
      },
      { programAddress: SPL_TOKEN_PROGRAM }
    )
  );

  return assertPlanTargetsCluster({
    cluster: runtime.cluster,
    instructions,
    lookupTables: [],
    assetIdentity: { depositTokenMint: input.depositMint, shareMint: fundMint },
    accepted: { amount: accepted.canonical },
    createsShareAccount,
  });
}

export interface WisdomTreeRedemptionPlanInput {
  fund: WisdomTreeFund;
  /** Wallet whose fund tokens leave and whose USDC later settles back. */
  owner: TransactionSigner;
  /** WisdomTree's on-receipt Sale wallet, resolved from the Connect API at build time. */
  onReceiptWallet: Address;
  /** The stablecoin the redemption settles in, for the plan's asset identity. */
  depositMint: Address;
  /** Fund tokens to redeem, in the fund's own units, as a decimal string. */
  shares: string;
  /** Rent funder for any ATA this plan must create. NOT the fee payer. Defaults to the owner. */
  rentPayer?: TransactionSigner;
}

/**
 * Build the on-chain leg of a WisdomTree primary-market REDEMPTION: a
 * Token-2022 TransferChecked of fund tokens from the owner to WisdomTree's
 * on-receipt Sale wallet, with the compliance hook's account set resolved live
 * and appended (extras, hook program, validation account — the interface
 * order). USDC settles back to the owner's registered wallet after NAV
 * strike, outside this transaction.
 *
 * The hook resolution is where an unverified wallet fails: a missing
 * compliance account surfaces as WITHDRAW_REFUSED at build, and anything the
 * resolver cannot see fails at simulation when the hook's execute refuses.
 * Both refusals happen BEFORE money moves, which is the point.
 *
 * No account is ever closed here — the owner's fund ATA survives a full
 * redemption (a later subscription settles into it), so `rentRefundTo` has no
 * meaning for this provider and the caller's recorded funder is untouched.
 */
export async function buildWisdomTreeRedemptionPlan(
  reader: WisdomTreeChainReader,
  runtime: WisdomTreeRuntime,
  input: WisdomTreeRedemptionPlanInput
): Promise<WisdomTreeInstructionPlan> {
  const hookProgram = WISDOMTREE_TRANSFER_HOOK_PROGRAM_IDS[runtime.cluster];
  if (hookProgram === undefined) {
    await verifyFundMint(reader, runtime, input.fund, "redemption");
    throw new SdpWisdomTreeError(
      "CLUSTER_UNSUPPORTED",
      `WisdomTree deploys no compliance hook on ${runtime.cluster}; nothing can be redeemed there.`
    );
  }

  const rentPayer = input.rentPayer ?? input.owner;
  const fundMint = address(input.fund.mint);

  const [ownerFundAta] = await findAssociatedTokenPda({
    owner: input.owner.address,
    tokenProgram: TOKEN_2022_PROGRAM,
    mint: fundMint,
  });
  const [onReceiptFundAta] = await findAssociatedTokenPda({
    owner: input.onReceiptWallet,
    tokenProgram: TOKEN_2022_PROGRAM,
    mint: fundMint,
  });
  const validationAddress = await deriveExtraAccountMetasAddress(address(hookProgram), fundMint);

  const [
    mintAccount = null,
    onReceiptFundAccount = null,
    validationAccount = null,
    ownerFundAccount = null,
  ] = await reader.getAccounts([fundMint, onReceiptFundAta, validationAddress, ownerFundAta]);
  verifyFundMintAccount(mintAccount, runtime, input.fund, "redemption");
  const accepted = acceptAtMintScale(input.shares, input.fund.decimals, "Redemption quantity");

  const instructions: Instruction[] = [];
  if (onReceiptFundAccount === null) {
    instructions.push(
      getCreateAssociatedTokenIdempotentInstruction({
        payer: rentPayer,
        ata: onReceiptFundAta,
        owner: input.onReceiptWallet,
        mint: fundMint,
        tokenProgram: TOKEN_2022_PROGRAM,
      })
    );
  }

  const transfer = getTransferCheckedInstruction(
    {
      source: ownerFundAta,
      mint: fundMint,
      destination: onReceiptFundAta,
      authority: input.owner,
      amount: accepted.baseUnits,
      decimals: input.fund.decimals,
    },
    { programAddress: TOKEN_2022_PROGRAM }
  );
  // A transfer-hook recipe may read the destination token account's data. If
  // this plan creates that ATA first, resolution still happens before the
  // transaction is submitted, so project the exact initialized Token-2022
  // account bytes the preceding idempotent create will produce.
  const hookReader = snapshotReader(
    reader,
    new Map([
      [String(fundMint), mintAccount],
      [
        String(onReceiptFundAta),
        onReceiptFundAccount ?? {
          owner: String(TOKEN_2022_PROGRAM),
          data: encodeWisdomTreeFundTokenAccount(fundMint, input.onReceiptWallet),
        },
      ],
      [String(validationAddress), validationAccount],
      [String(ownerFundAta), ownerFundAccount],
    ])
  );
  const hookAccounts = await resolveTransferHookAccounts(hookReader, {
    hookProgram: address(hookProgram),
    mint: fundMint,
    source: ownerFundAta,
    destination: onReceiptFundAta,
    owner: input.owner.address,
    amount: accepted.baseUnits,
  });
  instructions.push({
    ...transfer,
    accounts: [
      ...(transfer.accounts ?? []),
      ...hookAccounts.map((account) => ({
        address: account.address,
        role: hookAccountRole(account),
      })),
    ],
  } as Instruction);

  return assertPlanTargetsCluster({
    cluster: runtime.cluster,
    instructions,
    lookupTables: [],
    assetIdentity: { depositTokenMint: input.depositMint, shareMint: fundMint },
    accepted: { shares: accepted.canonical },
  });
}

/**
 * Serves the accounts this build already read and reads any other account
 * once, so hook resolution repeats no request.
 */
function snapshotReader(
  reader: WisdomTreeChainReader,
  snapshot: ReadonlyMap<string, WisdomTreeChainAccount | null>
): WisdomTreeChainReader {
  const reads = new Map<string, Promise<WisdomTreeChainAccount | null>>();
  const getAccount = (accountAddress: Address): Promise<WisdomTreeChainAccount | null> => {
    const known = snapshot.get(String(accountAddress));
    if (known !== undefined) return Promise.resolve(known);
    let read = reads.get(String(accountAddress));
    if (!read) {
      read = reader.getAccount(accountAddress);
      reads.set(String(accountAddress), read);
    }
    return read;
  };
  return {
    getAccount,
    getAccounts: (accountAddresses) => Promise.all(accountAddresses.map(getAccount)),
  };
}

/**
 * Appended hook accounts never escalate: the resolver's signer/writable flags
 * map onto kit's numeric AccountRole, and a signer flag on a resolved extra is
 * refused outright — the only signer this transfer carries is the owner, and a
 * hook demanding another signature cannot be satisfied by SDP's signing model.
 */
function hookAccountRole(account: ResolvedHookAccount): AccountRole {
  if (account.isSigner) {
    throw new SdpWisdomTreeError(
      "WITHDRAW_REFUSED",
      `The transfer hook demands a signature from ${account.address}, which SDP cannot provide.`
    );
  }
  return account.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
}
