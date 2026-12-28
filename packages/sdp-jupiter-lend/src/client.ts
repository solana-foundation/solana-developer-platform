import {
  getDepositContext,
  getLendingProgram,
  getLendingTokenDetails,
  getLiquidityProgramId,
  getOrCreateATAInstruction,
  getWithdrawContext,
} from "@jup-ag/lend/earn";
import { badRequest } from "@sdp/earn/errors";
import { readOwnerHoldings, toOwnerPositionsRead } from "@sdp/earn/owner-batch-read";
import {
  type JupiterLendCatalogueRead,
  JupiterLendEarnClient,
} from "@sdp/earn/providers/jupiter_lend/client";
import type {
  EarnProvenRpcResolver,
  EarnRuntimeContext,
  EarnVaultDepositInput,
  EarnVaultDepositQuote,
  EarnVaultDepositQuoteInput,
  EarnVaultDepositQuoteProvider,
  EarnVaultInstruction,
  EarnVaultOperationRunner,
  EarnVaultOwnerBatchProvider,
  EarnVaultOwnerPositionsInput,
  EarnVaultOwnerPositionsRead,
  EarnVaultPositionInput,
  EarnVaultPositionSnapshot,
  EarnVaultTransactionPlan,
  EarnVaultWithdrawInput,
  EarnVaultWithdrawProvider,
  EarnVaultWithdrawQuote,
  EarnVaultWithdrawQuoteInput,
  EarnVaultWithdrawQuoteProvider,
} from "@sdp/earn/types";
import { readStamp, withOwnRpcReadScope } from "@sdp/rpc/read-context";
import { INSUFFICIENT_WITHDRAWAL_LIQUIDITY } from "@sdp/types/earn";
import {
  JUPITER_LEND_EARN_PROGRAM_IDS,
  JUPITER_LEND_LIQUIDITY_PROGRAM_IDS,
  type JupiterLendMarket,
} from "@sdp/types/jupiter-lend-programs";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import {
  type AccountInfo,
  type Commitment,
  type Connection,
  type GetAccountInfoConfig,
  PublicKey,
  TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";
import { fromAtoms, toAtoms } from "./amounts";
import { SdpJupiterLendError } from "./errors";
import { ATA_PROGRAM, assertJupiterLendPlanPrograms, permittedJupiterLendPrograms } from "./guards";
import { type AdmittedMarket, LENDING_MARKETS } from "./markets";
import { canJoinJupiterLendRead, jupiterLendConnection } from "./rpc";

// biome-ignore lint/security/noSecrets: public Solana program address
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const U64_MAX = new BN(1).ushln(64).subn(1);
// Jupiter liquidity constants.rs. The per-operation limits apply to underlying
// atoms. A deposit must also fit the reserve's smaller total supply cap.
const MIN_OPERATE_AMOUNT = new BN(10);
const MAX_OPERATE_AMOUNT = U64_MAX.shrn(1);
const MAX_TOKEN_AMOUNT_CAP = new BN(1).ushln(60).subn(1);
const EXCHANGE_PRICE_PRECISION = new BN("1000000000000");
const TOKEN_ACCOUNT_SIZE = 165;
/** The admitted asset and receipt mints are classic SPL Token mints; the SDK reads only their owner. */
const PINNED_MINT: AccountInfo<Buffer> = {
  executable: false,
  owner: TOKEN_PROGRAM,
  lamports: 0,
  data: Buffer.alloc(0),
};

let catalogueInFlight:
  | { stamp: number; sentAt: number; read: Promise<JupiterLendCatalogueRead> }
  | undefined;

function publicKey(field: string, value: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    throw badRequest(`${field} is not a valid Solana address`);
  }
}

function rewriteAtaPayer(
  instruction: TransactionInstruction,
  owner: PublicKey,
  rentPayer: PublicKey
): TransactionInstruction {
  if (instruction.programId.toBase58() !== ATA_PROGRAM || rentPayer.equals(owner))
    return instruction;
  const payer = instruction.keys[0];
  if (!payer?.pubkey.equals(owner) || !payer.isSigner || !payer.isWritable) {
    throw new SdpJupiterLendError(
      "PROGRAM_MISMATCH",
      "Jupiter Lend emitted an associated-token instruction with an unexpected payer layout"
    );
  }
  return new TransactionInstruction({
    programId: instruction.programId,
    data: instruction.data,
    keys: [{ ...payer, pubkey: rentPayer }, ...instruction.keys.slice(1)],
  });
}

function associatedTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()],
    new PublicKey(ATA_PROGRAM)
  )[0];
}

// Jupiter's public quote rounds the exchange rate and omits the raw units
// credited by liquidity. Batch the deposit accounts once for this quote and
// let the SDK decode the same reserve in both calculations.
function withDepositAccounts(connection: Connection, market: AdmittedMarket): Connection {
  const keys = [market.lending, market.reserve, market.supply, market.rewards];
  let batch: ReturnType<Connection["getMultipleAccountsInfoAndContext"]> | undefined;
  return new Proxy(connection, {
    get(target, property, receiver) {
      if (property !== "getAccountInfoAndContext") return Reflect.get(target, property, receiver);
      return async (address: PublicKey, config?: Commitment | GetAccountInfoConfig) => {
        const index = keys.findIndex((key) => key.equals(address));
        if (index < 0 || (config !== undefined && config !== connection.commitment))
          return target.getAccountInfoAndContext(address, config);
        batch ??= target.getMultipleAccountsInfoAndContext(keys);
        const { context, value } = await batch;
        const account = value[index];
        if (
          (address.equals(market.reserve) || address.equals(market.supply)) &&
          !account?.owner.equals(getLiquidityProgramId("main"))
        ) {
          throw new SdpJupiterLendError(
            "PROGRAM_MISMATCH",
            "Jupiter Lend returned an unexpected liquidity account."
          );
        }
        return { context, value: account ?? null };
      };
    },
  });
}

/** The SDK's reads of the two pinned mints are answered from constants. Everything else is live. */
function withPinnedMintOwners(connection: Connection): Connection {
  return new Proxy(connection, {
    get(target, property, receiver) {
      if (property !== "getAccountInfo") return Reflect.get(target, property, receiver);
      return async (address: PublicKey, config?: Commitment | GetAccountInfoConfig) => {
        if (
          LENDING_MARKETS.some(
            (market) => address.equals(market.asset) || address.equals(market.share)
          )
        )
          return PINNED_MINT;
        return target.getAccountInfo(address, config);
      };
    },
  });
}

function toEarnInstruction(instruction: TransactionInstruction): EarnVaultInstruction {
  return {
    programAddress: instruction.programId.toBase58(),
    accounts: instruction.keys.map((key) => ({
      address: key.pubkey.toBase58(),
      role: (key.isSigner ? 2 : 0) + (key.isWritable ? 1 : 0),
    })),
    data: instruction.data.toString("base64"),
  };
}

function readU64Atoms(field: string, value: unknown): BN {
  if (typeof value !== "string" || value.length === 0 || value.length > 20) {
    throw new SdpJupiterLendError(
      "VAULT_UNREADABLE",
      `Jupiter Lend returned an unreadable ${field}`
    );
  }
  let atoms: BN;
  try {
    atoms = new BN(value, 10);
  } catch {
    throw new SdpJupiterLendError(
      "VAULT_UNREADABLE",
      `Jupiter Lend returned an unreadable ${field}`
    );
  }
  if (atoms.isNeg() || atoms.gt(U64_MAX) || atoms.toString(10) !== value) {
    throw new SdpJupiterLendError(
      "VAULT_UNREADABLE",
      `Jupiter Lend returned an unreadable ${field}`
    );
  }
  return atoms;
}

function depositAtoms(value: string, market: AdmittedMarket): BN {
  const amount = toAtoms("amount", value, market.decimals);
  if (amount.lt(MIN_OPERATE_AMOUNT))
    throw new SdpJupiterLendError(
      "INVALID_AMOUNT",
      `Deposit at least ${fromAtoms(MIN_OPERATE_AMOUNT, market.decimals)} ${market.symbol}.`
    );
  // Both admitted markets have interest-bearing supply. This also excludes
  // u64::MAX, which would otherwise deposit the wallet's entire balance.
  if (amount.gt(MAX_TOKEN_AMOUNT_CAP))
    throw new SdpJupiterLendError(
      "DEPOSIT_LIMIT_EXCEEDED",
      "This exceeds Jupiter Lend's deposit limit."
    );
  return amount;
}

