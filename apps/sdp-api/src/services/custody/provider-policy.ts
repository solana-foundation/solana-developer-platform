import { custodyClusterConfig } from "@sdp/custody/cluster-config";
import { denormalizeFireblocksWalletId } from "@sdp/custody/provider-wallet-ids";
import {
  type FireblocksOperationResults,
  type FireblocksPolicyEnvelope,
  fireblocksRuleScope,
  fireblocksUngatedRuleJudged,
  inspectFireblocksPolicy,
  inspectFireblocksSigningPolicy,
  type PolicyResult,
  readFireblocksPolicy,
  worstPolicyResult,
} from "@sdp/custody/providers/fireblocks/policy";
import { readPrivyWalletPolicy } from "@sdp/custody/providers/privy/policy";
import type { CustodyProvisioningRuntime } from "@sdp/custody/shared/runtime";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { ProviderPolicyCheck } from "@sdp/types/custody";
import { wellKnownMint } from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import { getDb } from "@/db/client";
import { mapWithConcurrency } from "@/lib/concurrency";
import { getLogger } from "@/runtime/logger";
import { createSystemAuditService } from "@/services/audit.service";
import { createCredentialSecretStore } from "@/services/credential-secret-store";
import { connectionTransferAsset } from "@/services/custody/signing/admitted-transfer-proposer";
import {
  CustodyPolicyStore,
  type PolicyCheckScope,
  type PolicyCheckTarget,
} from "@/services/stores/custody-policy.store";
import type { Env } from "@/types/env";
import { parseByokCredential } from "./byok-credential";

