import {
  type EarnVaultPositionReadFailure,
  PartialEarnVaultPositionReadError,
  SdpEarnError,
} from "@sdp/earn/errors";
import { toOwnerPositionsRead } from "@sdp/earn/owner-batch-read";
import {
  plumeMintStatusSchema,
  plumePriceSchema,
  plumeRedeemStatusSchema,
  plumeRequest,
  plumeTransactionSchema,
} from "@sdp/earn/providers/plume/api";
import { PlumeEarnClient } from "@sdp/earn/providers/plume/client";
import type {
  EarnProviderRedemptionModesProvider,
  EarnProviderSettlementCandidate,
  EarnProviderSettlementInput,
  EarnProviderSettlementProvider,
  EarnRuntimeContext,
  EarnVaultDepositInput,
  EarnVaultDirectProvider,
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
import { decimalStringFromNumber, multiplyDecimalAmounts } from "@sdp/payments/decimal";
import { createClusterRpc } from "@sdp/rpc/factory";
import { currentClusterScope } from "@sdp/rpc/scope";
import {
  type AcceptedTokenAmount,
  acceptTokenAmount,
  formatDecimalAmount,
  TokenAmountError,
  tokenAmountRefusalMessage,
} from "@sdp/solana/amount";
import type { EarnProviderRedemptionMode } from "@sdp/types/earn-provider-orders";
import {
  PLUME_LAYERZERO_SEND_PROGRAMS,
  PLUME_PROGRAMS,
  PLUME_VAULTS,
  type PlumeVaultDeployment,
  plumeVault,
} from "@sdp/types/plume-programs";
import { EARN_PROVIDER_DESCRIPTORS } from "@sdp/types/provider-access";
import { MEMO_PROGRAM_ADDRESS } from "@sdp/types/well-known-programs";
import {
  type SolanaCluster,
  SPL_TOKEN_PROGRAMS,
  wellKnownMint,
} from "@sdp/types/well-known-tokens";
import type { z } from "zod";
import { readPlumeVault, readPlumeVaults, readPlumeVaultsForOwners } from "./chain";
import { SdpPlumeError } from "./errors";
import { assertPlumeOperationActive, withPlumeOperation } from "./operation";
import { admitPlumeTransaction } from "./plan";

function amount(value: string, decimals: number, numeric: boolean) {
  let accepted: AcceptedTokenAmount;
  try {
    accepted = acceptTokenAmount(value, decimals, { positive: true });
  } catch (error) {
    if (!(error instanceof TokenAmountError)) throw error;
    throw new SdpPlumeError(
      "INVALID_AMOUNT",
      tokenAmountRefusalMessage("amount", error.reason, decimals)
    );
  }
  if (numeric && accepted.baseUnits > BigInt(Number.MAX_SAFE_INTEGER))
    throw new SdpPlumeError("INVALID_AMOUNT", "Enter a smaller amount.");
  return { atoms: accepted.baseUnits, text: accepted.canonical };
}

type ConfiguredHolding = { owner: string } & ReturnType<typeof configuration>;

function configuration(ctx: EarnRuntimeContext, reference: string) {
  const scope = currentClusterScope();
  if (ctx.environment !== scope.environment)
    throw new SdpPlumeError(
      "DEPLOYMENT_NOT_CONFIGURED",
      "Plume runtime does not match the project's environment"
    );
  const vault = plumeVault(scope.cluster, reference);
  const depositMint = wellKnownMint("USDC", scope.cluster);
  if (!vault || depositMint === undefined)
    throw new SdpPlumeError(
      "DEPLOYMENT_NOT_CONFIGURED",
      "Plume has no approved deployment on this project's cluster"
    );
  return { vault, depositMint };
}

export class PlumeVaultDirectClient
  extends PlumeEarnClient
  implements
    EarnVaultDirectProvider,
    EarnVaultOwnerBatchProvider,
    EarnVaultProviderOrderWithdrawProvider,
    EarnProviderSettlementProvider,
    EarnProviderRedemptionModesProvider
{
  constructor(
    private readonly runOperation: EarnVaultOperationRunner = async (_label, operation) =>
      operation(() => undefined)
  ) {
    super();
  }

  private async run<T>(label: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await this.runOperation(label, (assertActive) =>
        withPlumeOperation(assertActive, operation)
      );
    } catch (cause) {
      if (cause instanceof SdpEarnError || cause instanceof SdpPlumeError) throw cause;
      throw new SdpPlumeError("VAULT_UNREADABLE", "Plume could not validate this operation", {
        cause,
      });
    }
  }

  getProviderRedemptionModes(): readonly EarnProviderRedemptionMode[] {
    return ["standard", "instant"] as const;
  }
  readonly vaultWithdrawalSettlement = EARN_PROVIDER_DESCRIPTORS.plume.withdrawalSettlement;

  sponsoredPrograms(cluster: SolanaCluster): readonly string[] {
    if (!PLUME_VAULTS.some((v) => v.cluster === cluster)) return [];
    return [
      ...Object.values(PLUME_PROGRAMS),
      ...Object.values(PLUME_LAYERZERO_SEND_PROGRAMS),
      MEMO_PROGRAM_ADDRESS,
      SPL_TOKEN_PROGRAMS["spl-token"],
      // biome-ignore lint/security/noSecrets: canonical associated-token program address.
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
      "11111111111111111111111111111111",
      "ComputeBudget111111111111111111111111111111",
    ];
  }

  buildVaultDeposit(ctx: EarnRuntimeContext, input: EarnVaultDepositInput) {
    return this.run("Plume buildVaultDeposit", () => this.buildVaultDepositInternal(ctx, input));
  }

  private async buildVaultDepositInternal(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositInput
  ): Promise<EarnVaultTransactionPlan> {
    if (input.minSharesOut !== undefined)
      throw new SdpPlumeError(
        "INVALID_AMOUNT",
        "Plume cannot enforce a minimum share output for cross-chain settlement"
      );
    const { vault, depositMint } = configuration(ctx, input.providerReference);
    const value = amount(input.amount, 6, true);
    const rpc = createClusterRpc();
    const state = await readPlumeVault(rpc, vault, input.owner, depositMint);
    const feePayer = input.rentPayer === undefined ? input.owner : input.rentPayer;
    if (feePayer !== input.owner && !state.shareAccountExists)
      throw new SdpPlumeError(
        "DEPOSIT_REFUSED",
        `Create the wallet's Plume share token account before a sponsored mint (${state.shareAta})`
      );
    const tx = await this.build(
      "/solana/nest/mint/build-tx",
      {
        nestVaultSlug: vault.slug,
        rawAmountUsdc: Number(value.atoms),
        complianceVersion: "v2",
        finality: "standard",
        receiver: input.owner,
        feePayer,
      },
      "deposit"
    );
    return admitPlumeTransaction(rpc, {
      vault,
      depositMint,
      owner: input.owner,
      feePayer,
      atoms: value.atoms,
      canonicalAmount: value.text,
      mode: "mint",
      transactionBase64: tx.txBase64,
    });
  }

  buildVaultWithdrawal(ctx: EarnRuntimeContext, input: EarnVaultWithdrawInput) {
    return this.run("Plume buildVaultWithdrawal", () =>
      this.buildVaultWithdrawalInternal(ctx, input)
    );
  }

  private async buildVaultWithdrawalInternal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawInput
  ): Promise<EarnVaultTransactionPlan> {
    if (input.minAmountOut !== undefined)
      throw new SdpPlumeError(
        "INVALID_AMOUNT",
        "Plume cannot enforce a minimum USDC output for cross-chain settlement"
      );
    const { vault, depositMint } = configuration(ctx, input.providerReference);
    const mode = input.redemptionMode === undefined ? "standard" : input.redemptionMode;
    const value = amount(input.shares, vault.shareDecimals, mode === "instant");
    const rate = 10n ** BigInt(Math.max(0, vault.shareDecimals - vault.plumeShareDecimals));
    if (value.atoms % rate !== 0n)
      throw new SdpPlumeError(
        "INVALID_AMOUNT",
        tokenAmountRefusalMessage("shares", "too_precise", vault.plumeShareDecimals)
      );
    const rpc = createClusterRpc();
    const state = await readPlumeVault(rpc, vault, input.owner, depositMint);
    if (state.shares < value.atoms)
      throw new SdpPlumeError("WITHDRAWAL_LIMIT_EXCEEDED", "Insufficient Plume shares");
    const feePayer = input.rentPayer === undefined ? input.owner : input.rentPayer;
    const tx = await this.build(
      mode === "standard" ? vault.standardRedemptionBuildPath : "/solana/nest/redeem/build-tx",
      {
        nestVaultSlug: vault.slug,
        rawAmountNestToken: mode === "standard" ? value.atoms.toString() : Number(value.atoms),
        complianceVersion: "v1",
        owner: input.owner,
        feePayer,
      },
      "withdrawal"
    );
    return admitPlumeTransaction(rpc, {
      vault,
      depositMint,
      owner: input.owner,
      feePayer,
      atoms: value.atoms,
      canonicalAmount: value.text,
      mode,
      transactionBase64: tx.txBase64,
    });
  }

  readVaultPositions(ctx: EarnRuntimeContext, input: EarnVaultPositionInput) {
    return this.run("Plume readVaultPositions", () => this.readVaultPositionsInternal(ctx, input));
  }

  private async readVaultPositionsInternal(
    ctx: EarnRuntimeContext,
    input: EarnVaultPositionInput
  ): Promise<EarnVaultPositionSnapshot[]> {
    const refs =
      input.providerReferences.length === 0
        ? PLUME_VAULTS.filter((v) => v.cluster === currentClusterScope().cluster).map(
            (v) => v.shareMint
          )
        : input.providerReferences;
    const deployments = [...new Set(refs)].map((reference) => configuration(ctx, reference));
    const first = deployments[0];
    if (first === undefined) return [];
    const states = readPlumeVaults(
      createClusterRpc(),
      deployments.map(({ vault }) => vault),
      input.owner,
      first.depositMint
    );
    const results = await Promise.allSettled(
      deployments.map(async ({ vault, depositMint }): Promise<EarnVaultPositionSnapshot> => {
        const [readings, price] = await Promise.all([
          states,
          plumeExecutionRequest(
            `/vaults/${encodeURIComponent(vault.slug)}/price`,
            plumePriceSchema
          ),
        ]);
        const state = readings.get(vault.shareMint);
        if (state === undefined)
          throw new SdpPlumeError("VAULT_UNREADABLE", "Missing Plume vault read");
        if (state.status === "rejected") throw state.reason;
        return plumePositionSnapshot(vault, depositMint, input.owner, state.value.shares, price);
      })
    );

    const snapshots: EarnVaultPositionSnapshot[] = [];
    const failures: EarnVaultPositionReadFailure[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") snapshots.push(result.value);
      else
        failures.push({
          providerReference: deployments[index].vault.shareMint,
          cause: result.reason,
        });
    }
    const firstFailure = failures[0];
    if (firstFailure === undefined) return snapshots;
    if (snapshots.length === 0) throw firstFailure.cause;
    throw new PartialEarnVaultPositionReadError(snapshots, failures);
  }

  readVaultPositionsForOwners(ctx: EarnRuntimeContext, input: EarnVaultOwnerPositionsInput) {
    return this.run("Plume readVaultPositionsForOwners", () =>
      this.readVaultPositionsForOwnersInternal(ctx, input)
    );
  }

  private async readVaultPositionsForOwnersInternal(
    ctx: EarnRuntimeContext,
    input: EarnVaultOwnerPositionsInput
  ): Promise<EarnVaultOwnerPositionsRead> {
    if (input.holdings.length === 0) return { snapshots: [], failures: [] };
    const configured = input.holdings.map(
      ({ owner, providerReference }): PromiseSettledResult<ConfiguredHolding> => {
        try {
          return {
            status: "fulfilled",
            value: { owner, ...configuration(ctx, providerReference) },
          };
        } catch (reason) {
          return { status: "rejected", reason };
        }
      }
    );
    const holdings = configured.flatMap((holding) =>
      holding.status === "fulfilled" ? [holding.value] : []
    );
    const readIndex = new Map(holdings.map((holding, index) => [holding, index]));
    const vaults = [...new Map(holdings.map(({ vault }) => [vault.shareMint, vault])).values()];
    const first = holdings[0];
    const [reads, prices] = await Promise.all([
      first === undefined
        ? []
        : readPlumeVaultsForOwners(createClusterRpc(), holdings, first.depositMint),
      Promise.allSettled(
        vaults.map((vault) =>
          plumeExecutionRequest(`/vaults/${encodeURIComponent(vault.slug)}/price`, plumePriceSchema)
        )
      ),
    ]);
    const priceByMint = new Map(vaults.map((vault, index) => [vault.shareMint, prices[index]]));
    const results = configured.map((holding): PromiseSettledResult<EarnVaultPositionSnapshot> => {
      if (holding.status === "rejected") return holding;
      const { owner, vault, depositMint } = holding.value;
      const index = readIndex.get(holding.value);
      const read = index === undefined ? undefined : reads[index];
      const price = priceByMint.get(vault.shareMint);
      if (read === undefined || price === undefined)
        return {
          status: "rejected",
          reason: new SdpPlumeError("VAULT_UNREADABLE", "Missing Plume vault read"),
        };
      if (read.status === "rejected") return read;
      if (price.status === "rejected") return price;
      return {
        status: "fulfilled",
        value: plumePositionSnapshot(vault, depositMint, owner, read.value.shares, price.value),
      };
    });
    return toOwnerPositionsRead(
      input.holdings,
      results,
      (snapshot) => snapshot,
      (cause) =>
        new SdpPlumeError(
          "VAULT_UNREADABLE",
          `Plume could not read any of ${input.holdings.length} requested vault positions`,
          { cause }
        )
    );
  }

  readProviderSettlement(
    ctx: EarnRuntimeContext,
    input: EarnProviderSettlementInput
  ): Promise<EarnProviderSettlementCandidate> {
    return this.run("Plume readProviderSettlement", () =>
      this.readProviderSettlementInternal(ctx, input)
    );
  }

  private async readProviderSettlementInternal(
    ctx: EarnRuntimeContext,
    input: EarnProviderSettlementInput
  ): Promise<EarnProviderSettlementCandidate> {
    const { vault, depositMint } = configuration(ctx, input.providerReference);
    const schema = input.direction === "deposit" ? plumeMintStatusSchema : plumeRedeemStatusSchema;
    let result: z.output<typeof plumeMintStatusSchema>;
    try {
      result = await plumeExecutionRequest(
        `/solana/${input.direction === "deposit" ? "mint-status" : "redeem-status"}/${encodeURIComponent(input.sourceSignature)}`,
        schema
      );
    } catch (cause) {
      if (cause instanceof SdpEarnError && cause.details?.providerStatus === 404)
        return {
          sourceSignature: input.sourceSignature,
          owner: input.owner,
          destinationSignature: null,
          tokenMint: input.direction === "deposit" ? vault.shareMint : depositMint,
          programAddress:
            input.direction === "deposit" ? PLUME_PROGRAMS.oft : PLUME_PROGRAMS.messageTransmitter,
          requiredAccount: input.direction === "deposit" ? vault.oftStore : depositMint,
          phase: "processing" as const,
        };
      throw cause;
    }
    if (result.sourceSignature !== input.sourceSignature || result.owner !== input.owner)
      throw new SdpPlumeError(
        "VAULT_UNREADABLE",
        "Plume status belongs to a different source transaction or wallet"
      );
    const destinationSignature =
      result.destinationSignature === "" ? null : result.destinationSignature;
    return {
      sourceSignature: input.sourceSignature,
      owner: input.owner,
      destinationSignature,
      tokenMint: input.direction === "deposit" ? vault.shareMint : depositMint,
      programAddress:
        input.direction === "deposit" ? PLUME_PROGRAMS.oft : PLUME_PROGRAMS.messageTransmitter,
      requiredAccount: input.direction === "deposit" ? vault.oftStore : depositMint,
      phase: result.recoveryRequired ? ("recovery_required" as const) : ("processing" as const),
    };
  }

  private async build(
    path: string,
    body: Record<string, string | number>,
    direction: "deposit" | "withdrawal"
  ) {
    try {
      return await plumeExecutionRequest(path, plumeTransactionSchema, body);
    } catch (cause) {
      if (cause instanceof SdpEarnError) {
        if (cause.details?.providerStatus === 403 && direction === "deposit")
          throw new SdpPlumeError(
            "COMPLIANCE_APPROVAL_REQUIRED",
            "Plume has not approved this wallet for deposits"
          );
        if (cause.code === "BAD_REQUEST")
          throw new SdpPlumeError(
            direction === "deposit" ? "DEPOSIT_REFUSED" : "WITHDRAW_REFUSED",
            "Plume refused this transaction; refresh the vault's eligibility and redemption availability"
          );
      }
      throw new SdpPlumeError("VAULT_UNREADABLE", "Plume transaction could not be built", {
        cause,
      });
    }
  }
}

function plumePositionSnapshot(
  vault: PlumeVaultDeployment,
  depositMint: string,
  owner: string,
  shareAtoms: bigint,
  price: z.output<typeof plumePriceSchema>
): EarnVaultPositionSnapshot {
  const shares = formatDecimalAmount(shareAtoms, vault.shareDecimals);
  return {
    providerReference: vault.shareMint,
    owner,
    cluster: vault.cluster,
    shares,
    withdrawableShares: shares,
    tokenMint: depositMint,
    shareMint: vault.shareMint,
    tokenValue: multiplyDecimalAmounts(shares, decimalStringFromNumber(price.price)),
  };
}

async function plumeExecutionRequest<T>(
  path: string,
  schema: z.ZodType<T>,
  body?: Record<string, string | number>
): Promise<T> {
  assertPlumeOperationActive();
  return plumeRequest(path, schema, body);
}
