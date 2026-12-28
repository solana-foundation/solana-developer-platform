import { badRequest } from "@sdp/earn/errors";
import { readOwnerHoldings, toOwnerPositionsRead } from "@sdp/earn/owner-batch-read";
import { WisdomTreeEarnClient } from "@sdp/earn/providers/wisdomtree/client";
import {
  getWisdomTreeOnReceiptWallet,
  wisdomTreeDepositIneligible,
} from "@sdp/earn/providers/wisdomtree/connect";
import type {
  EarnDepositEligibilityInput,
  EarnDepositEligibilityProvider,
  EarnProvenRpcResolver,
  EarnProviderSettlementCandidate,
  EarnProviderSettlementInput,
  EarnProviderSettlementProvider,
  EarnRuntimeContext,
  EarnVaultDepositInput,
  EarnVaultInstruction,
  EarnVaultOperationRunner,
  EarnVaultOwnerBatchProvider,
  EarnVaultOwnerPositionsInput,
  EarnVaultOwnerPositionsRead,
  EarnVaultPositionInput,
  EarnVaultPositionSnapshot,
  EarnVaultProviderOrderWithdrawProvider,
  EarnVaultTransactionPlan,
  EarnVaultWithdrawInput,
} from "@sdp/earn/types";
import { withOwnRpcReadScope } from "@sdp/rpc/read-context";
import type { EarnDepositEligibility } from "@sdp/types/earn-deposit-eligibility";
import { EARN_PROVIDER_DESCRIPTORS } from "@sdp/types/provider-access";
import {
  CLUSTER_BY_SDP_ENVIRONMENT,
  type SolanaCluster,
  wellKnownDecimals,
  wellKnownMint,
} from "@sdp/types/well-known-tokens";
import {
  type WisdomTreeFund,
  wisdomTreeFundByMint,
  wisdomTreeFundsForCluster,
} from "@sdp/types/wisdomtree-programs";
import { address, createNoopSigner } from "@solana/kit";
import { createWisdomTreeChainReader, type WisdomTreeChainReader } from "./chain";
import { readWisdomTreeOnChainEligibility } from "./deposit-eligibility";
import { SdpWisdomTreeError } from "./errors";
import { permittedPlanPrograms } from "./guards";
import { buildWisdomTreeDepositPlan, buildWisdomTreeRedemptionPlan } from "./plan";
import {
  readWisdomTreePosition,
  type WisdomTreePositionRead,
  wisdomTreePositionFromAccount,
  wisdomTreeShareAccount,
} from "./positions";
import { readWisdomTreeSettlement } from "./settlement";
import type { WisdomTreeInstructionPlan, WisdomTreeRuntime } from "./types";

/** Convert the kit-native plan to the dependency-free Earn wire contract. */
export function toEarnVaultTransactionPlan(
  plan: WisdomTreeInstructionPlan
): EarnVaultTransactionPlan {
  return {
    cluster: plan.cluster,
    instructions: plan.instructions.map(
      (instruction): EarnVaultInstruction => ({
        programAddress: String(instruction.programAddress),
        accounts: (instruction.accounts ?? []).map((account) => ({
          address: String(account.address),
          role: Number(account.role),
        })),
        data: Buffer.from(instruction.data ?? new Uint8Array()).toString("base64"),
      })
    ),
    lookupTables: plan.lookupTables.map(String),
    assetIdentity: {
      depositTokenMint: String(plan.assetIdentity.depositTokenMint),
      shareMint: String(plan.assetIdentity.shareMint),
    },
    accepted: { ...plan.accepted },
    ...(plan.createsShareAccount === undefined
      ? {}
      : { createsShareAccount: plan.createsShareAccount }),
  };
}

function positionTokenMint(cluster: SolanaCluster): string {
  // Same refusal as the build paths: an uncatalogued USDC mint must never
  // become a snapshot claiming tokenMint "".
  const depositMint = wellKnownMint("USDC", cluster);
  if (!depositMint) {
    throw new SdpWisdomTreeError("CLUSTER_UNSUPPORTED", `USDC is not catalogued for ${cluster}.`);
  }
  return depositMint;
}

function toEarnVaultPositionSnapshot(
  position: WisdomTreePositionRead,
  cluster: SolanaCluster,
  depositMint: string
): EarnVaultPositionSnapshot {
  return {
    providerReference: position.fund.mint,
    owner: String(position.owner),
    cluster,
    shares: position.shares,
    // Fund tokens are not staked or locked on-chain; the redeemable
    // quantity is the balance. (Primary-market settlement timing is a
    // TERM of the strategy, not a property of the tokens.)
    withdrawableShares: position.shares,
    tokenMint: depositMint,
    shareMint: position.fund.mint,
  };
}

