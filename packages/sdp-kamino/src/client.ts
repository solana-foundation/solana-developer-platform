import { KaminoEarnClient } from "@sdp/earn/providers/kamino/client";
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
  EarnVaultWithdrawQuote,
  EarnVaultWithdrawQuoteInput,
  EarnVaultWithdrawQuoteProvider,
} from "@sdp/earn/types";
import { KAMINO_KVAULT_PROGRAM_IDS } from "@sdp/types/kamino-programs";
import { CLUSTER_BY_SDP_ENVIRONMENT, type SolanaCluster } from "@sdp/types/well-known-tokens";
import { type Address, address, createNoopSigner } from "@solana/kit";
import { SdpKaminoError } from "./errors";
import { permittedPlanPrograms } from "./guards";
import { createKaminoReadRpc, createKaminoRpc } from "./rpc";
import {
  buildKaminoDepositPlan,
  buildKaminoWithdrawPlan,
  discoverKaminoPositionVaults,
  quoteKaminoDeposit,
  quoteKaminoWithdraw,
  readKaminoPositions,
  readKaminoPositionsForOwners,
} from "./sdk";
import type { KaminoInstructionPlan, KaminoPosition, KaminoRuntime } from "./types";

/** Convert the kit-native plan to the dependency-free Earn wire contract. */
export function toEarnVaultTransactionPlan(plan: KaminoInstructionPlan): EarnVaultTransactionPlan {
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
    lookupTableIfOversized: plan.lookupTableIfOversized,
    assetIdentity: {
      depositTokenMint: String(plan.assetIdentity.depositTokenMint),
      shareMint: String(plan.assetIdentity.shareMint),
    },
    // These are the mint-scale amounts the instructions actually encode. The
    // API ledgers this shape; dropping it reintroduces raw-request drift.
    accepted: { ...plan.accepted },
    ...(plan.createsShareAccount === undefined
      ? {}
      : { createsShareAccount: plan.createsShareAccount }),
  };
}

/**
 * Kamino as an EXECUTING provider: the catalogue client plus the vault-direct
 * capability, money-in AND money-out (`EarnVaultWithdrawProvider`), and the
 * live quote for each direction (`EarnVaultDepositQuoteProvider`,
 * `EarnVaultWithdrawQuoteProvider`; the latter extends the withdraw one).
 *
 * Lives here rather than in `@sdp/earn` so that package keeps its single
 * `@sdp/types` dependency — its hourly catalogue cron runs in both environments
 * and must never load klend-sdk. The arrow points inward: `@sdp/kamino` depends
 * on `@sdp/earn`, never the reverse.
 *
 * Registered by the API's execution registry, which prefers this class over the
 * catalogue-only `KaminoEarnClient` when a route needs to move money. Callers
 * still discover each capability with `supportsVaultDirect` /
 * `supportsVaultWithdraw` / `supportsVaultDepositQuote` /
 * `supportsVaultWithdrawQuote`, never a provider-id check.
 */