function redemptionShares(value: string, market: AdmittedMarket): BN {
  const shares = toAtoms("shares", value, market.decimals);
  // Jupiter interprets u64::MAX as the wallet's balance at execution time.
  if (shares.eq(U64_MAX))
    throw new SdpJupiterLendError("INVALID_AMOUNT", "Enter a smaller number of shares.");
  return shares;
}

function ceilDiv(numerator: BN, denominator: BN) {
  return numerator.add(denominator).subn(1).div(denominator);
}

// The SDK rounds both rates from one 12-decimal price, including the
// lower half-atom and excluding the upper. Inverting the reciprocal
// reverses both inequalities. Intersect the two integer price ranges.
function redemptionPriceBounds(assetsPerShare: BN, sharesPerAsset: BN, scale: BN) {
  const twiceScale = scale.muln(2);
  const twiceAssets = assetsPerShare.muln(2);
  const twiceShares = sharesPerAsset.muln(2);
  const reciprocal = twiceScale.mul(EXCHANGE_PRICE_PRECISION);
  const lowest = BN.max(
    ceilDiv(twiceAssets.subn(1).mul(EXCHANGE_PRICE_PRECISION), twiceScale),
    reciprocal.div(twiceShares.addn(1)).addn(1)
  );
  const highest = BN.min(
    twiceAssets.addn(1).mul(EXCHANGE_PRICE_PRECISION).subn(1).div(twiceScale),
    reciprocal.div(twiceShares.subn(1))
  );
  if (lowest.gt(highest))
    throw new SdpJupiterLendError(
      "PROGRAM_MISMATCH",
      "Jupiter Lend returned inconsistent exchange rates."
    );
  return { lowest, highest };
}

