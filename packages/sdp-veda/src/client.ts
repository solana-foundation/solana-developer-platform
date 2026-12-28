import { toOwnerPositionsRead } from "@sdp/earn/owner-batch-read";
import { VedaEarnClient } from "@sdp/earn/providers/veda/client";
import type {
  EarnProvenRpcResolver,
  EarnRuntimeContext,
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
  EarnVaultQueuedWithdrawalCancelInput,
  EarnVaultQueuedWithdrawalCancelPlan,
  EarnVaultQueuedWithdrawalLifecycleEvent,
  EarnVaultQueuedWithdrawalLifecycleInput,
  EarnVaultQueuedWithdrawalLifecycleResult,
  EarnVaultQueuedWithdrawalQuote,
  EarnVaultQueuedWithdrawalQuoteInput,
  EarnVaultQueuedWithdrawalReceipt,
  EarnVaultQueuedWithdrawalRequest,
  EarnVaultQueuedWithdrawalRequestInput,
  EarnVaultQueuedWithdrawalRequestInputByAddress,
  EarnVaultQueuedWithdrawalRequestLookup,
  EarnVaultQueuedWithdrawalRequestPlan,
  EarnVaultQueuedWithdrawalRequestsInput,
  EarnVaultQueuedWithdrawProvider,
  EarnVaultTransactionPlan,
  EarnVaultWithdrawalOptions,
  EarnVaultWithdrawalOptionsInput,
  EarnVaultWithdrawInput,
  EarnVaultWithdrawProvider,
  EarnVaultWithdrawQuote,
  EarnVaultWithdrawQuoteInput,
  EarnVaultWithdrawQuoteProvider,
} from "@sdp/earn/types";
import { vedaDeployment } from "@sdp/types/veda-programs";
import { CLUSTER_BY_SDP_ENVIRONMENT, type SolanaCluster } from "@sdp/types/well-known-tokens";
import { address, isAddress } from "@solana/kit";
import { SdpVedaError } from "./errors";
import {
  toClusterConfig,
  type VedaClusterConfig,
  vedaClusterConfig,
  vedaProgramAllowlist,
} from "./programs";
import { withVedaOperationReads } from "./rpc";
import {
  buildVedaDepositPlan,
  buildVedaQueuedWithdrawalCancelPlan,
  buildVedaQueuedWithdrawalRequestPlan,
  buildVedaWithdrawPlan,
  parseVedaWithdrawalLifecycleEvents,
  previewVedaDeposit,
  previewVedaQueuedWithdrawal,
  previewVedaWithdraw,
  readVedaPosition,
  readVedaPositionsForOwners,
  readVedaQueuedWithdrawalRequest,
  readVedaQueuedWithdrawalRequests,
  readVedaWithdrawalOptions,
} from "./sdk";
import type {
  VedaInstructionPlan,
  VedaPosition,
  VedaQueuedWithdrawalRequest,
  VedaQueuedWithdrawalRequestPlan,
  VedaRuntime,
  VedaWithdrawalLifecycleEvent,
} from "./types";

/** One position page may fan out over several vaults; never fan out unbounded. */
export const VEDA_POSITION_READ_CONCURRENCY = 4;

async function mapSettledWithConcurrency<T, U>(
  items: readonly T[],
  concurrency: number,
  assertActive: () => void,
  mapper: (item: T) => Promise<U>
): Promise<Array<PromiseSettledResult<U>>> {
  const results = new Array<PromiseSettledResult<U>>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        // A timed-out aggregate read cannot cancel an in-flight SDK request,
        // but it must never dequeue another vault after the budget expires.
        assertActive();
        const index = nextIndex;
        nextIndex += 1;
        try {
          results[index] = { status: "fulfilled", value: await mapper(items[index] as T) };
        } catch (reason) {
          results[index] = { status: "rejected", reason };
        }
      }
    })
  );

  return results;
}

