import { readOwnerHoldings, toOwnerPositionsRead } from "@sdp/earn/owner-batch-read";
import { OndoEarnClient } from "@sdp/earn/providers/ondo/client";
import { buildSwapLegWithFloor, EarnSwapFloorError } from "@sdp/earn/swap-floor";
import type {
  EarnProvenRpcResolver,
  EarnRuntimeContext,
  EarnSwapLeg,
  EarnSwapPort,
  EarnVaultDepositInput,
  EarnVaultDepositQuote,
  EarnVaultDepositQuoteInput,
  EarnVaultDepositQuoteProvider,
  EarnVaultDirectProvider,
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
import { contextAwareRpcFetch, withOwnRpcReadScope } from "@sdp/rpc/read-context";
import { markRpcAttemptDeadline } from "@sdp/rpc/telemetry";
import { deriveAssociatedTokenAddress } from "@sdp/solana/address";
import {
  acceptTokenAmount,
  formatDecimalAmount,
  parseDecimalAmount,
  TokenAmountError,
  tokenAmountRefusalMessage,
} from "@sdp/solana/amount";
import { JUPITER_AGGREGATOR_PROGRAM_ID } from "@sdp/types/jupiter-swap-programs";
import { type OndoDeployment, ondoDeployment, ondoDepositMints } from "@sdp/types/ondo-programs";
import { CLUSTER_BY_SDP_ENVIRONMENT, type SolanaCluster } from "@sdp/types/well-known-tokens";
import { isAddress } from "@solana/kit";
import { SdpOndoError } from "./errors";
import type { OndoRuntime } from "./types";

/**
 * Ondo as an EXECUTING provider: the catalogue client plus the vault-direct,
 * vault-withdraw and both quote capabilities.
 *
 * ── The instrument, restated for this half ──────────────────────────────────
 * The "vault" is the open market. A deposit converts the strategy's deposit
 * token (USDC) into USDY with a Jupiter-routed ExactIn swap signed by the
 * owner; the position is the owner's USDY token balance; the exit is the
 * reverse swap. The exchange rate is the live market price, which is also why
 * both builders REQUIRE an explicit slippage floor and both quote capabilities
 * exist to derive one — a floor nobody chose is the appearance of protection,
 * not protection (Veda's rule, inherited).
 *
 * ── Where the trust boundary lives ──────────────────────────────────────────
 * Everything on-chain-executable comes through the injected `EarnSwapPort`;
 * the API's implementation admits Jupiter's instructions against the reviewed
 * contract in `services/earn/jupiter-swap.service.ts` (pinned programs, no
 * foreign signer, encoded amounts matching the request). This class treats a
 * returned leg as ADMITTED and adds only what it builds itself: the
 * compute-unit limit instruction below.
 *
 * USDY decimals are 6 (verified on-chain; the catalogue read refuses drift)
 * and USDC's are 6, so every decimal↔atom conversion here uses the same scale.
 */

/** Both sides of the pair carry 6 decimals; the catalogue read enforces USDY's. */
const TOKEN_DECIMALS = 6;
const MAX_TOKEN_ATOMS = (1n << 64n) - 1n;
// biome-ignore lint/security/noSecrets: public SPL token program address.
const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
// biome-ignore lint/security/noSecrets: public on-chain program id, not a secret.
const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/**
 * Static compute-unit ceiling for a swap plan.
 *
 * A Jupiter route routinely exceeds Solana's default per-transaction budget,
 * so the plan carries its own SetComputeUnitLimit as the first instruction.
 * Static rather than probe-derived (the API's swap-funded path simulates at
 * the maximum and rebuilds) because this builder has no simulation seam; the
 * value covers the routes the pair actually takes with wide margin while
 * staying under the 1.4M cap, and the execution layer's pre-sign simulation
 * still catches a route that needs more. Locally constructed, never taken from
 * the wire — same rule as `computeUnitLimitInstruction` in the API's swap
 * service, which this deliberately mirrors.
 */
export const ONDO_SWAP_COMPUTE_UNIT_LIMIT = 800_000;

function computeUnitLimitInstruction(units: number): EarnVaultInstruction {
  const data = new Uint8Array(5);
  data[0] = 2; // SetComputeUnitLimit discriminator
  new DataView(data.buffer).setUint32(1, units, true);
  return {
    programAddress: COMPUTE_BUDGET_PROGRAM_ID,
    accounts: [],
    data: Buffer.from(data).toString("base64"),
  };
}

/** One reference deep: the position read never fans out unbounded. */
const RPC_READ_TIMEOUT_MS = 30_000;
const OWNER_QUOTE_CONCURRENCY = 8;
const OWNER_QUOTE_BUDGET_MS = 8_000;

interface OndoClusterConfig {
  cluster: SolanaCluster;
  deployment: OndoDeployment;
  /** The single deposit mint SDP fronts on this cluster (USDC). */
  depositMint: string;
}

/**
 * Deployment + deposit mint for one cluster, or a typed refusal.
 *
 * The deposit mint comes from the same predicate the catalogue admits rows
 * with (`ondoDepositMints`), so the asset the shelf names and the asset a swap
 * spends cannot drift. More than one match is REFUSED, not first-picked —
 * widening `ONDO_DEPOSIT_TOKEN_SYMBOLS` means carrying a mint on the provider
 * contract first (Veda's rule).
 */
export function ondoClusterConfig(cluster: SolanaCluster): OndoClusterConfig {
  const deployment = ondoDeployment(cluster);
  if (!deployment) {
    throw new SdpOndoError(
      "DEPLOYMENT_NOT_CONFIGURED",
      `Ondo has no ${cluster} deployment: USDY exists on mainnet-beta only.`
    );
  }
  const mints = ondoDepositMints(cluster);
  if (mints.length !== 1 || !mints[0]) {
    throw new SdpOndoError(
      "DEPLOYMENT_NOT_CONFIGURED",
      `Ondo expects exactly one deposit mint on ${cluster} and found ${mints.length}; ` +
        "a swap must never pick an asset silently."
    );
  }
  return { cluster, deployment, depositMint: mints[0] };
}

/** Canonical decimal amount at the pair's scale, or a typed refusal. */
function canonicalAmount(value: string, label: string): { text: string; atoms: bigint } {
  try {
    const { baseUnits, canonical } = acceptTokenAmount(value, TOKEN_DECIMALS, { positive: true });
    return { text: canonical, atoms: baseUnits };
  } catch (error) {
    if (!(error instanceof TokenAmountError)) throw error;
    throw new SdpOndoError(
      "INVALID_AMOUNT",
      tokenAmountRefusalMessage(label, error.reason, TOKEN_DECIMALS)
    );
  }
}

interface OndoTokenAccount {
  address: string;
  atoms: bigint;
  frozen: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export class OndoVaultDirectClient
  extends OndoEarnClient
  implements
    EarnVaultDirectProvider,
    EarnVaultOwnerBatchProvider,
    EarnVaultDepositQuoteProvider,
    EarnVaultWithdrawProvider,
    EarnVaultWithdrawQuoteProvider
{
  readonly ownerBatchCoverage = "associated_account_only";
  /**
   * Injected seams, same construction shape as the Kamino/Veda clients: the
   * API resolves and genesis-proves the per-request RPC endpoint, bounds every
   * operation with its vault deadline, and supplies the admitted swap builder
   * (see `EarnSwapPort`). Nothing here reads `ctx.env` directly.
   */
  constructor(
    private readonly resolveProvenRpcUrl: EarnProvenRpcResolver,
    private readonly runOperation: EarnVaultOperationRunner,
    /**
     * Resolved per request like the RPC endpoint: the port's implementation
     * reads platform credentials (the Jupiter swap key) from the request's
     * environment, which this package never sees directly.
     */
    private readonly resolveSwapPort: (ctx: EarnRuntimeContext) => EarnSwapPort
  ) {
    super();
  }

  private async runtime(ctx: EarnRuntimeContext): Promise<{
    runtime: OndoRuntime;
    config: OndoClusterConfig;
  }> {
    const cluster = CLUSTER_BY_SDP_ENVIRONMENT[ctx.environment];
    // Resolved BEFORE the endpoint: an unconfigured deployment is a fact about
    // SDP, and reporting it should not depend on an RPC being reachable.
    const config = ondoClusterConfig(cluster);
    const rpcUrl = await this.resolveProvenRpcUrl(ctx, cluster);
    if (!rpcUrl.trim()) {
      throw new SdpOndoError(
        "POSITION_UNREADABLE",
        `No Solana RPC endpoint configured for ${cluster}; Ondo cannot build or read.`
      );
    }
    return { runtime: { cluster, rpcUrl }, config };
  }

  /** Every chain capability enters through this proof-then-deadline boundary. */
  private async withRuntime<T>(
    ctx: EarnRuntimeContext,
    label: string,
    operation: (
      runtime: OndoRuntime,
      config: OndoClusterConfig,
      assertActive: () => void
    ) => Promise<T>
  ): Promise<T> {
    return this.runOperation(label, async (assertActive) => {
      const { runtime, config } = await this.runtime(ctx);
      assertActive();
      return operation(runtime, config, assertActive);
    });
  }

  /** The one instrument this client may build against, or a typed refusal. */
  private assertKnownReference(config: OndoClusterConfig, providerReference: string): void {
    if (providerReference !== config.deployment.usdyMint) {
      throw new SdpOndoError(
        "UNSUPPORTED_VAULT",
        `Ondo does not front ${providerReference} on ${config.cluster}; ` +
          "the only strategy is the USDY instrument itself."
      );
    }
  }

  /**
   * See `EarnVaultDirectProvider.sponsoredPrograms`. The truthful emission set
   * for a cluster with a deployment is the compute-budget program (built
   * locally), the associated-token program (the leg's idempotent ATA creates)
   * and Jupiter's aggregator; an undeployed cluster emits nothing so it
   * declares nothing (Veda's rule). In practice nothing here is ever
   * sponsored — Earn sponsorship is devnet-gated and Ondo is mainnet-only —
   * so this is a declaration kept honest for the allowlist assertions, not a
   * request to allowlist Jupiter for the paymaster.
   */
  sponsoredPrograms(cluster: SolanaCluster): readonly string[] {
    if (!ondoDeployment(cluster)) return [];
    return [COMPUTE_BUDGET_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, JUPITER_AGGREGATOR_PROGRAM_ID];
  }

  /**
   * The live quote a deposit floor derives from (`supportsVaultDepositQuote`):
   * what the market pays for `amount` USDC right now, in USDY. A READ; a pair
   * Jupiter cannot route right now surfaces as the swap port's `SWAP_REFUSED`
   * rather than as blocking issues, because there is no vault to report a
   * pause in its own words.
   */
  async quoteVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositQuoteInput
  ): Promise<EarnVaultDepositQuote> {
    const amount = canonicalAmount(input.amount, "Deposit amount");
    const swapPort = this.resolveSwapPort(ctx);
    return this.withRuntime(ctx, "Quoting the Ondo deposit swap", async (runtime, config) => {
      this.assertKnownReference(config, input.providerReference);
      const quote = await swapPort.quoteSwap({
        cluster: runtime.cluster,
        inputMint: config.depositMint,
        outputMint: config.deployment.usdyMint,
        amount: amount.text,
      });
      return {
        sharesOut: quote.outAmount,
        shareDecimals: TOKEN_DECIMALS,
        blockingIssues: [],
      };
    });
  }

  /** The exit twin: what redeeming `shares` USDY pays right now, in USDC. */
  async quoteVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawQuoteInput
  ): Promise<EarnVaultWithdrawQuote> {
    const shares = canonicalAmount(input.shares, "Share amount");
    const swapPort = this.resolveSwapPort(ctx);
    return this.withRuntime(ctx, "Quoting the Ondo withdrawal swap", async (runtime, config) => {
      this.assertKnownReference(config, input.providerReference);
      const quote = await swapPort.quoteSwap({
        cluster: runtime.cluster,
        inputMint: config.deployment.usdyMint,
        outputMint: config.depositMint,
        amount: shares.text,
      });
      return {
        assetsOut: quote.outAmount,
        assetDecimals: TOKEN_DECIMALS,
        blockingIssues: [],
      };
    });
  }

  async buildVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositInput
  ): Promise<EarnVaultTransactionPlan> {
    // Refused rather than defaulted, Veda's rule: a market swap without a
    // floor is not protection, and SDP will not choose one on the caller's
    // behalf. The API derives it from `quoteVaultDeposit`.
    if (input.minSharesOut === undefined) {
      throw new SdpOndoError(
        "INVALID_AMOUNT",
        "Ondo deposits require minSharesOut: the deposit is a market swap and SDP will not " +
          "choose a slippage floor on the caller's behalf."
      );
    }
    // Jupiter's ATA creates charge the taker; a foreign rent payer cannot be
    // honoured, and pretending otherwise would mis-attribute rent the exit
    // later refunds. Sponsorship never applies to this provider today (see
    // `sponsoredPrograms`), so this only fires on a misconfigured caller.
    if (input.rentPayer !== undefined && input.rentPayer !== input.owner) {
      throw new SdpOndoError(
        "DEPOSIT_REFUSED",
        "Ondo deposits cannot charge account rent to a sponsor: the swap route's account " +
          "creations are funded by the owner."
      );
    }

    const amount = canonicalAmount(input.amount, "Deposit amount");
    const minShares = canonicalAmount(input.minSharesOut, "minSharesOut");
    const swapPort = this.resolveSwapPort(ctx);

    return this.withRuntime(
      ctx,
      "Building the Ondo deposit swap",
      async (runtime, config, assertActive) => {
        this.assertKnownReference(config, input.providerReference);
        const leg = await this.buildLegWithFloor({
          swapPort,
          runtime,
          inputMint: config.depositMint,
          outputMint: config.deployment.usdyMint,
          amount: amount,
          floor: minShares,
          owner: input.owner,
          direction: "deposit",
          assertActive,
        });

        // Only the builder, which read the chain, can say whether this deposit
        // creates the owner's USDY account and therefore pays its rent.
        const hadShareAccount = await this.ownerHoldsTokenAccount(
          runtime,
          input.owner,
          config.deployment.usdyMint
        );

        return {
          cluster: runtime.cluster,
          instructions: [
            computeUnitLimitInstruction(ONDO_SWAP_COMPUTE_UNIT_LIMIT),
            ...leg.instructions,
          ],
          lookupTables: [...leg.lookupTableAddresses],
          assetIdentity: {
            depositTokenMint: config.depositMint,
            shareMint: config.deployment.usdyMint,
          },
          // `minSharesOut` is the floor the caller approved; the instructions
          // encode the route's own threshold, which `buildLegWithFloor` proved
          // is AT OR ABOVE it. Reporting the approved floor keeps the ledger
          // claim conservative (the chain guarantees at least this much) and
          // exact against the policy check.
          accepted: { amount: amount.text, minSharesOut: minShares.text },
          createsShareAccount: !hadShareAccount,
        };
      }
    );
  }

  /**
   * The exit: swap the position's USDY back to USDC, one transaction.
   * `minAmountOut` is refused-if-absent for the same reason `minSharesOut` is
   * on the deposit — on the way out the floor is the caller's money.
   * `rentRefundTo` is accepted and unused: this exit closes no account, so
   * there is no rent to give back (the USDY ATA stays, ready for re-entry).
   */
  async buildVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawInput
  ): Promise<EarnVaultTransactionPlan> {
    if (input.minAmountOut === undefined) {
      throw new SdpOndoError(
        "INVALID_AMOUNT",
        "Ondo withdrawals require minAmountOut: the exit is a market swap and SDP will not " +
          "choose a slippage floor on the caller's behalf."
      );
    }
    if (input.rentPayer !== undefined && input.rentPayer !== input.owner) {
      throw new SdpOndoError(
        "WITHDRAW_REFUSED",
        "Ondo withdrawals cannot charge account rent to a sponsor: the swap route's account " +
          "creations are funded by the owner."
      );
    }

    const shares = canonicalAmount(input.shares, "Share amount");
    const minOut = canonicalAmount(input.minAmountOut, "minAmountOut");
    const swapPort = this.resolveSwapPort(ctx);

    return this.withRuntime(
      ctx,
      "Building the Ondo withdrawal swap",
      async (runtime, config, assertActive) => {
        this.assertKnownReference(config, input.providerReference);
        const leg = await this.buildLegWithFloor({
          swapPort,
          runtime,
          inputMint: config.deployment.usdyMint,
          outputMint: config.depositMint,
          amount: shares,
          floor: minOut,
          owner: input.owner,
          direction: "withdrawal",
          assertActive,
        });

        return {
          cluster: runtime.cluster,
          instructions: [
            computeUnitLimitInstruction(ONDO_SWAP_COMPUTE_UNIT_LIMIT),
            ...leg.instructions,
          ],
          lookupTables: [...leg.lookupTableAddresses],
          assetIdentity: {
            depositTokenMint: config.depositMint,
            shareMint: config.deployment.usdyMint,
          },
          // Same conservative claim as the deposit: the route's encoded
          // threshold was proven at or above this floor.
          accepted: { shares: shares.text, minAmountOut: minOut.text },
        };
      }
    );
  }

  /**
   * Build the swap leg and PROVE the route's guaranteed output covers the
   * caller's floor.
   *
   * Jupiter encodes a quote plus a tolerance, not an arbitrary floor, so the
   * tolerance is derived from a live quote such that the resulting threshold
   * sits at or above the requested floor: `bps = ⌊(quote − floor)/quote·10⁴⌋`
   * rounds the tolerance DOWN, which rounds the threshold UP. The built leg's
   * own threshold is then checked outright (its quote is fresher than ours),
   * with one tighter retry before refusing — a market genuinely below the
   * floor must refuse rather than build a transaction that will fail on chain.
   */
  private async buildLegWithFloor(args: {
    swapPort: EarnSwapPort;
    runtime: OndoRuntime;
    inputMint: string;
    outputMint: string;
    amount: { text: string; atoms: bigint };
    floor: { text: string; atoms: bigint };
    owner: string;
    direction: "deposit" | "withdrawal";
    assertActive: () => void;
  }): Promise<EarnSwapLeg> {
    const refusalCode = args.direction === "deposit" ? "DEPOSIT_REFUSED" : "WITHDRAW_REFUSED";
    const quote = await args.swapPort.quoteSwap({
      cluster: args.runtime.cluster,
      inputMint: args.inputMint,
      outputMint: args.outputMint,
      amount: args.amount.text,
    });
    const quoteAtoms = parseDecimalAmount(quote.outAmount, TOKEN_DECIMALS);
    try {
      return await buildSwapLegWithFloor({
        quote: { text: quote.outAmount, atoms: quoteAtoms },
        minimumOutput: args.floor.atoms,
        assertActive: args.assertActive,
        build: async (slippageBps) => {
          const leg = await args.swapPort.buildSwapLeg({
            cluster: args.runtime.cluster,
            inputMint: args.inputMint,
            outputMint: args.outputMint,
            amount: args.amount.text,
            owner: args.owner,
            slippageBps,
          });
          return {
            value: leg,
            minimumOutput: {
              text: leg.minOutAmount,
              atoms: parseDecimalAmount(leg.minOutAmount, TOKEN_DECIMALS),
            },
          };
        },
      });
    } catch (cause) {
      if (!(cause instanceof EarnSwapFloorError)) throw cause;
      throw new SdpOndoError(
        refusalCode,
        cause.stage === "quote"
          ? `The market pays ${quote.outAmount} right now, below the requested floor of ` +
              `${args.floor.text}; re-quote and choose a floor the market can meet.`
          : `The route's guaranteed output ${cause.availableAmount} is below the requested floor ` +
              `${args.floor.text} even with zero tolerance; the market moved — re-quote.`
      );
    }
  }

  /**
   * Live positions: the owner's USDY balance, read from chain per call and
   * never persisted. Balances are summed from the exact raw `amount` integer
   * strings — never `uiAmount`, which is a JSON number and lossy above 2^53
   * base units (the same rule the Kamino read follows).
   *
   * An empty reference list means the configured shelf, which for Ondo is the
   * single USDY instrument. The valuation is allowed to fail INDEPENDENTLY of
   * the balance read: a quote outage makes the VALUE unknown, not the HOLDING.
   */
  async readVaultPositions(
    ctx: EarnRuntimeContext,
    input: EarnVaultPositionInput
  ): Promise<EarnVaultPositionSnapshot[]> {
    const swapPort = this.resolveSwapPort(ctx);
    return this.withRuntime(
      ctx,
      "Reading Ondo positions",
      async (runtime, config, assertActive) => {
        const readAllHoldings = input.providerReferences.length === 0;
        const references = readAllHoldings
          ? [config.deployment.usdyMint]
          : input.providerReferences;

        const snapshots: EarnVaultPositionSnapshot[] = [];
        for (const reference of references) {
          assertActive();
          this.assertKnownReference(config, reference);
          const accounts = await this.tokenAccounts(runtime, input.owner, reference);
          const associatedAddress = await deriveAssociatedTokenAddress(
            input.owner,
            reference,
            TOKEN_PROGRAM_ID
          );
          const atoms = accounts.reduce((total, account) => total + account.atoms, 0n);
          if (atoms > MAX_TOKEN_ATOMS) {
            throw new SdpOndoError(
              "POSITION_UNREADABLE",
              "The USDY balance exceeds the SPL token supply range"
            );
          }
          const spendable = accounts.find(
            (account) => account.address === associatedAddress && !account.frozen
          );
          if (readAllHoldings && atoms === 0n) continue;
          snapshots.push(
            await ondoPositionSnapshot(swapPort, runtime, config, {
              owner: input.owner,
              reference,
              atoms,
              withdrawableAtoms: spendable?.atoms ?? 0n,
            })
          );
        }
        return snapshots;
      }
    );
  }

  async readVaultPositionsForOwners(
    ctx: EarnRuntimeContext,
    input: EarnVaultOwnerPositionsInput
  ): Promise<EarnVaultOwnerPositionsRead> {
    if (input.holdings.length === 0) return { snapshots: [], failures: [] };
    const swapPort = this.resolveSwapPort(ctx);
    const queued = boundedConcurrency(OWNER_QUOTE_CONCURRENCY);
    return this.withRuntime(
      ctx,
      "Reading Ondo positions",
      async (runtime, config, assertActive) => {
        const quoteBudget = AbortSignal.timeout(OWNER_QUOTE_BUDGET_MS);
        const quoteSwap: EarnSwapPort["quoteSwap"] = (request) =>
          queued(() => {
            assertActive();
            quoteBudget.throwIfAborted();
            return untilAborted(swapPort.quoteSwap(request), quoteBudget);
          });
        const results = await readOwnerHoldings({
          holdings: input.holdings,
          assertActive,
          isolate: withOwnRpcReadScope,
          derive: async ({ owner, providerReference }) => {
            this.assertKnownReference(config, providerReference);
            const shareAccount = await deriveAssociatedTokenAddress(
              owner,
              providerReference,
              TOKEN_PROGRAM_ID
            );
            return { owner, providerReference, shareAccount, accounts: [shareAccount] };
          },
          fetch: (accounts) => this.accountsByAddress(runtime, accounts),
          read: (holding, batch) => {
            const account = associatedShareAccount(
              batch,
              holding.shareAccount,
              holding.owner,
              holding.providerReference
            );
            return ondoPositionSnapshot({ quoteSwap }, runtime, config, {
              owner: holding.owner,
              reference: holding.providerReference,
              atoms: account?.atoms ?? 0n,
              withdrawableAtoms: account && !account.frozen ? account.atoms : 0n,
            });
          },
        });
        return toOwnerPositionsRead(
          input.holdings,
          results,
          (snapshot) => snapshot,
          (cause) =>
            new SdpOndoError(
              "POSITION_UNREADABLE",
              `Ondo could not read any of ${input.holdings.length} requested positions.`,
              { cause }
            )
        );
      }
    );
  }

  private async ownerHoldsTokenAccount(
    runtime: OndoRuntime,
    owner: string,
    mint: string
  ): Promise<boolean> {
    const accounts = await this.tokenAccounts(runtime, owner, mint);
    const associatedAddress = await deriveAssociatedTokenAddress(owner, mint, TOKEN_PROGRAM_ID);
    return accounts.some((account) => account.address === associatedAddress);
  }

  private async tokenAccounts(
    runtime: OndoRuntime,
    owner: string,
    mint: string
  ): Promise<OndoTokenAccount[]> {
    const values = await rpcValues(runtime, "getTokenAccountsByOwner", [
      owner,
      { mint },
      { encoding: "jsonParsed", commitment: "confirmed" },
    ]);
    const seen = new Set<string>();
    return values.map((value: unknown) => {
      const entry = record(value);
      const account = ondoTokenAccount(entry?.pubkey, record(entry?.account), owner, mint);
      if (seen.has(account.address)) throw invalidTokenAccount(mint);
      seen.add(account.address);
      return account;
    });
  }

  private async accountsByAddress(
    runtime: OndoRuntime,
    addresses: readonly string[]
  ): Promise<Map<string, Record<string, unknown> | null>> {
    const values = await rpcValues(runtime, "getMultipleAccounts", [
      addresses,
      { encoding: "jsonParsed", commitment: "confirmed" },
    ]);
    if (values.length !== addresses.length) {
      throw new SdpOndoError(
        "POSITION_UNREADABLE",
        "The Solana RPC returned the wrong number of token accounts"
      );
    }
    return new Map(
      addresses.map((accountAddress, index) => {
        const value = values[index];
        const account = value === null ? null : record(value);
        if (account === undefined) {
          throw new SdpOndoError(
            "POSITION_UNREADABLE",
            "The Solana RPC returned unreadable token accounts"
          );
        }
        return [accountAddress, account];
      })
    );
  }
}

