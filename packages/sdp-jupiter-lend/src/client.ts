import {
  getDepositContext,
  getLendingProgram,
  getOrCreateATAInstruction,
  getWithdrawContext,
} from "@jup-ag/lend/earn";
import { badRequest } from "@sdp/earn/errors";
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
  EarnVaultPositionInput,
  EarnVaultPositionSnapshot,
  EarnVaultTransactionPlan,
  EarnVaultWithdrawInput,
  EarnVaultWithdrawProvider,
  EarnVaultWithdrawQuote,
  EarnVaultWithdrawQuoteInput,
  EarnVaultWithdrawQuoteProvider,
} from "@sdp/earn/types";
import { readStamp } from "@sdp/rpc/read-context";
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
import {
  ceilDiv,
  exchangePricesAt,
  fewestMintedShares,
  LANDING_SECONDS,
  MAX_READ_SECONDS,
  PRICE_SCALE,
} from "./exchange-price";
import { ATA_PROGRAM, assertJupiterLendPlanPrograms, permittedJupiterLendPrograms } from "./guards";
import { readMarketState } from "./market-state";
import { type AdmittedMarket, LENDING_MARKETS } from "./markets";
import { canJoinJupiterLendRead, jupiterLendConnection } from "./rpc";

// biome-ignore lint/security/noSecrets: public Solana program address
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const U64_MAX = 2n ** 64n - 1n;
// Jupiter liquidity constants.rs. The per-operation limits apply to underlying
// atoms. A deposit must also fit the reserve's smaller total supply cap.
const MIN_OPERATE_AMOUNT = 10n;
const MAX_OPERATE_AMOUNT = U64_MAX >> 1n;
const MAX_TOKEN_AMOUNT_CAP = 2n ** 60n - 1n;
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

function readU64Atoms(field: string, value: unknown): bigint {
  const atoms =
    typeof value === "string" && /^(?:0|[1-9]\d{0,19})$/.test(value) ? BigInt(value) : null;
  if (atoms === null || atoms > U64_MAX) {
    throw new SdpJupiterLendError(
      "VAULT_UNREADABLE",
      `Jupiter Lend returned an unreadable ${field}`
    );
  }
  return atoms;
}

function depositAtoms(value: string, market: AdmittedMarket): bigint {
  const amount = toAtoms("amount", value, market.decimals);
  if (amount < MIN_OPERATE_AMOUNT)
    throw new SdpJupiterLendError(
      "INVALID_AMOUNT",
      `Deposit at least ${fromAtoms(MIN_OPERATE_AMOUNT, market.decimals)} ${market.symbol}.`
    );
  // Both admitted markets have interest-bearing supply. This also excludes
  // u64::MAX, which would otherwise deposit the wallet's entire balance.
  if (amount > MAX_TOKEN_AMOUNT_CAP)
    throw new SdpJupiterLendError(
      "DEPOSIT_LIMIT_EXCEEDED",
      "This exceeds Jupiter Lend's deposit limit."
    );
  return amount;
}

function redemptionShares(value: string, market: AdmittedMarket): bigint {
  const shares = toAtoms("shares", value, market.decimals);
  // Jupiter interprets u64::MAX as the wallet's balance at execution time.
  if (shares === U64_MAX)
    throw new SdpJupiterLendError("INVALID_AMOUNT", "Enter a smaller number of shares.");
  return shares;
}

/** Anchor takes its integers as bn.js. */
function anchorInteger(value: bigint): BN {
  return new BN(value.toString());
}