/** Convert the kit-native plan to the dependency-free Earn wire contract. */
export function toEarnVaultTransactionPlan(plan: VedaInstructionPlan): EarnVaultTransactionPlan {
  return {
    cluster: plan.cluster,
    instructions: plan.instructions.map(
      (instruction): EarnVaultInstruction => ({
        programAddress: String(instruction.programAddress),
        accounts: (instruction.accounts ?? []).map((account) => ({
          address: String(account.address),
          role: Number(account.role),
        })),
        // Base64 keeps the contract JSON-safe: a plan may cross a queue or a
        // log before it is compiled, and a Uint8Array does not survive that.
        data: Buffer.from(instruction.data ?? new Uint8Array()).toString("base64"),
      })
    ),
    lookupTables: plan.lookupTables.map(String),
    assetIdentity: {
      depositTokenMint: String(plan.assetIdentity.depositTokenMint),
      shareMint: String(plan.assetIdentity.shareMint),
    },
    // The mint-scale amounts the instructions actually encode. The API ledgers
    // this shape; dropping it reintroduces raw-request drift.
    accepted: { ...plan.accepted },
    // Builder truth about whether rent is charged; the API records who funded
    // it so an exit can refund the right party.
    ...(plan.createsShareAccount === undefined
      ? {}
      : { createsShareAccount: plan.createsShareAccount }),
  };
}

/** Serialize a queue request without losing its deterministic on-chain identity. */
export function toEarnVaultQueuedWithdrawalRequestPlan(
  plan: VedaQueuedWithdrawalRequestPlan
): EarnVaultQueuedWithdrawalRequestPlan {
  return {
    ...toEarnVaultTransactionPlan(plan),
    requestAddress: String(plan.requestAddress),
    expectedRequest: {
      assetMint: String(plan.expectedRequest.assetMint),
      shares: plan.expectedRequest.shares,
      assets: plan.expectedRequest.assets,
      discountBps: plan.expectedRequest.discountBps,
      maturityTimestamp: plan.expectedRequest.maturityTimestamp,
      deadlineTimestamp: plan.expectedRequest.deadlineTimestamp,
    },
  };
}

function toEarnQueuedWithdrawalRequest(
  request: VedaQueuedWithdrawalRequest
): EarnVaultQueuedWithdrawalRequest {
  return {
    requestAddress: String(request.requestAddress),
    providerReference: String(request.vault),
    owner: String(request.owner),
    nonce: request.nonce,
    assetMint: String(request.assetMint),
    shares: request.shares,
    assets: request.assets,
    creationTimestamp: request.creationTimestamp,
    maturityTimestamp: request.maturityTimestamp,
    deadlineTimestamp: request.deadlineTimestamp,
    status: request.status,
  };
}

/** Keep Veda's branded addresses and provider-only event fields behind the adapter. */
function toEarnQueuedWithdrawalLifecycleEvent(
  event: VedaWithdrawalLifecycleEvent
): EarnVaultQueuedWithdrawalLifecycleEvent {
  const identity = {
    requestAddress: String(event.requestAddress),
    owner: String(event.owner),
    assetMint: String(event.assetMint),
    nonce: event.nonce,
  };
  switch (event.kind) {
    case "withdrawalRequested":
      return {
        kind: event.kind,
        ...identity,
        shares: event.shares,
        assets: event.assets,
        creationTimestamp: event.creationTimestamp,
        maturityTimestamp: event.maturityTimestamp,
        deadlineTimestamp: event.deadlineTimestamp,
      };
    case "withdrawalCancelled":
      return {
        kind: event.kind,
        ...identity,
        sharesReturned: event.sharesReturned,
        cancelledAt: event.cancelledAt,
      };
    case "withdrawalFulfilled":
      return {
        kind: event.kind,
        ...identity,
        sharesBurned: event.sharesBurned,
        assetsPaid: event.assetsPaid,
        fulfilledAt: event.fulfilledAt,
      };
  }
}