function boundedConcurrency(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (active < limit) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

function untilAborted<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([
    task,
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  ]);
}

async function rpcValues(
  runtime: OndoRuntime,
  method: "getTokenAccountsByOwner" | "getMultipleAccounts",
  params: unknown[]
): Promise<unknown[]> {
  let response: Response;
  try {
    response = await contextAwareRpcFetch(runtime.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: markRpcAttemptDeadline(AbortSignal.timeout(RPC_READ_TIMEOUT_MS)),
    });
  } catch (cause) {
    throw new SdpOndoError("POSITION_UNREADABLE", "The Solana RPC read failed", { cause });
  }
  if (!response.ok) {
    throw new SdpOndoError(
      "POSITION_UNREADABLE",
      `The Solana RPC answered HTTP ${response.status} reading token accounts`
    );
  }
  let body: Record<string, unknown> | undefined;
  try {
    body = record(await response.json());
  } catch (cause) {
    throw new SdpOndoError(
      "POSITION_UNREADABLE",
      "The Solana RPC returned unreadable token accounts",
      { cause }
    );
  }
  const values = record(body?.result)?.value;
  if (body?.error || !Array.isArray(values)) {
    throw new SdpOndoError(
      "POSITION_UNREADABLE",
      "The Solana RPC returned an error reading token accounts"
    );
  }
  return values;
}