export class JupiterLendVaultDirectClient
  extends JupiterLendEarnClient
  implements
    EarnVaultWithdrawProvider,
    EarnVaultDepositQuoteProvider,
    EarnVaultWithdrawQuoteProvider
{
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

  private async withdrawalAccounting(connection: Connection, market: AdmittedMarket) {
    const [state, withdrawableAssetsRaw] = await Promise.all([
      readMarketState(connection, market, "redemption"),
      this.readMarketWithdrawableAssets(market),
    ]);
    const withdrawableAssets = readU64Atoms(
      `${market.symbol} withdrawal liquidity`,
      withdrawableAssetsRaw
    );
    // The share price never falls: a redemption pays at least the estimate, and
    // at most the highest payout while its transaction can land.
    const sharePriceIn = (seconds: bigint) =>
      exchangePricesAt(state, state.timestamp + seconds).share;
    const lowestPrice = sharePriceIn(0n);
    const highestPrice = sharePriceIn(LANDING_SECONDS);
    const estimate = (shares: bigint) => (shares * lowestPrice) / PRICE_SCALE;
    const highestPayout = (shares: bigint) => (shares * highestPrice) / PRICE_SCALE;
    // Max inverts the floored payout a later quote checks against liquidity.
    const capacity =
      // biome-ignore lint/complexity/useMathMinMax: Math.min rejects bigint operands.
      withdrawableAssets < MAX_OPERATE_AMOUNT ? withdrawableAssets : MAX_OPERATE_AMOUNT;
    const withdrawableShares =
      capacity < MIN_OPERATE_AMOUNT
        ? 0n
        : ((capacity + 1n) * PRICE_SCALE - 1n) / sharePriceIn(MAX_READ_SECONDS + LANDING_SECONDS);
    return {
      estimate,
      highestPayout,
      lowestPrice,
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
  private shareBalance(account: AccountInfo<Buffer> | null, market: AdmittedMarket): bigint | null {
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
    return data.readBigUInt64LE(64);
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
          const state = await readMarketState(connection, market, "deposit");
          // Both prices only rise, so a deposit mints the fewest shares in the
          // last second it can land.
          const highest = exchangePricesAt(state, state.timestamp + LANDING_SECONDS);
          // calc_utilization checks total supply before rounding to atoms.
          const raw = (amount * PRICE_SCALE) / highest.liquidity;
          const scaledSupply =
            (state.reserve.totalSupplyWithInterest + raw) * highest.liquidity +
            state.reserve.totalSupplyInterestFree * PRICE_SCALE;
          if (scaledSupply > MAX_TOKEN_AMOUNT_CAP * PRICE_SCALE) {
            throw new SdpJupiterLendError(
              "DEPOSIT_LIMIT_EXCEEDED",
              `This deposit would exceed Jupiter Lend's ${market.symbol} supply limit.`
            );
          }
          const sharesOut = fewestMintedShares(amount, highest);
          if (sharesOut <= 0n) {
            throw new SdpJupiterLendError("INVALID_AMOUNT", "Deposit more to receive shares.");
          }
          return {
            sharesOut: fromAtoms(sharesOut, market.decimals),
            shareDecimals: market.decimals,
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
            .methods.depositWithMinAmountOut(anchorInteger(amount), anchorInteger(minSharesOut))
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
            .methods.redeemWithMinAmountOut(
              anchorInteger(shares),
              anchorInteger(minAmountOut ?? 0n)
            )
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
          const display = (amount: bigint) =>
            `${fromAtoms(amount, market.decimals)} ${market.symbol}`;
          if (payout < MIN_OPERATE_AMOUNT) {
            throw new SdpJupiterLendError(
              "INVALID_AMOUNT",
              `The minimum payout is ${display(MIN_OPERATE_AMOUNT)}.`
            );
          }
          if (payout > MAX_OPERATE_AMOUNT)
            throw new SdpJupiterLendError(
              "INVALID_AMOUNT",
              "This exceeds Jupiter Lend's withdrawal limit."
            );
          const estimatedPayout = estimate(shares);
          let message: string | undefined;
          if (withdrawableAssets < MIN_OPERATE_AMOUNT) {
            message = `Jupiter Lend can't pay out ${market.symbol} right now. Try again later.`;
          } else if (payout > withdrawableAssets) {
            const available = display(withdrawableAssets);
            message =
              estimatedPayout <= withdrawableAssets
                ? `Interest could push the payout above the available ${available}. Try a smaller amount.`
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
          // Only call a remainder large enough when it clears Jupiter's minimum
          // at the current price, the lowest it can redeem at.
          const minimumShares = ceilDiv(MIN_OPERATE_AMOUNT * PRICE_SCALE, lowestPrice);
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
              try {
                this.assertShareMint(market.derivedShare, market);
                const account = accounts[index];
                if (account === undefined)
                  throw new Error("Jupiter Lend share-account read was incomplete");
                const shareAtoms = this.shareBalance(account, market);
                assertActive();
                // A missing ATA is a confirmed zero. For full-shelf discovery that is
                // not a holding; an exact requested-vault read still returns the
                // truthful zero snapshot.
                if (shareAtoms === null || shareAtoms === 0n) {
                  if (input.providerReferences.length === 0) return [];
                  return [
                    {
                      providerReference: market.assetMint,
                      owner: owner.toBase58(),
                      cluster: "mainnet-beta",
                      shares: "0",
                      withdrawableShares: "0",
                      tokenValue: "0",
                      tokenMint: market.assetMint,
                      shareMint: market.shareMint,
                    },
                  ];
                }
                const { estimate, highestPayout, withdrawableShares } =
                  await this.withdrawalAccounting(connection, market);
                assertActive();
                const shares = fromAtoms(shareAtoms, market.decimals);
                // biome-ignore lint/complexity/useMathMinMax: Math.min rejects bigint operands.
                const available = shareAtoms < withdrawableShares ? shareAtoms : withdrawableShares;
                const immediatelyWithdrawable =
                  highestPayout(available) < MIN_OPERATE_AMOUNT ? 0n : available;
                const tokenValue = estimate(shareAtoms);
                return [
                  {
                    providerReference: market.assetMint,
                    owner: owner.toBase58(),
                    cluster: "mainnet-beta",
                    shares,
                    withdrawableShares: fromAtoms(immediatelyWithdrawable, market.decimals),
                    tokenValue: fromAtoms(tokenValue, market.decimals),
                    tokenMint: market.assetMint,
                    shareMint: market.shareMint,
                  },
                ];
              } catch (error) {
                if (error instanceof SdpJupiterLendError) throw error;
                throw new SdpJupiterLendError(
                  "VAULT_UNREADABLE",
                  `Could not read the Jupiter Lend ${market.symbol} position`,
                  { cause: error }
                );
              }
            })
          )
        ).flat();
      }
    );
  }
}