export class JupiterLendVaultDirectClient
  extends JupiterLendEarnClient
  implements
    EarnVaultWithdrawProvider,
    EarnVaultDepositQuoteProvider,
    EarnVaultWithdrawQuoteProvider,
    EarnVaultOwnerBatchProvider
{
  readonly ownerBatchCoverage = "complete";
  constructor(
    private readonly resolveProvenRpcUrl: EarnProvenRpcResolver,
    private readonly runOperation: EarnVaultOperationRunner
  ) {
    super();
  }

  sponsoredPrograms(cluster: SolanaCluster): readonly string[] {
    const liquidity = JUPITER_LEND_LIQUIDITY_PROGRAM_IDS[cluster];
    return [...permittedJupiterLendPrograms(cluster), ...(liquidity ? [liquidity] : [])];
  }

  private async withConnection<T>(
    ctx: EarnRuntimeContext,
    label: string,
    operation: (connection: Connection, assertActive: () => void) => Promise<T>
  ): Promise<T> {
    return this.runOperation(label, async (assertActive) => {
      const cluster: SolanaCluster = ctx.environment === "production" ? "mainnet-beta" : "devnet";
      if (cluster !== "mainnet-beta") {
        throw new SdpJupiterLendError(
          "CLUSTER_UNSUPPORTED",
          "Jupiter Lend Earn is available on mainnet-beta only"
        );
      }
      const rpcUrl = await this.resolveProvenRpcUrl(ctx, cluster);
      assertActive();
      return operation(jupiterLendConnection(rpcUrl), assertActive);
    });
  }

  private market(reference: string): AdmittedMarket {
    const market = LENDING_MARKETS.find((market) => market.assetMint === reference);
    if (!market)
      throw badRequest("Jupiter Lend supports only the admitted USDT and USDC earn markets in SDP");
    return market;
  }

  private assertShareMint(mint: PublicKey, market: JupiterLendMarket): void {
    if (mint.toBase58() !== market.shareMint) {
      throw new SdpJupiterLendError(
        "PROGRAM_MISMATCH",
        `Jupiter Lend derived a receipt mint outside SDP's admitted ${market.symbol} market`
      );
    }
  }

  private async lendingTokenDetails(connection: Connection, market: AdmittedMarket) {
    const details = await getLendingTokenDetails({
      lendingToken: market.share,
      connection,
      market: "main",
    });
    if (
      details.address.toBase58() !== market.shareMint ||
      details.asset.toBase58() !== market.assetMint ||
      details.decimals !== market.decimals ||
      details.convertToShares.lten(0) ||
      details.convertToAssets.lten(0)
    ) {
      throw new SdpJupiterLendError(
        "PROGRAM_MISMATCH",
        `Jupiter Lend returned accounting outside SDP's admitted ${market.symbol} market`
      );
    }
    return details;
  }

  private async withdrawalAccounting(connection: Connection, market: AdmittedMarket) {
    const [details, withdrawableAssetsRaw] = await Promise.all([
      this.lendingTokenDetails(connection, market),
      this.readMarketWithdrawableAssets(market),
    ]);
    const withdrawableAssets = readU64Atoms(
      `${market.symbol} withdrawal liquidity`,
      withdrawableAssetsRaw
    );
    const scale = new BN(10).pow(new BN(details.decimals));
    const price = redemptionPriceBounds(details.convertToAssets, details.convertToShares, scale);
    const highestPayout = (shares: BN) => shares.mul(price.highest).div(EXCHANGE_PRICE_PRECISION);
    const estimate = (shares: BN) =>
      BN.min(shares.mul(details.convertToAssets).div(scale), highestPayout(shares));
    // Max inverts the same floored payout the quote checks against liquidity.
    const capacity = BN.min(withdrawableAssets, MAX_OPERATE_AMOUNT);
    const withdrawableShares = capacity.lt(MIN_OPERATE_AMOUNT)
      ? new BN(0)
      : capacity.addn(1).mul(EXCHANGE_PRICE_PRECISION).subn(1).div(price.highest);
    return {
      estimate,
      highestPayout,
      lowestPrice: price.lowest,
      withdrawableAssets,
      withdrawableShares,
    };
  }

  /**
   * Concurrent reads share one in-flight catalogue request, but only one
   * `canJoinJupiterLendRead` admits: never sent before the caller's read floor,
   * never sent a join window or more ago.
   */
  protected override listTokens(): Promise<JupiterLendCatalogueRead> {
    const inFlight = catalogueInFlight;
    if (inFlight && canJoinJupiterLendRead(inFlight)) return inFlight.read;
    const entry = {
      stamp: readStamp(),
      sentAt: Date.now(),
      read: super.listTokens(),
    };
    const forget = () => {
      if (catalogueInFlight === entry) catalogueInFlight = undefined;
    };
    entry.read.then(forget, forget);
    catalogueInFlight = entry;
    return entry.read;
  }

  /**
   * The atoms in the owner's receipt ATA from the account's own bytes, or null
   * when the account is confirmed missing. Reads what `getTokenAccountBalance`
   * reads, including an ATA whose token owner was reassigned. Anything else at
   * that address (lamports sent to it, say) fails the read, never reads zero.
   */
  private shareBalance(account: AccountInfo<Buffer> | null, market: AdmittedMarket): BN | null {
    if (account === null) return null;
    const { data } = account;
    const state = data[108];
    if (
      !account.owner.equals(TOKEN_PROGRAM) ||
      data.length !== TOKEN_ACCOUNT_SIZE ||
      !data.subarray(0, 32).equals(market.share.toBuffer()) ||
      (state !== 1 && state !== 2)
    ) {
      throw new Error(
        `The owner's jl${market.symbol} address does not hold a jl${market.symbol} token account`
      );
    }
    return new BN(data.readBigUInt64LE(64).toString());
  }

  async quoteVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositQuoteInput
  ): Promise<EarnVaultDepositQuote> {
    const market = this.market(input.providerReference);
    const amount = depositAtoms(input.amount, market);

    try {
      return await this.withConnection(
        ctx,
        "Quoting the Jupiter Lend deposit",
        async (connection) => {
          const sdkConnection = withDepositAccounts(connection, market);
          const { account } = getLendingProgram({ connection: sdkConnection, market: "main" });
          const [details, reserve, supply] = await Promise.all([
            this.lendingTokenDetails(sdkConnection, market),
            account.tokenReserve.fetch(market.reserve),
            account.userSupplyPosition.fetch(market.supply),
          ]);
          const price = reserve.supplyExchangePrice;
          if (
            !reserve.mint.equals(market.asset) ||
            !supply.mint.equals(market.asset) ||
            !supply.protocol.equals(market.lending) ||
            supply.withInterest !== 1 ||
            price.lten(0)
          )
            throw new SdpJupiterLendError(
              "PROGRAM_MISMATCH",
              `Jupiter Lend returned unexpected deposit accounting for ${market.symbol}.`
            );
          // supply_or_withdraw floors raw supply. execute_deposit floors it
          // back to assets before minting shares. Both floors matter for dust.
          const raw = amount.mul(EXCHANGE_PRICE_PRECISION).div(price);
          // calc_utilization checks total supply before rounding to atoms.
          const scaledSupply = reserve.totalSupplyWithInterest
            .add(raw)
            .mul(price)
            .add(reserve.totalSupplyInterestFree.mul(EXCHANGE_PRICE_PRECISION));
          if (scaledSupply.gt(MAX_TOKEN_AMOUNT_CAP.mul(EXCHANGE_PRICE_PRECISION))) {
            throw new SdpJupiterLendError(
              "DEPOSIT_LIMIT_EXCEEDED",
              `This deposit would exceed Jupiter Lend's ${market.symbol} supply limit.`
            );
          }
          const credited = raw.mul(price).div(EXCHANGE_PRICE_PRECISION);
          const scale = new BN(10).pow(new BN(details.decimals));
          const sharesOut = credited.mul(details.convertToShares).div(scale);
          if (sharesOut.isZero()) {
            throw new SdpJupiterLendError("INVALID_AMOUNT", "Deposit more to receive shares.");
          }
          return {
            sharesOut: fromAtoms(sharesOut, details.decimals),
            shareDecimals: details.decimals,
            // Jupiter Lend rounds credited supply but charges no deposit fee.
            providerFee: "0",
            blockingIssues: [],
          };
        }
      );
    } catch (error) {
      if (error instanceof SdpJupiterLendError) throw error;
      throw new SdpJupiterLendError(
        "VAULT_UNREADABLE",
        `Could not quote the Jupiter Lend ${market.symbol} deposit`,
        { cause: error }
      );
    }
  }

  /** The owner's input in the SDK's deposit_with_min_amount_out instruction. */
  depositSource(cluster: SolanaCluster) {
    const programAddress = JUPITER_LEND_EARN_PROGRAM_IDS[cluster];
    if (!programAddress) return undefined;
    return { programAddress, name: "depositor_token_account", slot: 1 };
  }

  async buildVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositInput
  ): Promise<EarnVaultTransactionPlan> {
    if (input.minSharesOut === undefined) {
      throw new SdpJupiterLendError(
        "INVALID_AMOUNT",
        "Jupiter Lend deposits require minSharesOut: SDP will not choose a slippage floor on the caller's behalf."
      );
    }
    const market = this.market(input.providerReference);
    const asset = market.asset;
    const owner = publicKey("owner", input.owner);
    const rentPayer = publicKey("rentPayer", input.rentPayer ?? input.owner);
    const amount = depositAtoms(input.amount, market);
    const minSharesOut = toAtoms("minSharesOut", input.minSharesOut, market.decimals);

    try {
      return await this.withConnection(
        ctx,
        "Building the Jupiter Lend deposit",
        async (connection, assertActive) => {
          const sdkConnection = withPinnedMintOwners(connection);
          const context = await getDepositContext({
            asset,
            signer: owner,
            connection: sdkConnection,
            market: "main",
          });
          this.assertShareMint(context.fTokenMint, market);
          const ataIxs = await getOrCreateATAInstruction(owner, context.fTokenMint, sdkConnection);
          const createsShareAccount = ataIxs.length > 0;
          assertActive();
          // `getDepositIxs` still emits the legacy unbounded `deposit(assets)`
          // instruction. Build through the same SDK's current IDL so the floor
          // is checked atomically by Jupiter, not merely before submission.
          const depositIx = await getLendingProgram({
            connection,
            market: "main",
            signer: owner,
          })
            .methods.depositWithMinAmountOut(amount, minSharesOut)
            .accounts(context)
            .instruction();
          assertActive();
          return assertJupiterLendPlanPrograms({
            cluster: "mainnet-beta",
            instructions: [...ataIxs, depositIx]
              .map((ix) => rewriteAtaPayer(ix, owner, rentPayer))
              .map(toEarnInstruction),
            lookupTables: [],
            assetIdentity: {
              depositTokenMint: asset.toBase58(),
              shareMint: context.fTokenMint.toBase58(),
            },
            accepted: {
              amount: fromAtoms(amount, market.decimals),
              minSharesOut: fromAtoms(minSharesOut, market.decimals),
            },
            createsShareAccount,
          });
        }
      );
    } catch (error) {
      if (error instanceof SdpJupiterLendError) throw error;
      throw new SdpJupiterLendError(
        "VAULT_UNREADABLE",
        `Could not build the Jupiter Lend ${market.symbol} deposit`,
        { cause: error }
      );
    }
  }

  async buildVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawInput
  ): Promise<EarnVaultTransactionPlan> {
    const market = this.market(input.providerReference);
    const asset = market.asset;
    const owner = publicKey("owner", input.owner);
    const rentPayer = publicKey("rentPayer", input.rentPayer ?? input.owner);
    const shares = redemptionShares(input.shares, market);
    // The caller's payout floor, or none: a zero floor never fails the exit.
    const minAmountOut =
      input.minAmountOut === undefined
        ? null
        : toAtoms("minAmountOut", input.minAmountOut, market.decimals);

    try {
      return await this.withConnection(
        ctx,
        "Building the Jupiter Lend withdrawal",
        async (connection, assertActive) => {
          const sdkConnection = withPinnedMintOwners(connection);
          const context = await getWithdrawContext({
            asset,
            signer: owner,
            connection: sdkConnection,
            market: "main",
          });
          this.assertShareMint(context.fTokenMint, market);
          const ataIxs = await getOrCreateATAInstruction(owner, asset, sdkConnection);
          assertActive();
          // `getRedeemIxs` has the same legacy behavior on exits. The guarded
          // instruction compares the actual assets returned with this exact
          // caller-selected floor inside the transaction; zero when none.
          const redeemIx = await getLendingProgram({
            connection,
            market: "main",
            signer: owner,
          })
            .methods.redeemWithMinAmountOut(shares, minAmountOut ?? new BN(0))
            .accounts(context)
            .instruction();
          assertActive();
          return assertJupiterLendPlanPrograms({
            cluster: "mainnet-beta",
            instructions: [...ataIxs, redeemIx]
              .map((ix) => rewriteAtaPayer(ix, owner, rentPayer))
              .map(toEarnInstruction),
            lookupTables: [],
            assetIdentity: {
              depositTokenMint: asset.toBase58(),
              shareMint: context.fTokenMint.toBase58(),
            },
            accepted: {
              shares: fromAtoms(shares, market.decimals),
              minAmountOut:
                minAmountOut === null ? undefined : fromAtoms(minAmountOut, market.decimals),
            },
          });
        }
      );
    } catch (error) {
      if (error instanceof SdpJupiterLendError) throw error;
      throw new SdpJupiterLendError(
        "VAULT_UNREADABLE",
        `Could not build the Jupiter Lend ${market.symbol} withdrawal`,
        { cause: error }
      );
    }
  }

  async quoteVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawQuoteInput
  ): Promise<EarnVaultWithdrawQuote> {
    const market = this.market(input.providerReference);
    const shares = redemptionShares(input.shares, market);

    try {
      return await this.withConnection(
        ctx,
        "Quoting the Jupiter Lend withdrawal",
        async (connection) => {
          const { estimate, highestPayout, lowestPrice, withdrawableAssets } =
            await this.withdrawalAccounting(connection, market);
          const payout = highestPayout(shares);
          const display = (amount: BN) => `${fromAtoms(amount, market.decimals)} ${market.symbol}`;
          if (payout.lt(MIN_OPERATE_AMOUNT)) {
            throw new SdpJupiterLendError(
              "INVALID_AMOUNT",
              `The minimum payout is ${display(MIN_OPERATE_AMOUNT)}.`
            );
          }
          if (payout.gt(MAX_OPERATE_AMOUNT))
            throw new SdpJupiterLendError(
              "INVALID_AMOUNT",
              "This exceeds Jupiter Lend's withdrawal limit."
            );
          const estimatedPayout = estimate(shares);
          let message: string | undefined;
          if (withdrawableAssets.lt(MIN_OPERATE_AMOUNT)) {
            message = `Jupiter Lend can't pay out ${market.symbol} right now. Try again later.`;
          } else if (payout.gt(withdrawableAssets)) {
            const available = display(withdrawableAssets);
            message = estimatedPayout.lte(withdrawableAssets)
              ? `Rounding could push the payout above the available ${available}. Try a smaller amount.`
              : `Jupiter Lend can pay out up to ${available} right now.`;
          }
          const quote = {
            assetsOut: fromAtoms(estimatedPayout, market.decimals),
            assetDecimals: market.decimals,
          };
          if (message !== undefined) {
            return {
              ...quote,
              blockingIssues: [{ code: INSUFFICIENT_WITHDRAWAL_LIQUIDITY, message }],
            };
          }
          // Allow a possible exit, but only call a remainder large enough
          // when even the lowest compatible price clears Jupiter's minimum.
          const minimumShares = ceilDiv(
            MIN_OPERATE_AMOUNT.mul(EXCHANGE_PRICE_PRECISION),
            lowestPrice
          );
          return {
            ...quote,
            // The direct redemption pays the converted assets in full.
            providerFee: "0",
            minimumRemainingShares: fromAtoms(minimumShares, market.decimals),
            blockingIssues: [],
          };
        }
      );
    } catch (error) {
      if (error instanceof SdpJupiterLendError) throw error;
      throw new SdpJupiterLendError(
        "VAULT_UNREADABLE",
        `Could not quote the Jupiter Lend ${market.symbol} withdrawal`,
        { cause: error }
      );
    }
  }

  private async marketPosition(
    owner: PublicKey,
    market: AdmittedMarket,
    account: AccountInfo<Buffer> | null | undefined,
    accounting: () => Promise<WithdrawalAccounting>,
    assertActive: () => void
  ): Promise<EarnVaultPositionSnapshot | null> {
    try {
      this.assertShareMint(market.derivedShare, market);
      if (account === undefined) throw new Error("Jupiter Lend share-account read was incomplete");
      const shareAtoms = this.shareBalance(account, market);
      assertActive();
      if (shareAtoms === null || shareAtoms.isZero()) return null;
      const { estimate, highestPayout, withdrawableShares } = await accounting();
      assertActive();
      const shares = fromAtoms(shareAtoms, market.decimals);
      const available = BN.min(shareAtoms, withdrawableShares);
      const immediatelyWithdrawable = highestPayout(available).lt(MIN_OPERATE_AMOUNT)
        ? new BN(0)
        : available;
      const tokenValue = estimate(shareAtoms);
      return {
        providerReference: market.assetMint,
        owner: owner.toBase58(),
        cluster: "mainnet-beta",
        shares,
        withdrawableShares: fromAtoms(immediatelyWithdrawable, market.decimals),
        tokenValue: fromAtoms(tokenValue, market.decimals),
        tokenMint: market.assetMint,
        shareMint: market.shareMint,
      };
    } catch (error) {
      if (error instanceof SdpJupiterLendError) throw error;
      throw new SdpJupiterLendError(
        "VAULT_UNREADABLE",
        `Could not read the Jupiter Lend ${market.symbol} position`,
        { cause: error }
      );
    }
  }

  async readVaultPositions(
    ctx: EarnRuntimeContext,
    input: EarnVaultPositionInput
  ): Promise<EarnVaultPositionSnapshot[]> {
    const markets =
      input.providerReferences.length === 0
        ? LENDING_MARKETS
        : [...new Set(input.providerReferences)].map((reference) => this.market(reference));
    const owner = publicKey("owner", input.owner);
    return this.withConnection(
      ctx,
      "Reading the Jupiter Lend position",
      async (connection, assertActive) => {
        const addresses = markets.map((market) => associatedTokenAddress(owner, market.share));
        const [firstAddress] = addresses;
        // The batched share-account read is the one read every market in the
        // request depends on: its RPC failure is an unreadable vault, while
        // every other failure keeps its own identity.
        let accounts: Array<AccountInfo<Buffer> | null>;
        try {
          accounts =
            addresses.length === 1 && firstAddress
              ? [await connection.getAccountInfo(firstAddress)]
              : await connection.getMultipleAccountsInfo(addresses);
        } catch (error) {
          throw new SdpJupiterLendError(
            "VAULT_UNREADABLE",
            `Could not read the Jupiter Lend ${markets
              .map((market) => market.symbol)
              .join("/")} share accounts`,
            { cause: error }
          );
        }
        return (
          await Promise.all(
            markets.map(async (market, index): Promise<EarnVaultPositionSnapshot[]> => {
              const position = await this.marketPosition(
                owner,
                market,
                accounts[index],
                () => this.withdrawalAccounting(connection, market),
                assertActive
              );
              if (position !== null) return [position];
              // A missing ATA is a confirmed zero. For full-shelf discovery that is
              // not a holding; an exact requested-vault read still returns the
              // truthful zero snapshot.
              if (input.providerReferences.length === 0) return [];
              return [zeroPosition(owner, market)];
            })
          )
        ).flat();
      }
    );
  }

  async readVaultPositionsForOwners(
    ctx: EarnRuntimeContext,
    input: EarnVaultOwnerPositionsInput
  ): Promise<EarnVaultOwnerPositionsRead> {
    if (input.holdings.length === 0) return { snapshots: [], failures: [] };
    return this.withConnection(
      ctx,
      "Reading the Jupiter Lend positions",
      async (connection, assertActive) => {
        const accounting = new Map<AdmittedMarket, Promise<WithdrawalAccounting>>();
        const marketAccounting = (market: AdmittedMarket): Promise<WithdrawalAccounting> => {
          const known = accounting.get(market);
          if (known) return known;
          const read = this.withdrawalAccounting(connection, market);
          accounting.set(market, read);
          return read;
        };
        const results = await readOwnerHoldings({
          holdings: input.holdings,
          assertActive,
          isolate: withOwnRpcReadScope,
          derive: ({ owner, providerReference }) => {
            const market = this.market(providerReference);
            const ownerKey = publicKey("owner", owner);
            const shareAccount = associatedTokenAddress(ownerKey, market.share).toBase58();
            return { market, owner: ownerKey, shareAccount, accounts: [shareAccount] };
          },
          fetch: async (addresses) => {
            let accounts: Array<AccountInfo<Buffer> | null>;
            try {
              accounts = await connection.getMultipleAccountsInfo(
                addresses.map((address) => new PublicKey(address))
              );
            } catch (error) {
              throw new SdpJupiterLendError(
                "VAULT_UNREADABLE",
                `Could not read ${addresses.length} Jupiter Lend share accounts`,
                { cause: error }
              );
            }
            const byAddress = new Map<string, AccountInfo<Buffer> | null>();
            addresses.forEach((address, index) => {
              const account = accounts[index];
              if (account !== undefined) byAddress.set(address, account);
            });
            return byAddress;
          },
          read: async (holding, accounts) =>
            (await this.marketPosition(
              holding.owner,
              holding.market,
              accounts.get(holding.shareAccount),
              () => marketAccounting(holding.market),
              assertActive
            )) ?? zeroPosition(holding.owner, holding.market),
        });
        return toOwnerPositionsRead(
          input.holdings,
          results,
          (position) => position,
          (cause) =>
            new SdpJupiterLendError(
              "VAULT_UNREADABLE",
              `Could not read any of ${input.holdings.length} requested Jupiter Lend positions`,
              { cause }
            )
        );
      }
    );
  }
}

type WithdrawalAccounting = Awaited<
  ReturnType<JupiterLendVaultDirectClient["withdrawalAccounting"]>
>;

function zeroPosition(owner: PublicKey, market: AdmittedMarket): EarnVaultPositionSnapshot {
  return {
    providerReference: market.assetMint,
    owner: owner.toBase58(),
    cluster: "mainnet-beta",
    shares: "0",
    withdrawableShares: "0",
    tokenValue: "0",
    tokenMint: market.assetMint,
    shareMint: market.shareMint,
  };
}
