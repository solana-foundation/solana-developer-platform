/**
 * The only API implementation boundary consumed by @sdp/api-integration.
 * Keep this facade intentionally small and integration-test specific.
 */

import { DVP_SWAP_PROGRAM_PROGRAM_ADDRESS } from "@sdp/dvp";
import { supportsVaultDirect } from "@sdp/earn/capabilities";
import { createKoraAdapter, KORA_ENV_KEYS, resolveKoraEndpoint } from "@sdp/fee-payment";
import { KoraAdapter } from "@sdp/fee-payment/kora.adapter";
import { hashString } from "@sdp/payments/hash";
import { createClusterRpc } from "@sdp/rpc/factory";
import { runInClusterScope } from "@sdp/rpc/scope";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { EARN_PROVIDERS } from "@sdp/types/provider-access";
import { type Address, unwrapOption } from "@solana/kit";
import { KoraClient } from "@solana/kora";
import {
  fetchMaybeSubscriptionAuthority,
  findSubscriptionAuthorityPda,
} from "@solana/subscriptions";
import {
  fetchMaybeToken,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { closeDatabasePools, getDb } from "@/db/client";
import { runWithSystemDatabaseIdentity } from "@/db/identity";
import { createPostgresEarnRepository } from "@/db/repositories/earn.repository.postgres";
import { SponsorshipBudgetRepository } from "@/db/repositories/sponsorship-budget.repository";
import { app } from "@/index";
import { runAsMoneyPrincipal } from "@/lib/money-principal";
import { runInEachClusterScope, runInEnvironmentClusterScope } from "@/runtime/cluster-scope-runs";
import { closeAllRedisClients, createKVStoreSet } from "@/runtime/kv-redis";
import { createSigningService } from "@/services/custody/signing.service";
import { resolveEarnExecutionClient } from "@/services/earn/execution-registry";
import { createVaultDeadline } from "@/services/earn/vault-deadline";
import {
  buildWalletDepositTransaction,
  buildWalletWithdrawalTransaction,
} from "@/services/earn/vault-wallet.service";
import { createMosaicService } from "@/services/issuance/mosaic";
import { reconcileEarnVaultMovements } from "@/services/jobs/reconcile-earn-vault-movements";
import {
  type CollectDueDirectSubscriptionsResult,
  collectDueDirectSubscriptions,
} from "@/services/jobs/collect-direct-subscriptions";
import {
  type ReconcileSubscriptionsResult,
  reconcileSubscriptions,
} from "@/services/jobs/reconcile-subscriptions";
import { trackPendingTransfers } from "@/services/jobs/track-pending-transfers";
import {
  type RevokeIdleSubscriptionAuthoritiesResult,
  revokeIdleSubscriptionAuthorities,
} from "@/services/payments/recurring-payments/authority-revocation";
import { createOrgSignerForCustodyWallet } from "@/services/solana/signer";
import { CustodyConfigStore, type CustodyWallet } from "@/services/stores/custody-config.store";
import { TEST_ORG, TEST_USER } from "@/test/fixtures/organizations";
import {
  TEST_PROJECT,
  TEST_PROJECT_API_KEY,
  TEST_PROJECT_CACHED_KEY,
} from "@/test/fixtures/tokens";
import { ensureTestClerkIssuer, signTestClerkJwt } from "@/test/helpers/clerk";
import { unauditedConfigRecorder } from "@/test/helpers/custody-config-recorder";
import { reconcileOperations } from "@/test/helpers/reconcile-operations";
import { seedTestDatabase } from "@/test/mocks/db";
import type { Env } from "@/types/env";

export type ApiTestEnv = Env;
export type ApiTestCustodyWallet = CustodyWallet;

export const apiTestSupport = {
  app,
  buildWalletDepositTransaction,
  buildWalletWithdrawalTransaction,
  closeAllRedisClients,
  closeDatabasePools,
  createKoraAdapter,
  createKVStoreSet,
  createMosaicService,
  createOrgSignerForCustodyWallet,
  createPostgresEarnRepository,
  createSigningService,
  createVaultDeadline,
  CustodyConfigStore,
  ensureTestClerkIssuer,
  DVP_SWAP_PROGRAM_PROGRAM_ADDRESS,
  EARN_PROVIDERS,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getDb,
  hashString,
  KORA_ENV_KEYS,
  KoraAdapter,
  KoraClient,
  resolveEarnExecutionClient,
  resolveKoraEndpoint,
  runAsMoneyPrincipal,
  seedTestDatabase,
  signTestClerkJwt,
  supportsVaultDirect,
  TOKEN_PROGRAM_ADDRESS,
  SponsorshipBudgetRepository,
  TEST_ORG,
  TEST_PROJECT,
  TEST_PROJECT_API_KEY,
  TEST_PROJECT_CACHED_KEY,
  TEST_USER,
  unauditedConfigRecorder,
  /** Run real async execution and ledger settlement in the worker's identity and cluster scope. */
  runEarnWorkers: (env: Env, environment: SdpEnvironment) =>
    runWithSystemDatabaseIdentity("integration:earn-workers", () =>
      runInEnvironmentClusterScope(environment, async () => {
        await reconcileOperations(env);
        await reconcileEarnVaultMovements(env);
        await reconcileOperations(env);
      })
    ),
  /** One run of the collect-subscriptions cron, as the worker runs it, per cluster. */
  collectDueDirectSubscriptions: async (env: Env, now: Date) => {
    const results: CollectDueDirectSubscriptionsResult[] = [];
    await runInEachClusterScope(async () => {
      results.push(await collectDueDirectSubscriptions(env, now));
    });
    return results;
  },
  /** One run of the reconcile-subscriptions cron, as the worker runs it, per cluster. */
  reconcileSubscriptions: async (env: Env) => {
    const results: ReconcileSubscriptionsResult[] = [];
    await runInEachClusterScope(async () => {
      results.push(await reconcileSubscriptions(env));
    });
    return results;
  },
  /** One run of the revoke-subscription-authorities cron, as the worker runs it, per cluster. */
  revokeIdleSubscriptionAuthorities: async (env: Env, now: Date) => {
    const results: RevokeIdleSubscriptionAuthoritiesResult[] = [];
    await runInEachClusterScope(async () => {
      results.push(await revokeIdleSubscriptionAuthorities(env, now));
    });
    return results.reduce(
      (total, result) => ({
        revoked: total.revoked + result.revoked,
        recovered: total.recovered + result.recovered,
        failed: total.failed + result.failed,
        skipped: total.skipped + result.skipped,
      }),
      { revoked: 0, recovered: 0, failed: 0, skipped: 0 }
    );
  },
  /**
   * A Sandbox wallet's Subscriptions authority for a Token-program mint, and the delegate its token
   * account names, read through the cluster RPC.
   */
  readSubscriptionDelegation: (owner: Address, mint: Address) =>
    runInClusterScope({ projectId: null, environment: "sandbox" }, async () => {
      const rpc = createClusterRpc();
      const [[authority], [tokenAccount]] = await Promise.all([
        findSubscriptionAuthorityPda({ user: owner, tokenMint: mint }),
        findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS }),
      ]);
      const [authorityAccount, token] = await Promise.all([
        fetchMaybeSubscriptionAuthority(rpc, authority, { commitment: "confirmed" }),
        fetchMaybeToken(rpc, tokenAccount, { commitment: "confirmed" }),
      ]);
      return {
        authority,
        authorityOpen: authorityAccount.exists,
        delegate: token.exists ? unwrapOption(token.data.delegate) : null,
        /** What the delegate may still spend (HOO-2339: 0 between collections). */
        delegatedAmount: token.exists ? token.data.delegatedAmount : null,
      };
    }),
  // Runs the job as cron/runner.ts does, under the system identity: the
  // integration suite has no default identity, and the job's audited batch
  // settle (APE-425) refuses to run without one.
  trackPendingTransfers: (env: Env) =>
    runWithSystemDatabaseIdentity("cron:track-pending-transfers", () =>
      runInEachClusterScope(() => trackPendingTransfers(env))
    ),
};