/**
 * WisdomTree as an EXECUTING provider: the catalogue client plus the on-chain
 * deposit-eligibility check and the vault-direct capability, money in, money OUT
 * through a provider-managed redemption order, and position reads.
 *
 * Lives here rather than in `@sdp/earn` so the hourly catalogue cron never
 * loads `@solana/kit`. The arrow points inward: this package depends on
 * `@sdp/earn`, never the reverse.
 */
export class WisdomTreeVaultDirectClient
  extends WisdomTreeEarnClient
  implements
    EarnDepositEligibilityProvider,
    EarnVaultProviderOrderWithdrawProvider,
    EarnVaultOwnerBatchProvider,
    EarnProviderSettlementProvider
{
  readonly ownerBatchCoverage = "complete";
  // The dashboard links to Connect's homepage. Confirm the direct KYB URL
  // and how WisdomTree assigns the business before offering the fund.
  readonly depositEligibilityOnboarding = {
    label: "WisdomTree Connect",
    url: "https://www.wisdomtreeconnect.com",
  } as const;

  /** The redemption transaction transfers shares; WisdomTree pays USDC later. */
  readonly vaultWithdrawalSettlement = EARN_PROVIDER_DESCRIPTORS.wisdomtree.withdrawalSettlement;

  constructor(
    private readonly resolveProvenRpcUrl: EarnProvenRpcResolver,
    private readonly runOperation: EarnVaultOperationRunner,
    /** Test seam: builders read the chain through this factory. */
    private readonly createReader: (
      rpcUrl: string
    ) => WisdomTreeChainReader = createWisdomTreeChainReader
  ) {
    super();
  }

  private async runtime(ctx: EarnRuntimeContext): Promise<WisdomTreeRuntime> {
    const cluster = CLUSTER_BY_SDP_ENVIRONMENT[ctx.environment];
    const rpcUrl = await this.resolveProvenRpcUrl(ctx, cluster);
    if (!rpcUrl.trim()) {
      throw new SdpWisdomTreeError(
        "VAULT_UNREADABLE",
        `No Solana RPC endpoint configured for ${cluster}; WisdomTree cannot build a transaction.`
      );
    }
    return { cluster, rpcUrl };
  }

  /**
   * WisdomTree's whole deposit gate: the wallet must hold the issuer's on-chain
   * credential and be able to receive the fund. It needs no Connect login and
   * no SDP customer link, so any wallet WisdomTree verified can pass.
   */
  async checkDepositEligibility(
    ctx: EarnRuntimeContext,
    input: EarnDepositEligibilityInput
  ): Promise<EarnDepositEligibility> {
    // A fund dropped from the registry is a refusal, which ends a queued
    // deposit. As an error the worker would retry it like an outage.
    if (!wisdomTreeFundByMint(input.providerReference)) return wisdomTreeDepositIneligible();
    return this.withRuntime(
      ctx,
      "Checking WisdomTree wallet eligibility",
      async (runtime, assertActive) => {
        const verdict = await readWisdomTreeOnChainEligibility(
          this.createReader(runtime.rpcUrl),
          this.fundFor(input.providerReference, runtime.cluster),
          input.owner,
          input.phase
        );
        assertActive();
        return verdict;
      }
    );
  }

  private async withRuntime<T>(
    ctx: EarnRuntimeContext,
    label: string,
    operation: (runtime: WisdomTreeRuntime, assertActive: () => void) => Promise<T>
  ): Promise<T> {
    return this.runOperation(label, async (assertActive) => {
      const runtime = await this.runtime(ctx);
      assertActive();
      return operation(runtime, assertActive);
    });
  }

  /**
   * Registry resolution for a caller-supplied reference, phrased for the
   * caller: an unknown or wrong-cluster reference is a request problem, not a
   * provider outage. Admission gates upstream make the cluster case
   * unreachable in the API; this is the package's own last line.
   */
  private fundFor(reference: string, cluster: SolanaCluster): WisdomTreeFund {
    const fund = wisdomTreeFundByMint(reference);
    if (!fund) {
      throw badRequest(`${reference} names no fund in the WisdomTree registry.`);
    }
    if (fund.cluster !== cluster) {
      throw badRequest(
        `${fund.exchangeCode} lives on ${fund.cluster}, which is not reachable from a ${cluster} request.`
      );
    }
    return fund;
  }

  async readProviderSettlement(
    ctx: EarnRuntimeContext,
    input: EarnProviderSettlementInput
  ): Promise<EarnProviderSettlementCandidate> {
    return this.runOperation("Reading WisdomTree order settlement", (assertActive) => {
      const fund = this.fundFor(
        input.providerReference,
        CLUSTER_BY_SDP_ENVIRONMENT[ctx.environment]
      );
      return readWisdomTreeSettlement(ctx, input, fund, assertActive);
    });
  }

  /** See `EarnVaultDirectProvider.sponsoredPrograms` — the enforced set IS the declared set. */
  sponsoredPrograms(cluster: SolanaCluster): readonly string[] {
    return [...permittedPlanPrograms(cluster)];
  }

  async buildVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositInput
  ): Promise<EarnVaultTransactionPlan> {
    if (input.minSharesOut !== undefined) {
      // A primary-market subscription settles at NAV struck AFTER the transfer
      // lands; no instruction exists that could encode a share floor, and
      // accepting the field while enforcing nothing would be the appearance of
      // slippage protection without the substance (the @sdp/kamino rule).
      throw badRequest(
        "WisdomTree subscriptions settle at the fund's struck NAV; minSharesOut cannot be enforced " +
          "on-chain and is refused rather than silently ignored."
      );
    }

    const plan = await this.withRuntime(
      ctx,
      "Building the WisdomTree subscription transfer",
      async (runtime, assertActive) => {
        const fund = this.fundFor(input.providerReference, runtime.cluster);
        const depositMint = wellKnownMint("USDC", runtime.cluster);
        const depositDecimals = wellKnownDecimals("USDC", runtime.cluster);
        if (!depositMint || depositDecimals === undefined) {
          throw new SdpWisdomTreeError(
            "CLUSTER_UNSUPPORTED",
            `USDC is not catalogued for ${runtime.cluster}.`
          );
        }

        // The settlement address comes from WisdomTree's own API at build
        // time, never from configuration: a stale on-receipt wallet is money
        // sent to the wrong place.
        const onReceiptWallet = await getWisdomTreeOnReceiptWallet(ctx, {
          tradeType: "Purchase",
          fund: fund.exchangeCode,
          currency: "USDC",
        });
        assertActive();

        try {
          return await buildWisdomTreeDepositPlan(this.createReader(runtime.rpcUrl), runtime, {
            fund,
            owner: this.participant(input.owner),
            onReceiptWallet: address(onReceiptWallet),
            depositMint: address(depositMint),
            depositDecimals,
            amount: input.amount,
            ...(input.rentPayer === undefined
              ? {}
              : { rentPayer: this.participant(input.rentPayer) }),
          });
        } catch (error) {
          // Amount problems are the caller's to fix; everything else is the
          // provider integration's.
          if (error instanceof SdpWisdomTreeError && error.code === "INVALID_AMOUNT") {
            throw badRequest(error.message);
          }
          throw error;
        }
      }
    );
    return toEarnVaultTransactionPlan(plan);
  }

  /**
   * The money-OUT half: the on-chain leg of a primary-market redemption —
   * a Token-2022 TransferChecked of fund tokens to WisdomTree's on-receipt
   * Sale wallet, hook accounts resolved live. Implementing this is what flips
   * `supportsVaultWithdraw` to true (the same PRO-1702 mechanism Kamino used).
   *
   * Per ADR 0002 this path takes NO surfacing/entitlement/eligibility gate —
   * a wallet holding the tokens proved its standing on-chain, and the hook
   * re-proves it at execution. `rentRefundTo` is accepted and unused: no
   * account is closed by a redemption (see the builder).
   */
  async buildVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawInput
  ): Promise<EarnVaultTransactionPlan> {
    if (input.minAmountOut !== undefined) {
      // A primary-market redemption settles after the fund strikes NAV. No
      // instruction can encode an asset floor, so accepting one would promise
      // slippage protection the on-chain transfer does not actually enforce.
      throw badRequest(
        "WisdomTree redemptions settle at the fund's struck NAV; minAmountOut cannot be enforced " +
          "on-chain and is refused rather than silently ignored."
      );
    }

    const plan = await this.withRuntime(
      ctx,
      "Building the WisdomTree redemption transfer",
      async (runtime, assertActive) => {
        const fund = this.fundFor(input.providerReference, runtime.cluster);
        const depositMint = wellKnownMint("USDC", runtime.cluster);
        if (!depositMint) {
          throw new SdpWisdomTreeError(
            "CLUSTER_UNSUPPORTED",
            `USDC is not catalogued for ${runtime.cluster}.`
          );
        }

        const onReceiptWallet = await getWisdomTreeOnReceiptWallet(ctx, {
          tradeType: "Sale",
          fund: fund.exchangeCode,
          currency: "USDC",
        });
        assertActive();

        try {
          return await buildWisdomTreeRedemptionPlan(this.createReader(runtime.rpcUrl), runtime, {
            fund,
            owner: this.participant(input.owner),
            onReceiptWallet: address(onReceiptWallet),
            depositMint: address(depositMint),
            shares: input.shares,
            ...(input.rentPayer === undefined
              ? {}
              : { rentPayer: this.participant(input.rentPayer) }),
          });
        } catch (error) {
          if (error instanceof SdpWisdomTreeError && error.code === "INVALID_AMOUNT") {
            throw badRequest(error.message);
          }
          throw error;
        }
      }
    );
    return toEarnVaultTransactionPlan(plan);
  }

  /**
   * Live positions: the owner's Token-2022 balances in the registry's funds.
   * The chain is the provider here (ADR 0002) — nothing persisted, exact base
   * units, and an explicit request may truthfully answer zero while discovery
   * drops empty holdings.
   */
  async readVaultPositions(
    ctx: EarnRuntimeContext,
    input: EarnVaultPositionInput
  ): Promise<EarnVaultPositionSnapshot[]> {
    return this.withRuntime(ctx, "Reading WisdomTree positions", async (runtime, assertActive) => {
      const readAllHoldings = input.providerReferences.length === 0;
      const funds = readAllHoldings
        ? wisdomTreeFundsForCluster(runtime.cluster)
        : input.providerReferences.map((reference) => this.fundFor(reference, runtime.cluster));
      if (funds.length === 0) return [];

      const depositMint = positionTokenMint(runtime.cluster);
      const reader = this.createReader(runtime.rpcUrl);
      const owner = address(input.owner);

      // Promise.all, not allSettled: any unreadable fund fails the whole page,
      // because a partial portfolio is not a truthful portfolio.
      const positions = await Promise.all(
        funds.map((fund) => readWisdomTreePosition(reader, { fund, owner }))
      );
      assertActive();

      return positions.flatMap((position) => {
        if (readAllHoldings && position.shares === "0") return [];
        return [toEarnVaultPositionSnapshot(position, runtime.cluster, depositMint)];
      });
    });
  }

  async readVaultPositionsForOwners(
    ctx: EarnRuntimeContext,
    input: EarnVaultOwnerPositionsInput
  ): Promise<EarnVaultOwnerPositionsRead> {
    if (input.holdings.length === 0) return { snapshots: [], failures: [] };
    return this.withRuntime(ctx, "Reading WisdomTree positions", async (runtime, assertActive) => {
      const depositMint = positionTokenMint(runtime.cluster);
      const reader = this.createReader(runtime.rpcUrl);
      const results = await readOwnerHoldings({
        holdings: input.holdings,
        assertActive,
        isolate: withOwnRpcReadScope,
        derive: async (holding) => {
          const fund = this.fundFor(holding.providerReference, runtime.cluster);
          const owner = address(holding.owner);
          const shareAccount = await wisdomTreeShareAccount(fund, owner);
          return { fund, owner, shareAccount, accounts: [shareAccount] };
        },
        fetch: async (accounts) => {
          const values = await reader.getAccounts(accounts);
          return new Map(accounts.map((account, index) => [account, values[index]]));
        },
        read: (holding, batch) => {
          const account = batch.get(holding.shareAccount);
          if (account === undefined) {
            throw new SdpWisdomTreeError(
              "VAULT_UNREADABLE",
              `The RPC answer omitted account ${holding.shareAccount}.`
            );
          }
          return wisdomTreePositionFromAccount(holding.fund, holding.owner, account);
        },
      });
      return toOwnerPositionsRead(
        input.holdings,
        results,
        (position) => toEarnVaultPositionSnapshot(position, runtime.cluster, depositMint),
        (cause) =>
          new SdpWisdomTreeError(
            "VAULT_UNREADABLE",
            `WisdomTree could not read any of ${input.holdings.length} requested positions.`,
            { cause }
          )
      );
    });
  }

  /** Addresses stand in as noop signers so kit places the account correctly; no key ever reaches this package. */
  private participant(value: string) {
    return createNoopSigner(address(value));
  }
}