/**
 * Veda as an EXECUTING provider: the catalogue client plus the vault-direct
 * capability.
 *
 * Lives here rather than in `@sdp/earn` so that package keeps its single
 * `@sdp/types` dependency — its hourly catalogue cron runs in both environments
 * and must never load `@vedatech/svm-sdk`. The arrow points inward:
 * `@sdp/veda` depends on `@sdp/earn`, never the reverse.
 *
 * Registered by the API's execution registry, which prefers this class over the
 * catalogue-only `VedaEarnClient` when a route needs to move money. Callers
 * still discover the capability with `supportsVaultDirect`, never a provider-id
 * check.
 *
 * Money OUT has two independent capabilities. `buildVaultWithdrawal` is the
 * one-transaction instant exit. `EarnVaultQueuedWithdrawProvider` covers the
 * request/solver/cancel lifecycle and exposes provider truth separately from
 * pre-execution previews. SDP reports both routes and never silently chooses
 * one when the caller requested the other.
 */
export class VedaVaultDirectClient
  extends VedaEarnClient
  implements
    EarnVaultDirectProvider,
    EarnVaultDepositQuoteProvider,
    EarnVaultOwnerBatchProvider,
    EarnVaultQueuedWithdrawProvider,
    EarnVaultWithdrawProvider,
    EarnVaultWithdrawQuoteProvider
{
  readonly ownerBatchCoverage = "complete";
  /**
   * Where a PROVEN RPC endpoint comes from and how its operation is bounded.
   *
   * Injected rather than read from `ctx.env.SOLANA_RPC_URL`, because that
   * variable is PROCESS-level while the cluster is PER-REQUEST: one API process
   * serves both SDP environments, so a sandbox request inside a production
   * deployment would otherwise reach a MAINNET url. The API proves the resolved
   * URL's genesis before returning it. Keeping that resolver inside the client
   * makes proof a class invariant for deposits, positions and any future chain
   * capability, rather than something each route has to remember — and for Veda
   * it is load-bearing twice over, since its deployments may share addresses
   * across clusters.
   */
  constructor(
    private readonly resolveProvenRpcUrl: EarnProvenRpcResolver,
    private readonly runOperation: EarnVaultOperationRunner
  ) {
    super();
  }

  private async runtime(ctx: EarnRuntimeContext): Promise<{
    runtime: VedaRuntime;
    config: VedaClusterConfig;
  }> {
    const cluster = CLUSTER_BY_SDP_ENVIRONMENT[ctx.environment];
    // Resolved BEFORE the endpoint: an unconfigured deployment is a fact about
    // SDP, and reporting it should not depend on an RPC being reachable.
    const config = vedaClusterConfig(cluster);
    const rpcUrl = await this.resolveProvenRpcUrl(ctx, cluster);
    if (!rpcUrl.trim()) {
      throw new SdpVedaError(
        "VAULT_UNREADABLE",
        `No Solana RPC endpoint configured for ${cluster}; Veda cannot build a transaction.`
      );
    }
    return { runtime: { cluster, rpcUrl }, config };
  }

  /**
   * Every chain capability enters through this proof-then-deadline boundary,
   * and each attempt reads each account once (`withVedaOperationReads`): the
   * runner's re-attempt on another endpoint opens a fresh scope.
   */
  private async withRuntime<T>(
    ctx: EarnRuntimeContext,
    label: string,
    operation: (
      runtime: VedaRuntime,
      config: VedaClusterConfig,
      assertActive: () => void
    ) => Promise<T>
  ): Promise<T> {
    return this.runOperation(label, async (assertActive) => {
      // Endpoint resolution/proof and provider work are one operation, so they
      // consume one deadline rather than receiving independent budgets.
      const { runtime, config } = await this.runtime(ctx);
      assertActive();
      return withVedaOperationReads(() => operation(runtime, config, assertActive));
    });
  }

  /**
   * See `EarnVaultDirectProvider.sponsoredPrograms` (required by PRO-1736: a
   * client that cannot name its programs answers false to `supportsVaultDirect`
   * and its route 501s). Returns the same allowlist `assertPlanTargetsCluster`
   * enforces on this client's plans, so what is declared to a paymaster cannot
   * drift from what is actually emitted.
   *
   * An UNCONFIGURED cluster answers the EMPTY set rather than throwing, unlike
   * every build path: with no deployment, every build on this client fails
   * closed before emitting a single instruction, so there is truthfully nothing
   * to sponsor — and the paymaster-allowlist assertions must stay answerable
   * while one or more entries in `VEDA_DEPLOYMENTS` remain unconfigured.
   */
  sponsoredPrograms(cluster: SolanaCluster): readonly string[] {
    const deployment = vedaDeployment(cluster);
    if (!deployment) return [];
    return [...vedaProgramAllowlist(toClusterConfig(cluster, deployment))];
  }

  /**
   * The live quote a slippage floor is derived from (`supportsVaultDepositQuote`).
   *
   * A READ: it enters through the same proof-then-deadline boundary as every
   * chain call, but takes no floor itself and moves nothing. Blocking
   * conditions come back in `blockingIssues` in the vault's own words rather
   * than as a thrown error — the caller is deciding whether to offer a
   * deposit, and "the vault is paused" is part of that answer.
   */
  async quoteVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositQuoteInput
  ): Promise<EarnVaultDepositQuote> {
    const quote = await this.withRuntime(ctx, "Quoting the vault deposit", (runtime, config) =>
      previewVedaDeposit(runtime, config, {
        vault: address(input.providerReference),
        amount: input.amount,
      })
    );
    return {
      sharesOut: quote.sharesOut,
      shareDecimals: quote.shareDecimals,
      blockingIssues: quote.issues,
    };
  }

  depositSource(cluster: SolanaCluster) {
    const deployment = vedaDeployment(cluster);
    if (!deployment) return undefined;
    return { programAddress: deployment.vaultProgramAddress, name: "user_ata", slot: 5 };
  }

  async buildVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositInput
  ): Promise<EarnVaultTransactionPlan> {
    // Refused HERE rather than defaulted. Veda's SDK will not apply an implicit
    // slippage tolerance, and SDP will not invent one on a caller's behalf: a
    // floor nobody chose is not protection, it is the appearance of it. The API
    // already requires one in production; for Veda it is required everywhere,
    // which is why this is a typed INVALID_AMOUNT rather than a silent build.
    if (input.minSharesOut === undefined) {
      throw new SdpVedaError(
        "INVALID_AMOUNT",
        "Veda deposits require minSharesOut: the vault refuses an implicit slippage tolerance, " +
          "and SDP will not choose a floor on the caller's behalf."
      );
    }

    const plan = await this.withRuntime(ctx, "Building the vault deposit", (runtime, config) =>
      buildVedaDepositPlan(runtime, config, {
        vault: address(input.providerReference),
        owner: address(input.owner),
        amount: input.amount,
        minSharesOut: input.minSharesOut as string,
        // A sponsored movement's rent funder (PRO-1736). The builder rewrites
        // the SDK's ATA creates to charge this address, because the SDK itself
        // offers no payer knob — see `./rent.ts`.
        ...(input.rentPayer === undefined ? {} : { rentPayer: address(input.rentPayer) }),
      })
    );
    return toEarnVaultTransactionPlan(plan);
  }

  /**
   * The INSTANT exit: burn shares, receive the vault asset, one transaction.
   *
   * `minAmountOut` is the caller's payout floor, derived by the API from a live
   * quote (`quoteVaultWithdrawal`) at the caller's tolerance. Omitted, the exit
   * encodes a zero floor: a vault's exit rate is not a market a sandwich can
   * move, and a default floor would only fail withdrawals when the rate falls
   * between preparation and signing.
   */
  async buildVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawInput
  ): Promise<EarnVaultTransactionPlan> {
    const plan = await this.withRuntime(ctx, "Building the vault withdrawal", (runtime, config) =>
      buildVedaWithdrawPlan(runtime, config, {
        vault: address(input.providerReference),
        owner: address(input.owner),
        shares: input.shares,
        minAmountOut: input.minAmountOut,
        // Rent for the asset account an exit may create, same contract as the
        // deposit. `rentRefundTo` is deliberately ignored: an instant exit
        // closes nothing, so there is no rent to give back.
        ...(input.rentPayer === undefined ? {} : { rentPayer: address(input.rentPayer) }),
      })
    );
    return toEarnVaultTransactionPlan(plan);
  }

  /**
   * The live exit quote a withdrawal floor is derived from
   * (`supportsVaultWithdrawQuote`) — the exit twin of `quoteVaultDeposit`,
   * with the same posture: a read, blocking conditions returned as data in the
   * vault's own words.
   */
  async quoteVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawQuoteInput
  ): Promise<EarnVaultWithdrawQuote> {
    const quote = await this.withRuntime(ctx, "Quoting the vault withdrawal", (runtime, config) =>
      previewVedaWithdraw(runtime, config, {
        vault: address(input.providerReference),
        shares: input.shares,
      })
    );
    return {
      assetsOut: quote.assetsOut,
      assetDecimals: quote.assetDecimals,
      blockingIssues: quote.issues,
    };
  }

  /** Independently report instant and queued routes; never choose one. */
  async getWithdrawalOptions(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawalOptionsInput
  ): Promise<EarnVaultWithdrawalOptions> {
    const options = await this.withRuntime(
      ctx,
      "Reading vault withdrawal options",
      (runtime, config) =>
        readVedaWithdrawalOptions(runtime, config, {
          vault: address(input.providerReference),
        })
    );
    return {
      instant: options.instant,
      providerOrder: false,
      queued: options.queued,
      withdrawAuthority: String(options.withdrawAuthority),
      queueState: options.queueState === null ? null : String(options.queueState),
      parRedemption: null,
      queueAsset:
        options.queueAsset === null
          ? null
          : {
              assetMint: String(options.queueAsset.assetMint),
              allowWithdrawals: options.queueAsset.allowWithdrawals,
              secondsToMaturity: options.queueAsset.secondsToMaturity,
              minimumSecondsToDeadline: options.queueAsset.minimumSecondsToDeadline,
              maximumSecondsToDeadline: options.queueAsset.maximumSecondsToDeadline,
              minimumDiscountBps: options.queueAsset.minimumDiscountBps,
              maximumDiscountBps: options.queueAsset.maximumDiscountBps,
              minimumShares: options.queueAsset.minimumShares,
              shareDecimals: options.queueAsset.shareDecimals,
            },
    };
  }

  async quoteQueuedWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalQuoteInput
  ): Promise<EarnVaultQueuedWithdrawalQuote> {
    const quote = await this.withRuntime(
      ctx,
      "Quoting the queued vault withdrawal",
      (runtime, config) =>
        previewVedaQueuedWithdrawal(runtime, config, {
          vault: address(input.providerReference),
          shares: input.shares,
          discountBps: input.discountBps,
          deadlineSeconds: input.deadlineSeconds,
        })
    );
    return {
      assetMint: String(quote.assetMint),
      shares: quote.shares,
      shareDecimals: quote.shareDecimals,
      assets: quote.assets,
      assetDecimals: quote.assetDecimals,
      discountBps: quote.discountBps,
      maturityTimestamp: quote.maturityTimestamp,
      deadlineTimestamp: quote.deadlineTimestamp,
      blockingIssues: quote.issues,
    };
  }

  async buildQueuedWithdrawalRequest(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalRequestInput
  ): Promise<EarnVaultQueuedWithdrawalRequestPlan> {
    const plan = await this.withRuntime(
      ctx,
      "Building the queued vault withdrawal",
      (runtime, config) =>
        buildVedaQueuedWithdrawalRequestPlan(runtime, config, {
          vault: address(input.providerReference),
          owner: address(input.owner),
          shares: input.shares,
          discountBps: input.discountBps,
          deadlineSeconds: input.deadlineSeconds,
          ...(input.rentPayer === undefined ? {} : { rentPayer: address(input.rentPayer) }),
        })
    );
    return toEarnVaultQueuedWithdrawalRequestPlan(plan);
  }

  async buildQueuedWithdrawalCancel(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalCancelInput
  ): Promise<EarnVaultQueuedWithdrawalCancelPlan> {
    const plan = await this.withRuntime(
      ctx,
      "Building the queued vault withdrawal cancellation",
      (runtime, config) =>
        buildVedaQueuedWithdrawalCancelPlan(runtime, config, {
          vault: address(input.providerReference),
          owner: address(input.owner),
          request: address(input.requestAddress),
        })
    );
    return {
      ...toEarnVaultTransactionPlan(plan),
      request: toEarnQueuedWithdrawalRequest(plan.request),
    };
  }

  async readQueuedWithdrawalRequests(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalRequestsInput
  ): Promise<EarnVaultQueuedWithdrawalRequest[]> {
    const requests = await this.withRuntime(
      ctx,
      "Reading queued vault withdrawals",
      (runtime, config) =>
        readVedaQueuedWithdrawalRequests(runtime, config, {
          vault: address(input.providerReference),
          owner: address(input.owner),
        })
    );
    return requests.map(toEarnQueuedWithdrawalRequest);
  }

  async readQueuedWithdrawalRequest(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalRequestInputByAddress
  ): Promise<EarnVaultQueuedWithdrawalRequestLookup> {
    const lookup = await this.withRuntime(
      ctx,
      "Reading the queued vault withdrawal",
      (runtime, config) =>
        readVedaQueuedWithdrawalRequest(runtime, config, {
          vault: address(input.providerReference),
          request: address(input.requestAddress),
        })
    );
    if (lookup.request === null) {
      return {
        requestAddress: String(lookup.requestAddress),
        status: "closedOrUnknown",
        request: null,
      };
    }
    return {
      requestAddress: String(lookup.requestAddress),
      status: lookup.status,
      request: toEarnQueuedWithdrawalRequest(lookup.request),
    };
  }

  /**
   * Decode only lifecycle events authenticated by this environment's configured
   * Veda queue program. Reconciliation consumes the provider-neutral events;
   * queue addresses, vault ids, and Kit-branded values remain inside Veda.
   */
  async decodeQueuedWithdrawalLifecycleEvents(
    ctx: EarnRuntimeContext,
    input: EarnVaultQueuedWithdrawalLifecycleInput
  ): Promise<EarnVaultQueuedWithdrawalLifecycleResult> {
    const cluster = CLUSTER_BY_SDP_ENVIRONMENT[ctx.environment];
    const queueProgramAddress = vedaClusterConfig(cluster).queueProgramAddress;
    if (!queueProgramAddress) {
      throw new SdpVedaError(
        "INCOMPATIBLE_DEPLOYMENT",
        `The Veda ${cluster} deployment declares no withdrawal queue, so lifecycle events ` +
          "cannot be authenticated."
      );
    }
    const events = parseVedaWithdrawalLifecycleEvents(input.receipt, {
      queueProgramAddress,
      shareDecimals: input.shareDecimals,
      assetDecimals: input.assetDecimals,
    }).map(toEarnQueuedWithdrawalLifecycleEvent);
    return {
      events,
      conclusive: input.logsReadable && hasReadableInnerInstructions(input.receipt),
    };
  }

  /**
   * Live positions, read from chain per call and never persisted — positions are
   * provider truth (ADR 0002), and for a vault-direct provider "the provider" is
   * the chain itself.
   *
   * An empty reference list means every vault SDP has configured for this
   * cluster. Veda's SDK deliberately publishes no vault discovery, and there is
   * nothing to discover: unlike Kamino's permissionless registry, a Veda vault
   * reaches SDP only by being named in `VEDA_DEPLOYMENTS`, so the configured
   * shelf IS the set of vaults an owner could hold through SDP.
   *
   * A vault that fails to read fails the WHOLE snapshot. Returning every other
   * vault would make the failed holding indistinguishable from no holding at
   * all; a partial portfolio is not a truthful portfolio.
   */
  async readVaultPositions(
    ctx: EarnRuntimeContext,
    input: EarnVaultPositionInput
  ): Promise<EarnVaultPositionSnapshot[]> {
    return this.withRuntime(
      ctx,
      "Reading vault positions",
      async (runtime, config, assertActive) => {
        const owner = address(input.owner);
        const readAllHoldings = input.providerReferences.length === 0;
        const references = readAllHoldings
          ? config.vaultStateAddresses.map(String)
          : input.providerReferences;
        if (references.length === 0) return [];

        const results = await mapSettledWithConcurrency(
          references,
          VEDA_POSITION_READ_CONCURRENCY,
          assertActive,
          (reference) => readVedaPosition(runtime, config, { vault: address(reference), owner })
        );

        const failures = results.flatMap((result, index) =>
          result.status === "rejected"
            ? [{ providerReference: references[index], cause: result.reason }]
            : []
        );
        if (failures.length > 0) {
          throw new SdpVedaError(
            "VAULT_UNREADABLE",
            `Veda could not read ${failures.length} of ${references.length} requested vault ` +
              "positions; refusing to return a partial portfolio.",
            {
              cause: new AggregateError(
                failures.map(({ providerReference, cause }) =>
                  cause instanceof Error
                    ? new Error(`Veda vault ${providerReference} read failed`, { cause })
                    : new Error(`Veda vault ${providerReference} read failed: ${String(cause)}`)
                ),
                "Veda vault position reads failed"
              ),
            }
          );
        }

        return results.flatMap((result) => {
          // All rejected results were handled above, so only fulfilled values can
          // reach the serializer. Keep the guard for TypeScript's settled-result
          // narrowing and as a defensive assertion if this block is later moved.
          if (result.status !== "fulfilled") return [];
          const position = result.value;
          // A full-shelf read reports HOLDINGS; an explicitly requested vault may
          // still return a truthful zero balance.
          if (readAllHoldings && position.shares === "0") return [];
          return [toEarnVaultPositionSnapshot(position)];
        });
      }
    );
  }

  async readVaultPositionsForOwners(
    ctx: EarnRuntimeContext,
    input: EarnVaultOwnerPositionsInput
  ): Promise<EarnVaultOwnerPositionsRead> {
    if (input.holdings.length === 0) return { snapshots: [], failures: [] };
    return this.withRuntime(
      ctx,
      "Reading vault positions",
      async (runtime, config, assertActive) => {
        const results = await readVedaPositionsForOwners(
          runtime,
          config,
          input.holdings.map(({ owner, providerReference }) => ({
            owner,
            vault: providerReference,
          })),
          assertActive
        );
        return toOwnerPositionsRead(
          input.holdings,
          results,
          toEarnVaultPositionSnapshot,
          (cause) =>
            new SdpVedaError(
              "VAULT_UNREADABLE",
              `Veda could not read any of ${input.holdings.length} requested vault positions.`,
              { cause }
            )
        );
      }
    );
  }
}