function invalidTokenAccount(mint: string): SdpOndoError {
  return new SdpOndoError(
    "POSITION_UNREADABLE",
    `The Solana RPC returned an invalid token account for ${mint}; refusing a partial position`
  );
}

function ondoTokenAccount(
  accountAddress: unknown,
  account: Record<string, unknown> | undefined,
  owner: string,
  mint: string
): OndoTokenAccount {
  const parsed = record(record(account?.data)?.parsed);
  const info = record(parsed?.info);
  const amount = record(info?.tokenAmount);
  const raw = amount?.amount;
  if (
    typeof accountAddress !== "string" ||
    !isAddress(accountAddress) ||
    account?.owner !== TOKEN_PROGRAM_ID ||
    parsed?.type !== "account" ||
    info?.owner !== owner ||
    info?.mint !== mint ||
    amount?.decimals !== TOKEN_DECIMALS ||
    (info?.state !== "initialized" && info?.state !== "frozen") ||
    typeof raw !== "string" ||
    !/^\d{1,20}$/.test(raw) ||
    BigInt(raw) > MAX_TOKEN_ATOMS
  ) {
    throw invalidTokenAccount(mint);
  }
  return { address: accountAddress, atoms: BigInt(raw), frozen: info.state === "frozen" };
}

function associatedShareAccount(
  batch: ReadonlyMap<string, Record<string, unknown> | null>,
  accountAddress: string,
  owner: string,
  mint: string
): OndoTokenAccount | undefined {
  const account = batch.get(accountAddress);
  if (account === undefined) {
    throw new SdpOndoError(
      "POSITION_UNREADABLE",
      "The Solana RPC did not return the associated token account"
    );
  }
  if (account === null) return undefined;
  if (typeof account.owner !== "string") throw invalidTokenAccount(mint);
  if (account.owner !== TOKEN_PROGRAM_ID) return undefined;
  const tokenOwner = record(record(record(account.data)?.parsed)?.info)?.owner;
  if (typeof tokenOwner !== "string" || !isAddress(tokenOwner)) throw invalidTokenAccount(mint);
  const token = ondoTokenAccount(accountAddress, account, tokenOwner, mint);
  return tokenOwner === owner ? token : undefined;
}