export class KaminoVaultDirectClient
  extends KaminoEarnClient
  implements
    EarnVaultDepositQuoteProvider,
    EarnVaultWithdrawQuoteProvider,
    EarnVaultOwnerBatchProvider
{
  /**
   * Where a PROVEN RPC endpoint comes from and how its operation is bounded.
   *
   * Injected rather than read from `ctx.env.SOLANA_RPC_URL` directly, because
   * that variable is PROCESS-level while the cluster is PER-REQUEST: syncing the
   * sandbox environment inside a production deployment reaches this code with a
   * MAINNET url. The API must prove the resolved URL's genesis before returning
   * it. Keeping that resolver inside `runtime` makes proof a class invariant for
   * deposit, positions, and future chain capabilities rather than something a
   * route has to remember.
   */
  constructor(
    private readonly resolveProvenRpcUrl: EarnProvenRpcResolver,
    private readonly runOperation: EarnVaultOperationRunner
  ) {
    super();
  }

  private async runtime(ctx: EarnRuntimeContext): Promise<KaminoRuntime> {
    const cluster = CLUSTER_BY_SDP_ENVIRONMENT[ctx.environment];
    const rpcUrl = await this.resolveProvenRpcUrl(ctx, cluster);
    if (!rpcUrl.trim()) {
      throw new SdpKaminoError(
        "VAULT_UNREADABLE",
        `No Solana RPC endpoint configured for ${cluster}; Kamino cannot build a transaction.`
      );
    }
    return { cluster, rpcUrl };
  }

  /** Every chain capability enters through this proof-then-deadline boundary. */
  private async withRuntime<T>(
    ctx: EarnRuntimeContext,
    label: string,
    operation: (runtime: KaminoRuntime, assertActive: () => void) => Promise<T>
  ): Promise<T> {
    return this.runOperation(label, async (assertActive) => {
      // Endpoint resolution/proof and provider work are one operation, so they
      // consume one deadline rather than receiving independent budgets.
      const runtime = await this.runtime(ctx);
      assertActive();
      return operation(runtime, assertActive);
    });
  }

  /**
   * Participants arrive as ADDRESSES, not signers: custody lives in the API and
   * a private key must never reach a provider client. klend-sdk needs a signer
   * shaped object to place the account correctly, so a noop signer stands in.
   * It contributes the right address and role and signs nothing; the API
   * attaches the real signature later, where kit matches by address.
   *
   * Used for the owner AND for a sponsored rent payer. The rent payer's
   * signature is supplied by the paymaster after compilation, so a noop signer
   * is not a placeholder there but the correct final shape.
   */
  private participant(value: string) {
    return createNoopSigner(address(value));
  }

  /**
   * See `EarnVaultDirectProvider.sponsoredPrograms`. Returns the same set
   * `assertPlanTargetsCluster` enforces on this client's output, so what is
   * declared to a paymaster cannot drift from what is actually emitted.
   */
  sponsoredPrograms(cluster: SolanaCluster): readonly string[] {
    return [...permittedPlanPrograms(cluster)];
  }

  /**
   * The live quote a deposit floor is derived from (`supportsVaultDepositQuote`).
   *
   * A READ through the same proof-then-deadline boundary as every chain call;
   * it takes no floor and moves nothing. Blocking conditions come back in
   * `blockingIssues` rather than as a thrown error, because "the vault would
   * clamp this to its cap" is part of the answer, not a failure to answer.
   * The slot is read here once, the same rule the exit and position reads apply.
   */
  async quoteVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositQuoteInput
  ): Promise<EarnVaultDepositQuote> {
    const { issues, ...quote } = await this.withRuntime(
      ctx,
      "Quoting the vault deposit",
      async (runtime, assertActive) => {
        const slot = await createKaminoRpc(runtime.rpcUrl).getSlot().send();
        assertActive();
        return quoteKaminoDeposit(
          runtime,
          { vault: address(input.providerReference), amount: input.amount, slot },
          assertActive
        );
      }
    );
    return { ...quote, blockingIssues: issues };
  }

  async buildVaultDeposit(
    ctx: EarnRuntimeContext,
    input: EarnVaultDepositInput
  ): Promise<EarnVaultTransactionPlan> {
    const plan = await this.withRuntime(
      ctx,
      "Building the vault deposit",
      (runtime, assertActive) =>
        buildKaminoDepositPlan(
          runtime,
          {
            vault: address(input.providerReference),
            owner: this.participant(input.owner),
            amount: input.amount,
            ...(input.rentPayer === undefined
              ? {}
              : { rentPayer: this.participant(input.rentPayer) }),
            ...(input.minSharesOut === undefined ? {} : { minSharesOut: input.minSharesOut }),
          },
          assertActive
        )
    );
    return toEarnVaultTransactionPlan(plan);
  }

  /** Both deposit and deposit_with_min_shares_out use this account table. */
  depositSource(cluster: SolanaCluster) {
    return { programAddress: KAMINO_KVAULT_PROGRAM_IDS[cluster], name: "user_token_ata", slot: 6 };
  }

  /**
   * The money-OUT half (`EarnVaultWithdrawProvider`), implemented LAST on
   * purpose, after the builder preserved the complete instruction sequence,
   * carried the vault lookup table, and verified the encoded share quantity.
   * Implementing it is what flips `supportsVaultWithdraw` to true, so the
   * order of that work was the mechanism keeping the exit route closed while
   * the complete transaction could still be built incorrectly (PRO-1702).
   *
   * The slot is read here once, the same rule `readVaultPositions` applies to a page.
   */
  async buildVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawInput
  ): Promise<EarnVaultTransactionPlan> {
    if (input.minAmountOut !== undefined) {
      throw new SdpKaminoError(
        "WITHDRAW_REFUSED",
        "Kamino withdrawals cannot enforce minAmountOut on chain. The withdrawal quote is " +
          "an estimate, not a guaranteed payout; this requested floor cannot be honored."
      );
    }
    const plan = await this.withRuntime(
      ctx,
      "Building the vault withdrawal",
      async (runtime, assertActive) => {
        const slot = await createKaminoRpc(runtime.rpcUrl).getSlot().send();
        assertActive();
        return buildKaminoWithdrawPlan(
          runtime,
          {
            vault: address(input.providerReference),
            owner: this.participant(input.owner),
            shares: input.shares,
            ...(input.rentPayer === undefined
              ? {}
              : { rentPayer: this.participant(input.rentPayer) }),
            slot,
          },
          assertActive
        );
      }
    );
    return toEarnVaultTransactionPlan(plan);
  }

  /**
   * The live exit quote (`supportsVaultWithdrawQuote`), the exit twin of
   * `quoteVaultDeposit` with the same posture: a read, blocking conditions
   * returned as data. The estimate prices each redemption separately.
   * kvault accepts only a share amount and enforces no payout floor.
   */
  async quoteVaultWithdrawal(
    ctx: EarnRuntimeContext,
    input: EarnVaultWithdrawQuoteInput
  ): Promise<EarnVaultWithdrawQuote> {
    const { issues, ...quote } = await this.withRuntime(
      ctx,
      "Quoting the vault withdrawal",
      async (runtime, assertActive) => {
        const slot = await createKaminoRpc(runtime.rpcUrl).getSlot().send();
        assertActive();
        return quoteKaminoWithdraw(
          runtime,
          { vault: address(input.providerReference), shares: input.shares, slot },
          assertActive
        );
      }
    );
    return { ...quote, blockingIssues: issues };
  }

  /**
   * Reads every requested vault against ONE slot, so a multi-position page is
   * priced consistently rather than drifting between reads.
   *
   * An empty reference list discovers owner-held vaults from the on-chain
   * kvault program, not the curated deposit catalogue: a visibility or TVL
   * gate may stop new money without hiding an existing position.
   *
   * A vault that fails to read fails the WHOLE snapshot. Returning every other
   * vault would make the failed holding indistinguishable from no holding at
   * all; a partial portfolio is not a truthful portfolio.
   */
  async readVaultPositions(
    ctx: EarnRuntimeContext,
    input: EarnVaultPositionInput
  ): Promise<EarnVaultPositionSnapshot[]> {
    return this.withRuntime(ctx, "Reading vault positions", async (runtime, assertActive) => {
      const owner: Address = address(input.owner);
      const readAllHoldings = input.providerReferences.length === 0;
      const providerReferences = readAllHoldings
        ? await discoverKaminoPositionVaults(runtime, owner, assertActive)
        : input.providerReferences;
      assertActive();
      if (providerReferences.length === 0) return [];

      // One shared slot makes the page internally consistent. The client carries
      // the same transport deadline as every nested Kamino SDK read below.
      const slot = await createKaminoReadRpc(runtime.rpcUrl).getSlot().send();
      assertActive();

      const results = await readKaminoPositions(
        runtime,
        { vaults: providerReferences, owner, slot },
        assertActive
      );

      const failures = results.flatMap((result, index) =>
        result.status === "rejected"
          ? [{ providerReference: providerReferences[index], cause: result.reason }]
          : []
      );
      if (failures.length > 0) {
        throw new SdpKaminoError(
          "VAULT_UNREADABLE",
          `Kamino could not read ${failures.length} of ${providerReferences.length} requested ` +
            "vault positions; refusing to return a partial portfolio.",
          {
            cause: new AggregateError(
              failures.map(({ providerReference, cause }) =>
                cause instanceof Error
                  ? new Error(`Kamino vault ${providerReference} read failed`, { cause })
                  : new Error(`Kamino vault ${providerReference} read failed: ${String(cause)}`)
              ),
              "Kamino vault position reads failed"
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
        // Exact reads serialize zero canonically as "0". A full-portfolio read
        // reports holdings, while an explicitly requested vault may still return
        // a truthful zero balance.
        if (readAllHoldings && position.shares === "0") return [];
        return [toEarnVaultPositionSnapshot(position)];
      });
    });
  }

  async readVaultPositionsForOwners(
    ctx: EarnRuntimeContext,
    input: EarnVaultOwnerPositionsInput
  ): Promise<EarnVaultOwnerPositionsRead> {
    return this.withRuntime(ctx, "Reading vault positions", async (runtime, assertActive) => {
      const read: EarnVaultOwnerPositionsRead = { snapshots: [], failures: [] };
      if (input.holdings.length === 0) return read;

      const slot = await createKaminoReadRpc(runtime.rpcUrl).getSlot().send();
      assertActive();
      const results = await readKaminoPositionsForOwners(
        runtime,
        {
          holdings: input.holdings.map(({ owner, providerReference }) => ({
            owner,
            vault: providerReference,
          })),
          slot,
        },
        assertActive
      );
      results.forEach((result, index) => {
        if (result.status === "fulfilled") {
          read.snapshots.push(toEarnVaultPositionSnapshot(result.value));
        } else {
          const { owner, providerReference } = input.holdings[index];
          read.failures.push({ owner, providerReference, cause: result.reason });
        }
      });
      if (read.snapshots.length === 0) {
        throw new SdpKaminoError(
          "VAULT_UNREADABLE",
          `Kamino could not read any of ${input.holdings.length} requested vault positions.`,
          { cause: read.failures[0]?.cause }
        );
      }
      return read;
    });
  }
}

function toEarnVaultPositionSnapshot(position: KaminoPosition): EarnVaultPositionSnapshot {
  const snapshot: EarnVaultPositionSnapshot = {
    providerReference: String(position.vault),
    owner: String(position.owner),
    cluster: position.cluster,
    shares: position.shares,
    withdrawableShares: position.withdrawableShares,
    tokenMint: String(position.tokenMint),
    shareMint: String(position.sharesMint),
  };
  if (position.tokenValue !== undefined) snapshot.tokenValue = position.tokenValue;
  return snapshot;
}