const policyRuntime: CustodyProvisioningRuntime = {
  fetch: (input, init) => globalThis.fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/** A batch claims up to 25 wallets; at most this many provider reads run at once. */
const PROVIDER_READ_CONCURRENCY = 5;

/**
 * One wallet's observation. A Fireblocks wallet also carries each operation's own
 * verdict, which the log and audit entry record; the wallet stores only the worst.
 */
type WalletPolicyResult = { result: PolicyResult; operations?: FireblocksOperationResults };

/** All policy failures are observations, never permission to sign or reasons to block setup. */
async function inspectBatch(
  env: Env,
  targets: PolicyCheckTarget[]
): Promise<Array<{ target: PolicyCheckTarget } & WalletPolicyResult>> {
  const credentials = new Map<string, ReturnType<typeof loadCredential>>();
  const policies = new Map<string, ReturnType<typeof readFireblocksPolicy>>();
  const nativeAsset = custodyClusterConfig().fireblocks.nativeAsset;
  async function loadCredential(target: PolicyCheckTarget) {
    const payload = await createCredentialSecretStore(env, target.storage_backend).read({
      orgId: target.organization_id,
      stored: {
        storageBackend: target.storage_backend,
        secretRef: target.secret_ref ?? undefined,
        secretVersionRef: target.secret_version_ref ?? undefined,
        encryptedSecretPayload: target.encrypted_secret_payload ?? undefined,
      },
    });
    return parseByokCredential(target.provider, payload);
  }
  /** The Transfer verdict, with the USDC asset resolved only when a rule needs it. */
  const transferVerdict = async (
    policy: FireblocksPolicyEnvelope,
    vaultId: string,
    target: PolicyCheckTarget,
    credential: Extract<Awaited<ReturnType<typeof loadCredential>>, { provider: "fireblocks" }>
  ): Promise<PolicyResult> => {
    // Rules naming the native asset (or any asset) decide the result on their
    // own; the USDC asset id only matters when a rule names some other asset,
    // which may be the USDC rule the wallet's coverage question turns on.
    const native = inspectFireblocksPolicy(policy, vaultId, [nativeAsset]);
    const scope = fireblocksRuleScope(policy, vaultId, [nativeAsset]);
    if (scope === "native") return native;
    if (scope === "unknown") {
      // A rule the asset list cannot name may still let the credential move
      // funds alone, so absence is not proven; re-judging without an asset
      // list keeps every finding the readable rules prove.
      return inspectFireblocksPolicy(policy, vaultId, null);
    }
    // An ungated rule the native list already judged (the native asset or a
    // wildcard) proves the credential can move funds alone; no token catalogue
    // can revise that finding, so report it before the optional USDC
    // resolution can fail. A missing reading with no rule judged — an
    // unrelated asset's allow rule — waits for the combined check.
    if (fireblocksUngatedRuleJudged(policy, vaultId, [nativeAsset])) return native;
    const mint = wellKnownMint("USDC", currentClusterScope().cluster);
    if (!mint) throw new Error("No canonical USDC mint for this cluster");
    const usdc = await connectionTransferAsset(
      {
        connectionId: target.custody_connection_id,
        providerCredentialId: target.provider_credential_id,
        credentialVersion: target.credential_version,
        credential: {
          provider: credential.provider,
          apiKey: credential.apiKey,
          apiSecretPem: credential.apiSecretPem,
        },
      },
      address(mint)
    );
    if (usdc === null) throw new Error("USDC is not uniquely supported on this Solana network");
    // The native and USDC rules must be judged together: an allow rule without
    // limits on either asset means the credential can move funds alone, and a
    // gated rule on one asset must not hide an ungated rule on the other.
    return inspectFireblocksPolicy(policy, vaultId, [nativeAsset, usdc.assetId]);
  };
  const inspect = async (target: PolicyCheckTarget): Promise<WalletPolicyResult> => {
    try {
      let credentialRead = credentials.get(target.provider_credential_id);
      if (!credentialRead) {
        credentialRead = loadCredential(target);
        credentials.set(target.provider_credential_id, credentialRead);
      }
      const credential = await credentialRead;
      if (credential.provider === "privy") {
        return { result: await readPrivyWalletPolicy(credential, target.wallet_id) };
      }
      let policyRead = policies.get(target.provider_credential_id);
      if (!policyRead) {
        policyRead = readFireblocksPolicy(policyRuntime, credential);
        policies.set(target.provider_credential_id, policyRead);
      }
      const policy = await policyRead;
      if ("error" in policy) return { result: policy.error };
      // The read returns the parsed policy envelope; every judgement below walks
      // it without parsing the payload again.
      const vaultId = denormalizeFireblocksWalletId(target.wallet_id);
      // Transfers, RAW signing and program calls are judged apart: SDP signs
      // recurring payments, batches and Earn as program calls and never sends RAW,
      // which is judged because a bare RAW allow lets the credential sign alone. Their verdicts
      // read only the policy already in hand, so a failed USDC catalogue read
      // leaves Transfer unknown without hiding missing signing coverage.
      const signing = inspectFireblocksSigningPolicy(policy.value, vaultId, [nativeAsset]);
      let transfer: PolicyResult;
      try {
        transfer = await transferVerdict(policy.value, vaultId, target, credential);
      } catch (error) {
        transfer = inspectionFailed(target, error);
      }
      const operations: FireblocksOperationResults = { transfer, ...signing };
      return { result: worstPolicyResult(Object.values(operations)), operations };
    } catch (error) {
      return { result: inspectionFailed(target, error) };
    }
  };
  // One Privy read per wallet, one Fireblocks policy read per credential. The bound keeps
  // a slow provider from holding the whole batch open for minutes. The inspect closure
  // observes every failure, so the bounded map cannot reject.
  const results = await mapWithConcurrency(targets, PROVIDER_READ_CONCURRENCY, inspect);
  return results.map((observation, index) => ({
    // SAFETY: mapWithConcurrency returns one result per target in input order.
    target: targets[index] as PolicyCheckTarget,
    ...observation,
  }));
}

/**
 * A credential-store or provider read failure is an observation, not proof of
 * absence. The error's class tells a credential-store failure from a provider
 * read failure; provider bodies, credentials, secrets and policy contents are
 * never logged.
 */
function inspectionFailed(target: PolicyCheckTarget, error: unknown): PolicyResult {
  getLogger().warn(
    {
      event: "sdp_api_custody_provider_policy_inspect_failed",
      organizationId: target.organization_id,
      projectId: target.project_id,
      custodyConnectionId: target.custody_connection_id,
      custodyWalletId: target.id,
      provider: target.provider,
      errorClass: error instanceof Error ? error.name : typeof error,
    },
    "Custody provider policy inspection failed"
  );
  return { status: "unknown", reason: "provider_unavailable" };
}

/** Each operation's status and reason, for the log line and the audit entry. */
function operationStatuses(operations: FireblocksOperationResults) {
  return Object.fromEntries(
    Object.entries(operations).map(([operation, { status, reason }]) => [
      operation,
      { status, reason },
    ])
  );
}

async function checkPolicies(env: Env, scope: PolicyCheckScope) {
  const audit = createSystemAuditService(env);
  const targets = await new CustodyPolicyStore(getDb(env)).claim(scope, 25);
  const results = await inspectBatch(env, targets);
  for (const { target, result, operations } of results) {
    const check: ProviderPolicyCheck = { ...result, checkedAt: new Date().toISOString() };
    // The ledger keeps observations that change the picture: a changed
    // observation and its audit entry commit in one audited write, which holds
    // the ledger's writer lock. An unchanged hourly repeat records outside that
    // write — it refreshes the wallet silently while the log line stays hourly.
    const changed =
      target.previous_status !== check.status ||
      target.previous_reason !== check.reason ||
      target.previous_credential_id !== target.provider_credential_id;
    const recorded = changed
      ? await audit.logSystemWithin(async (tx) => {
          const saved = await new CustodyPolicyStore(tx).record(target, check);
          return {
            result: saved,
            entry: saved
              ? {
                  organizationId: target.organization_id,
                  action: "check",
                  resourceType: "custody_connection",
                  resourceId: target.custody_connection_id,
                  metadata: {
                    event: "custody_provider_policy_checked",
                    projectId: target.project_id,
                    walletId: target.id,
                    provider: target.provider,
                    environment: scope.environment,
                    ...check,
                    operations: operations ? operationStatuses(operations) : undefined,
                  },
                  status: "success",
                }
              : null,
          };
        })
      : await new CustodyPolicyStore(getDb(env)).record(target, check);
    if (recorded)
      getLogger().info(
        {
          event: "sdp_api_custody_provider_policy_checked",
          organizationId: target.organization_id,
          projectId: target.project_id,
          custodyConnectionId: target.custody_connection_id,
          custodyWalletId: target.id,
          provider: target.provider,
          environment: scope.environment,
          policyStatus: check.status,
          policyMissing: check.status === "missing" ? 1 : 0,
          reason: check.reason,
          operations: operations ? operationStatuses(operations) : undefined,
        },
        "Custody provider policy observation"
      );
  }
}

export async function checkDueProviderPolicies(env: Env): Promise<void> {
  await checkPolicies(env, { environment: currentClusterScope().environment });
}