async function ondoPositionSnapshot(
  swapPort: Pick<EarnSwapPort, "quoteSwap">,
  runtime: OndoRuntime,
  config: OndoClusterConfig,
  position: { owner: string; reference: string; atoms: bigint; withdrawableAtoms: bigint }
): Promise<EarnVaultPositionSnapshot> {
  const withdrawableShares = formatDecimalAmount(position.withdrawableAtoms, TOKEN_DECIMALS);
  const shares = formatDecimalAmount(position.atoms, TOKEN_DECIMALS);

  let tokenValue: string | undefined;
  if (position.atoms > 0n) {
    try {
      const quote = await swapPort.quoteSwap({
        cluster: runtime.cluster,
        inputMint: config.deployment.usdyMint,
        outputMint: config.depositMint,
        amount: shares,
      });
      tokenValue = quote.outAmount;
    } catch {
      // Valuation unavailable; the holding is still the truth.
      tokenValue = undefined;
    }
  } else {
    tokenValue = "0";
  }

  const snapshot: EarnVaultPositionSnapshot = {
    providerReference: position.reference,
    owner: position.owner,
    cluster: runtime.cluster,
    shares,
    // Jupiter spends only the initialized owner ATA; issuer-frozen and
    // auxiliary token accounts remain holdings, not executable exits.
    withdrawableShares,
    tokenMint: config.depositMint,
    shareMint: config.deployment.usdyMint,
  };
  if (tokenValue !== undefined) snapshot.tokenValue = tokenValue;
  return snapshot;
}