function toEarnVaultPositionSnapshot(position: VedaPosition): EarnVaultPositionSnapshot {
  const snapshot: EarnVaultPositionSnapshot = {
    providerReference: String(position.vault),
    owner: String(position.owner),
    cluster: position.cluster,
    shares: position.shares,
    withdrawableShares: position.withdrawableShares,
    unlockTimestamp: position.unlockTimestamp,
    tokenMint: String(position.tokenMint),
    shareMint: String(position.shareMint),
  };
  if (position.tokenValue !== undefined) snapshot.tokenValue = position.tokenValue;
  return snapshot;
}

function hasReadableInnerInstructions({
  transaction,
  meta,
}: EarnVaultQueuedWithdrawalReceipt): boolean {
  const { innerInstructions, loadedAddresses } = meta;
  if (!innerInstructions) return false;
  if (innerInstructions.length === 0) return true;

  // The decoder skips unknown emitters. A missing lookup key can hide a
  // solver fill, so every program index must resolve before we infer absence.
  const keys = [
    ...transaction.message.accountKeys,
    ...(loadedAddresses?.writable ?? []),
    ...(loadedAddresses?.readonly ?? []),
  ];
  return innerInstructions.every(({ instructions }) =>
    instructions.every(({ programIdIndex }) => {
      const program = keys[Number(programIdIndex)];
      return program !== undefined && isAddress(program);
    })
  );
}
