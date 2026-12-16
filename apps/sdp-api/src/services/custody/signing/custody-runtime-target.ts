import { hasCustodyDefinition, proposesInsteadOfSigning } from "@sdp/custody/client";
import type { CreatedWallet } from "@sdp/custody/provider";
import { SigningError } from "@sdp/custody/signing";
import {
  CUSTODY_PROVIDER_CAPABILITIES,
  CUSTODY_PROVIDERS,
  type CustodyConnectionCheckStatus,
  type CustodyConnectionLifecycle,
  type CustodyMode,
  type CustodyProvider,
  type CustodyWalletPurpose,
  type CustodyWalletStatus,
  isByokCustodyProvider,
  isProviderCredentialRevoked,
  type ProviderCredentialStatus,
  type ProviderPolicyCheck,
} from "@sdp/types/custody";
import type { CustodyAsyncTransactionBinding } from "@sdp/types/custody-async-transactions";
import type { MovementId, WaistMovement } from "@sdp/types/movements";
import type { OperationProposalBinding } from "@sdp/types/operations";
import type { OrganizationProviderAvailabilityResponse } from "@sdp/types/provider-access";
import { SDP_RAMP_PROVIDER_MATURITY, type SdpModule } from "@sdp/types/release-channels";
import type { SafeProxyProvider } from "@sdp/types/safe-proxy";
import type { Address, TransactionSigner } from "@solana/kit";
import type { Context } from "hono";
import type { DatabaseClient } from "@/db/client";
import { currentDatabaseIdentity } from "@/db/identity";
import { isCustodyWalletRequestRecorded } from "@/db/postgres-utils";
import {
  AppError,
  badRequest,
  conflict,
  internalError,
  notFound,
  providerUnavailable,
} from "@/lib/errors";
import { isCustodyProviderAvailable } from "@/lib/feature-flags";
import {
  decideMovement,
  decideWalletPurpose,
  type MoneyAdmissionDecision,
  readMovementFactsWith,
} from "@/lib/money-admission";
import { getLogger } from "@/runtime/logger";
import { logEvent } from "@/runtime/money-path-events";
import { AuditService } from "@/services/audit.service";
import { byokCredentialRef } from "@/services/custody/byok-credential";
import { asyncExecutionAction, custodyExecutionMode } from "@/services/custody/execution-mode";
import { trackFireblocksProposals } from "@/services/custody/fireblocks-proposal-tracking";
import { managedSignerFactory } from "@/services/custody/managed-custody";
import { privyWalletExternalId } from "@/services/custody/managed-wallets";
import {
  asyncTransactionsFor,
  createWalletWithCredential,
  type WalletSignerFactory,
  walletSignerFactory,
} from "@/services/custody/signing/admitted-signer";
import {
  type AdmissionContext,
  admissionCheck,
  assertWalletMovementAdmitted,
  type SignerCredentialBinding,
} from "@/services/custody/signing/signer-admission";
import {
  validateSigningSetup,
  type WalletSigningSetup,
} from "@/services/custody/wallet-signing-mode";
import { assertCustodyProviderCanCreateWallet } from "@/services/custody-provider-lifecycle.service";
import {
  assertCustodyProviderEntitled,
  assertManagedCustodyUseAllowed,
  custodyProviderNotInReleaseChannel,
  getProviderAvailability,
  isCustodyProviderEntitled,
  isManagedCustodyUseAllowed,
} from "@/services/provider-availability.service";
import type { CustodyWalletIdempotency } from "@/services/stores/custody-config.store";
import { initialWalletPolicy, policyNotChecked } from "@/services/stores/custody-policy.store";
import type { Env } from "@/types/env";
import {
  admittedTransactionProposer,
  type CustodyTransactionHandle,
} from "./admitted-transaction-proposer";
import {
  admittedTransferProposer,
  type CustodyProposalCanceller,
  type CustodyProposalReader,
  type CustodyProposalRecovery,
  type CustodyTransferHandle,
  type CustodyTransferProposer,
  isV1BoundAccount,
  type ProposalAccess,
  ProposalAdmissionRefusedError,
  proposalCanceller,
  proposalReader,
  proposalRecovery,
  proposingAccountOf,
  rethrowProposalAdmissionError,
  type TransferProposalIntent,
} from "./admitted-transfer-proposer";
import {
  AsyncTransactionNotSentError,
  type CustodyAsyncTransactionHandle,
} from "./async-transaction-execution";
import type { CustodyAccess } from "./custody-sender";
import { managedAccess } from "./provider-config";

import type { CustodyCredential } from "./safe-proxy-sender";
import { type SigningProposalObserver, signingProposalObserver } from "./signing-proposal-observer";
import { custodySigningTimeoutMs } from "./signing-timeout";

export interface ManagedScope {
  organizationId: string;
  projectId: string;
  provider: CustodyProvider;
}

interface RuntimeWallet extends WalletSigningSetup {
  walletId: string;
  publicKey: Address;
  purpose: CustodyWalletPurpose | null;
  status: CustodyWalletStatus;
}

interface ManagedRuntimeTarget {
  kind: "managed";
  provider: CustodyProvider;
  organizationId: string;
  projectId: string;
  wallet: RuntimeWallet;
  isRuntimeAvailable: boolean;
}

interface ConnectionRuntimeTarget {
  kind: "connection";
  provider: CustodyProvider;
  organizationId: string;
  projectId: string;
  connectionId: string;
  wallet: RuntimeWallet | null;
  isRuntimeAvailable: boolean;
}

export type CustodyRuntimeTarget = ManagedRuntimeTarget | ConnectionRuntimeTarget;

/**
 * Whether the waist resolves a proposer for this wallet rather than a signer: a Connection whose
 * provider proposes instead of signing. This helper describes the legacy sign-only/native-transfer lane; async transactions use their own capability.
 */
function isProposingTarget(
  target: CustodyRuntimeTarget
): target is ConnectionRuntimeTarget & { wallet: RuntimeWallet; provider: SafeProxyProvider } {
  return (
    target.kind === "connection" &&
    target.wallet !== null &&
    ((target.provider === "fireblocks" && proposesInsteadOfSigning(target.provider)) ||
      (target.provider === "privy" && target.wallet.signingMode === "approval_required"))
  );
}

function asyncWallet(target: CustodyRuntimeTarget, wallet: RuntimeWallet) {
  if (target.provider === "privy" && (target.kind !== "connection" || !wallet.privyOwnerId))
    throw conflict("Privy approvals require a wallet bound to a reviewer quorum");
  return {
    walletId: wallet.walletId,
    address: wallet.publicKey,
    privyOwnerId: wallet.privyOwnerId,
  };
}

export type CustodyRuntimeWalletProjection = {
  signingMode?: WalletSigningSetup["signingMode"];
  id: string;
  provider: CustodyProvider;
  isRuntimeExecutionAllowed: boolean;
  walletId: string;
  publicKey: string;
  label: string | null;
  purpose: CustodyWalletPurpose | null;
  status: "active";
  createdAt: string;
  /** Present for a BYOK wallet; absent for a Managed one. */
  custodyConnectionId?: string;
};

export type CustodyRuntimeTargetQuery =
  | {
      kind: "wallet";
      organizationId: string;
      projectId: string;
      walletId: string;
    }
  | {
      kind: "wallet_record";
      organizationId: string;
      projectId: string;
      custodyWalletId: string;
    }
  | {
      kind: "connection";
      organizationId: string;
      projectId: string;
      connectionId: string;
    };

export interface CreatedCustodyConnectionWallet {
  providerPolicy?: ProviderPolicyCheck;
  signingMode?: WalletSigningSetup["signingMode"];
  id: string;
  custodyConnectionId: string;
  isRuntimeExecutionAllowed: true;
  walletId: string;
  publicKey: string;
  label: string | null;
  purpose: CustodyWalletPurpose | null;
  status: "active";
  createdAt: string;
}

export interface CustodyWalletRef {
  organizationId: string;
  projectId: string;
  custodyWalletId: string;
}

export interface CustodyOwnedWallet {
  id: string;
  provider: CustodyProvider;
  walletId: string;
  /** Present for a BYOK wallet; absent for a Managed one. */
  custodyConnectionId?: string;
}

interface ManagedWalletRow {
  organization_id: string;
  project_id: string;
  provider: string;
  wallet_id: string;
  wallet_public_key: string;
  wallet_purpose: string | null;
  wallet_status: CustodyWalletStatus;
}

export interface CustodyConnectionRuntimeAvailabilityFacts {
  connection_status: CustodyConnectionLifecycle;
  last_check_status: CustodyConnectionCheckStatus | null;
  credential_status: ProviderCredentialStatus;
  provider_account_fingerprint: string | null;
}

interface ConnectionOwnerRow extends CustodyConnectionRuntimeAvailabilityFacts {
  connection_id: string;
  organization_id: string;
  project_id: string;
  provider: string;
}

interface ConnectionWalletRow extends ConnectionOwnerRow {
  signing_mode: WalletSigningSetup["signingMode"] | null;
  privy_owner_id: string | null;
  wallet_id: string;
  wallet_public_key: string;
  wallet_purpose: string | null;
  wallet_status: CustodyWalletStatus;
}

interface OperationalManagedWalletRow {
  wallet_record_id: string;
  provider: string;
  wallet_id: string;
  wallet_public_key: string;
  wallet_label: string | null;
  wallet_purpose: string | null;
  wallet_created_at: string;
}

interface OperationalConnectionWalletRow extends ConnectionWalletRow {
  wallet_record_id: string;
  wallet_status: "active";
  wallet_label: string | null;
  wallet_purpose: string | null;
  wallet_created_at: string;
}

/** A wallet row of {@link CustodyRuntimeTargets.findOperationalWallets}, told apart by its owner. */
type OperationalWalletRow =
  | (OperationalManagedWalletRow & { owner_kind: "managed" })
  | (OperationalConnectionWalletRow & { owner_kind: "connection" });

function isManagedWalletRow(
  row: OperationalWalletRow
): row is OperationalManagedWalletRow & { owner_kind: "managed" } {
  return row.owner_kind === "managed";
}

function isConnectionOwnedWalletRow(
  row: OperationalWalletRow
): row is OperationalConnectionWalletRow & { owner_kind: "connection" } {
  return row.owner_kind === "connection";
}

interface ConnectionCredentialRow {
  connection_id: string;
  provider: string;
  connection_status: CustodyConnectionLifecycle;
  last_check_status: CustodyConnectionCheckStatus | null;
  provider_credential_id: string;
  credential_status: ProviderCredentialStatus;
  provider_account_fingerprint: string | null;
  request_delay_ms: number | null;
  credential_version: number;
  secret_version_ref: string | null;
}

interface LockedConnectionWalletCreationRow {
  provider_credential_id: string;
  provider_credential_scope_key: string;
  status: string;
  last_check_status: string | null;
  provider_account_fingerprint: string | null;
}

interface LockedCredentialWalletCreationRow {
  status: string;
}

interface CreatedConnectionWalletRow {
  id: string;
  wallet_id: string;
  public_key: string;
  label: string | null;
  purpose: CustodyWalletPurpose | null;
  created_at: string;
}

/**
 * Whether a custody connection can sign right now: its (provider, byok) pair is in
 * the release channel, the connection itself is active with a successful check and
 * a reserved provider account, and its credential is active. No wallet of the
 * connection is privileged; each wallet adds only its own status on top.
 *
 * @param env - Process environment naming the release channel.
 * @param provider - The connection's custody provider.
 * @param row - The connection's lifecycle and credential facts.
 * @returns True when the connection's wallets may execute.
 */
export function isCustodyConnectionRuntimeAvailable(
  env: Pick<Env, "SDP_RELEASE_CHANNEL">,
  provider: CustodyProvider,
  row: CustodyConnectionRuntimeAvailabilityFacts
): boolean {
  return (
    isCustodyProviderAvailable(env, provider, "byok") &&
    row.connection_status === "active" &&
    row.last_check_status === "success" &&
    row.credential_status === "active" &&
    row.provider_account_fingerprint !== null
  );
}

const RUNTIME_EXECUTION_UNAVAILABLE_REASON = "runtime_execution_unavailable";

export class CustodyRuntimeTargets {
  constructor(
    private readonly db: DatabaseClient,
    private readonly env: Env
  ) {}

  async resolve(query: CustodyRuntimeTargetQuery): Promise<CustodyRuntimeTarget | null> {
    switch (query.kind) {
      case "wallet":
        return this.resolveWallet(query.organizationId, query.projectId, query.walletId);
      case "wallet_record":
        return this.resolveWalletRecord(
          query.organizationId,
          query.projectId,
          query.custodyWalletId
        );
      case "connection":
        return this.resolveConnection(query.organizationId, query.projectId, query.connectionId);
      default: {
        const unhandled: never = query;
        return unhandled;
      }
    }
  }

  async admitRuntimeExecution(params: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
  }): Promise<void> {
    const target = await this.resolveRetainedWalletRecord(
      params.organizationId,
      params.projectId,
      params.custodyWalletId
    );
    if (!target) {
      this.logMissingExactWallet(params);
      throw notFound("Custody wallet");
    }
    this.assertRuntimeExecutionAllowed(target, params.custodyWalletId);
    if (target.kind === "managed") {
      await assertManagedCustodyUseAllowed(this.db, {
        organizationId: target.organizationId,
        projectId: target.projectId,
        provider: target.provider,
      });
    }
    await assertCustodyProviderEntitled(this.env, this.db, params.organizationId, target.provider);
  }

  /**
   * Every operational wallet of the project across both owner kinds, oldest first
   * with ID as a tie-break, optionally narrowed to one provider.
   *
   * @param params - The project scope and optional provider filter.
   * @param params.organizationId - The organization that owns the project.
   * @param params.projectId - The project whose wallets are listed.
   * @param params.provider - Narrows the list to one custody provider when set.
   * @returns The project's active wallets with their runtime-execution flags.
   */
  async listWallets(params: {
    organizationId: string;
    projectId: string;
    provider?: CustodyProvider;
  }): Promise<CustodyRuntimeWalletProjection[]> {
    const [ownedWallets, availability] = await Promise.all([
      this.findOperationalWallets(params.organizationId, params.projectId),
      // Custody entries only: ramp provider stages cannot change them.
      getProviderAvailability(this.env, this.db, params.organizationId, {
        rampProviderMaturity: SDP_RAMP_PROVIDER_MATURITY,
      }),
    ]);
    const managedRows = ownedWallets.filter(isManagedWalletRow);
    const connectionRows = ownedWallets.filter(isConnectionOwnedWalletRow);
    const managedUseAllowed =
      managedRows.length > 0 &&
      (await isManagedCustodyUseAllowed(this.db, {
        organizationId: params.organizationId,
        projectId: params.projectId,
      }));
    const wallets = [
      ...managedRows.map((row) =>
        this.mapOperationalManagedWallet(row, availability, managedUseAllowed)
      ),
      ...connectionRows.map((row) => this.mapOperationalConnectionWallet(row, availability)),
    ].filter((wallet) => !params.provider || wallet.provider === params.provider);

    return sortRuntimeWallets(wallets);
  }

  async findOperationalWallet(params: {
    organizationId: string;
    projectId: string;
    walletId: string;
    allowRecordIdAlias?: boolean;
  }): Promise<CustodyRuntimeWalletProjection | null> {
    const wallets = await this.listWallets({
      organizationId: params.organizationId,
      projectId: params.projectId,
    });
    const matches = wallets.filter(
      (wallet) =>
        wallet.walletId === params.walletId ||
        (params.allowRecordIdAlias === true && wallet.id === params.walletId)
    );
    if (matches.length > 1) {
      throw conflict("Custody wallet ownership is ambiguous");
    }
    return matches[0] ?? null;
  }

  async findOperationalWalletById(params: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
  }): Promise<CustodyRuntimeWalletProjection | null> {
    const wallets = await this.listWallets({
      organizationId: params.organizationId,
      projectId: params.projectId,
    });
    return wallets.find((wallet) => wallet.id === params.custodyWalletId) ?? null;
  }

  /**
   * Every active custody wallet holding an on-chain address, oldest first with ID as a tie-break —
   * an indexed read (`idx_custody_wallets_public_key`) over both ownership
   * paths with the same active/org/project filters as {@link listWallets}.
   * Multiple records can hold one address, so callers pick.
   */
  async findOperationalWalletIdsByAddress(params: {
    organizationId: string;
    projectId: string;
    publicKey: string;
  }): Promise<string[]> {
    const wallets = await this.findOperationalWalletIdsByAddresses({
      organizationId: params.organizationId,
      projectId: params.projectId,
      publicKeys: [params.publicKey],
    });
    return wallets.get(params.publicKey) ?? [];
  }

  /** Batch equivalent of {@link findOperationalWalletIdsByAddress}, oldest first per address. */
  async findOperationalWalletIdsByAddresses(params: {
    organizationId: string;
    projectId: string;
    publicKeys: readonly string[];
  }): Promise<Map<string, string[]>> {
    const wallets = new Map<string, string[]>();
    if (params.publicKeys.length === 0) return wallets;

    const rows = await this.db.queryMany<{ id: string; public_key: string }>(
      `SELECT w.id, w.public_key
         FROM custody_wallets w
         LEFT JOIN custody_connections conn ON conn.id = w.custody_connection_id
        WHERE w.public_key = ANY(?::text[])
          AND w.status = 'active'
          AND w.organization_id = ?
          AND w.project_id = ?
          AND (w.custody_connection_id IS NULL OR conn.status = 'active')
        ORDER BY w.created_at ASC, w.id ASC`,
      [params.publicKeys, params.organizationId, params.projectId]
    );
    for (const row of rows) {
      const ids = wallets.get(row.public_key);
      if (ids) ids.push(row.id);
      else wallets.set(row.public_key, [row.id]);
    }
    return wallets;
  }

  async findOwnedWalletForMutation(params: {
    organizationId: string;
    projectId: string;
    walletId: string;
    /** Include retained address aliases when checking source-selector ambiguity. */
    publicKey?: string;
  }): Promise<CustodyOwnedWallet | null> {
    const selector = params.publicKey ? "(w.wallet_id = ? OR w.public_key = ?)" : "w.wallet_id = ?";
    const selectorValues = params.publicKey
      ? [params.walletId, params.publicKey]
      : [params.walletId];
    const rows = await this.db.queryMany<{
      id: string;
      custody_connection_id: string | null;
      provider: string;
      wallet_id: string;
    }>(
      `SELECT w.id, w.custody_connection_id, w.provider, w.wallet_id
       FROM custody_wallets w
       WHERE w.organization_id = ?
         AND w.project_id = ?
         AND ${selector}`,
      [params.organizationId, params.projectId, ...selectorValues]
    );
    const matches = rows.map((wallet) => this.mapOwnedWallet(wallet));
    if (matches.length > 1) {
      throw conflict("Custody wallet ownership is ambiguous");
    }
    return matches[0] ?? null;
  }

  async createConnectionWallet(
    params: WalletSigningSetup & {
      auditContext: Context<{ Bindings: Env }>;
      creationReason: "wallet_api" | "dvp_settlement_authority";
      organizationId: string;
      projectId: string;
      connectionId: string;
      label?: string;
      purpose: CustodyWalletPurpose;
      /** A keyed request's recovery point: sent to Privy and recorded on the row. */
      idempotency?: CustodyWalletIdempotency | null;
    }
  ): Promise<CreatedCustodyConnectionWallet> {
    const target = await this.resolveConnection(
      params.organizationId,
      params.projectId,
      params.connectionId
    );
    if (!target) {
      throw notFound("Custody Connection");
    }
    validateSigningSetup(target.provider, params, params.purpose);
    assertCustodyProviderCanCreateWallet(target.provider);
    this.assertTargetInReleaseChannel(target);
    if (!target.isRuntimeAvailable) {
      throw conflict("Custody Connection is unavailable");
    }

    await assertCustodyProviderEntitled(this.env, this.db, params.organizationId, target.provider);

    const credential = await this.loadConnectionCredential(target);
    if (!credential || !isUsableCredentialOwner(credential)) {
      throw conflict("Custody Connection is unavailable");
    }
    if (!isByokCustodyProvider(target.provider)) {
      throw internalError("Custody Connection provider is unsupported");
    }

    const access = byokAccess(credential);
    const custodyWalletId = `cwlt_${crypto.randomUUID()}`;
    const audit = new AuditService(this.db);
    const intent = await audit.beginCritical(params.auditContext, {
      action: "create",
      resourceType: "custody_wallet",
      resourceId: custodyWalletId,
      metadata: {
        event: "custody_wallet_created",
        projectId: target.projectId,
        provider: target.provider,
        connectionId: target.connectionId,
        custodyWalletId,
        creationReason: params.creationReason,
      },
    });
    const requestId = params.idempotency ? params.idempotency.requestId : null;
    let provisioned: CreatedWallet;
    try {
      provisioned = await createWalletWithCredential(
        this.env,
        access,
        {
          organizationId: target.organizationId,
          projectId: target.projectId,
          idempotencyKey: requestId,
          privyOwnerId: params.privyOwnerId,
          externalId: requestId === null ? null : privyWalletExternalId(requestId),
          displayName: `sdp-${target.projectId}`,
          label: params.label === undefined ? null : params.label,
        },
        "byok"
      );
    } catch (error) {
      if (!(error instanceof SigningError) || error.code === "NETWORK_ERROR") {
        // Keep the intent unresolved: the Provider may have created the wallet.
        this.logWalletOrphanRisk(target, "provider_result_unknown", intent.id);
      } else {
        await audit.completeCritical(params.auditContext, intent, {
          status: "failure",
          metadata: { result: "failed", reason: "provider_rejected" },
        });
      }
      throw providerUnavailable("Custody provider is temporarily unavailable");
    }

    const providerWalletId = provisioned.walletId;
    let persisted: CreatedCustodyConnectionWallet;
    try {
      persisted = await this.persistConnectionWallet(target, credential, {
        id: custodyWalletId,
        walletId: providerWalletId,
        publicKey: provisioned.address,
        providerPolicy:
          params.signingMode === "approval_required"
            ? undefined
            : (provisioned.providerPolicy ?? policyNotChecked()),
        label: params.label,
        purpose: params.purpose,
        signingMode: params.signingMode,
        privyOwnerId: params.privyOwnerId,
        idempotency: params.idempotency ?? null,
      });
    } catch (error) {
      // A failed/ambiguous commit cannot prove the Provider wallet was persisted.
      if (await isCustodyWalletRequestRecorded(this.db, error, requestId)) {
        // Another attempt under this key recorded the same Privy wallet (Privy
        // dedupes on the request id); the route answers from that row. This
        // attempt's intent is resolved, not left open for reconciliation.
        // The outcome names the wallet that won, not this attempt's id, which
        // was never persisted.
        const winner = await this.db
          .prepare("SELECT id FROM custody_wallets WHERE idempotency_request_id = ?")
          .bind(requestId)
          .first<{ id: string }>();
        await audit.completeCritical(params.auditContext, intent, {
          resourceId: winner?.id,
          metadata: {
            result: "already_recorded",
            custodyWalletId: winner?.id ?? null,
            walletId: providerWalletId,
          },
        });
        throw error;
      }
      this.logWalletOrphanRisk(target, "persistence_failed", intent.id, providerWalletId);
      if (error instanceof AppError && error.code === "CONFLICT") {
        throw error;
      }
      throw internalError("Failed to complete wallet creation");
    }
    await audit.completeCritical(params.auditContext, intent, {
      metadata: {
        result: "created",
        walletId: persisted.walletId,
      },
    });
    return persisted;
  }

  /**
   * Resolve a signer from the exact custody-wallet row authorized by the
   * caller. Provider wallet ids are not unique across a project's retained
   * Managed and Connection targets, so money-moving flows that already hold a
   * row id must not collapse it back to `walletId` before signing.
   *
   * This is the one place in the API a custody wallet's signer comes from, so
   * it is where money admission is enforced for every module (HOO-1955,
   * APE-564): a start's signer reads the organization's live state each time
   * it signs and refuses if the start is no longer admitted (`admissionCheck`).
   * The same read checks the ambient principal (HOO-2099): live, holding the
   * movement's action, and allowed to sign with this exact custody wallet.
   * Callers never authorize the wallet themselves.
   */
  async signer<Module extends SdpModule = never>(
    wallet: CustodyWalletRef,
    movement: WaistMovement<Module>
  ): Promise<TransactionSigner> {
    const { organizationId, projectId, custodyWalletId } = wallet;
    const target = await this.resolveExactWalletRecord(organizationId, projectId, custodyWalletId);
    this.assertRuntimeExecutionAllowed(target, custodyWalletId);
    if (!CUSTODY_PROVIDER_CAPABILITIES[target.provider].supportsSynchronousSigning)
      throw badRequest("This custody provider requires async transaction execution", {
        reason: "async_custody_required",
        provider: target.provider,
      });
    if (target.wallet.signingMode === "approval_required")
      throw conflict("This wallet requires provider approval.");
    const decide = await this.admitWalletRecord(target, {
      organizationId,
      projectId,
      custodyWalletId,
      movement,
    });

    let makeSigner: WalletSignerFactory;
    let credential: AdmissionContext["credential"] = null;
    if (target.kind === "managed") {
      makeSigner = await managedSignerFactory(this.env, {
        organizationId: target.organizationId,
        projectId: target.projectId,
        provider: target.provider,
      });
    } else {
      const connection = await this.getConnectionSigner(target, target.wallet, movement);
      makeSigner = connection.makeSigner;
      // The signer re-reads this Connection's credential before each signature.
      credential = {
        bound: connection.credential,
        readCurrent: () => this.readCurrentConnectionCredential(target),
      };
    }
    const context: AdmissionContext = {
      movement,
      organizationId,
      projectId,
      custodyWalletId,
      provider: target.provider,
      credential,
    };
    // A new signer per resolution, under the wallet row's address: Kit refuses two signer objects
    // for one address in a transaction, so a flow uses the one it resolved.
    return makeSigner({
      wallet: { walletId: target.wallet.walletId, address: target.wallet.publicKey },
      admit: admissionCheck(decide, context),
      timeoutMs: custodySigningTimeoutMs(this.env),
    });
  }

  /**
   * The proposing half of the same waist (PRO-2435 D2). A wallet whose provider builds and sends
   * its own transfers (a Fireblocks BYOK Connection) gets a {@link CustodyTransferProposer}
   * through the same prelude as a signer; every other wallet is named as one that signs. Proposing
   * decides admission again from live rows, as each signature does, so there is exactly one
   * admission path for both.
   */
  async transferHandle<Module extends SdpModule = never>(
    wallet: CustodyWalletRef,
    movement: WaistMovement<Module>
  ): Promise<CustodyTransferHandle> {
    const { organizationId, projectId, custodyWalletId } = wallet;
    const target = await this.resolveExactWalletRecord(organizationId, projectId, custodyWalletId);
    // Managed wallets without a native-transfer proposer resolve through their declared execution mode.
    if (!isProposingTarget(target)) return { kind: "signer" };
    this.assertRuntimeExecutionAllowed(target, custodyWalletId);
    const decide = await this.admitWalletRecord(target, {
      organizationId,
      projectId,
      custodyWalletId,
      movement,
    });
    // Proposing re-resolves the exact wallet row: a wallet, Connection or credential that changed
    // after resolution (an inactive wallet, a re-pointed vault) must refuse before any POST, as a
    // credential change refuses a signature. Preparing reuses the row resolved just above.
    const loadLiveAccess = async () => {
      const live = await this.resolveRetainedWalletRecord(
        organizationId,
        projectId,
        custodyWalletId
      );
      if (!live || !isProposingTarget(live))
        throw conflict("Fireblocks connection does not match the payment intent");
      this.assertRuntimeExecutionAllowed(live, custodyWalletId);
      return this.loadProposalAccess(live, null);
    };
    return {
      kind: "transfer_proposer",
      proposer: admittedTransferProposer(
        { prepare: () => this.loadProposalAccess(target, null), propose: loadLiveAccess },
        decide,
        {
          movement,
          organizationId,
          projectId,
          custodyWalletId,
          provider: target.provider,
          address: target.wallet.publicKey,
        }
      ),
    };
  }

  /** Resolves an async provider without exposing credentials, a signer or a sponsor. */
  async asyncTransactionHandle<Module extends SdpModule = never>(
    wallet: CustodyWalletRef,
    movement: WaistMovement<Module>
  ): Promise<CustodyAsyncTransactionHandle | null> {
    const ids = { ...wallet, movement };
    const initial = await this.resolveExactWalletRecord(
      wallet.organizationId,
      wallet.projectId,
      wallet.custodyWalletId
    );
    if (!CUSTODY_PROVIDER_CAPABILITIES[initial.provider].supportsAsyncTransactions) return null;
    const requiredAction = asyncExecutionAction(movement);
    if (
      requiredAction === undefined ||
      custodyExecutionMode(initial.provider, movement, initial.wallet?.signingMode) !== "async"
    )
      return null;
    if (initial.wallet === null) throw notFound("Custody wallet");
    const resolveAccess = async (
      binding: CustodyAsyncTransactionBinding | null,
      creates: boolean
    ) => {
      const target = await this.resolveExactWalletRecord(
        wallet.organizationId,
        wallet.projectId,
        wallet.custodyWalletId
      );
      if (!CUSTODY_PROVIDER_CAPABILITIES[target.provider].supportsAsyncTransactions)
        throw conflict("Custody execution account changed");
      if (custodyExecutionMode(target.provider, movement, target.wallet?.signingMode) !== "async")
        throw conflict("Custody execution account changed");
      if (creates) this.assertRuntimeExecutionAllowed(target, wallet.custodyWalletId);
      if (target.wallet === null) throw notFound("Custody wallet");
      const boundWallet = asyncWallet(target, target.wallet);
      let access: CustodyAccess;
      let credential: SignerCredentialBinding | null = null;
      let account: CustodyAsyncTransactionBinding["account"];
      if (target.kind === "connection") {
        const loaded = await this.loadConnectionCredential(target);
        if (
          loaded === null ||
          loaded.credential_status !== "active" ||
          loaded.provider_account_fingerprint === null
        )
          throw conflict("Custody Connection is unavailable");
        if (creates && !isUsableCredentialOwner(loaded))
          throw conflict("Custody Connection is unavailable");
        credential = connectionCredentialBinding(loaded);
        access = byokAccess(loaded);
        account = {
          mode: "byok",
          connectionId: target.connectionId,
          accountFingerprint: loaded.provider_account_fingerprint,
        };
      } else {
        if (!hasCustodyDefinition(target.provider))
          throw conflict("Custody provider has no async implementation");
        if (creates)
          await assertManagedCustodyUseAllowed(this.db, {
            organizationId: wallet.organizationId,
            projectId: wallet.projectId,
            provider: target.provider,
          });
        access = managedAccess(this.env, target.provider);
        account = { mode: "managed" };
      }
      const current: CustodyAsyncTransactionBinding = {
        provider: target.provider,
        walletId: boundWallet.walletId,
        sourceAddress: boundWallet.address,
        privyOwnerId: boundWallet.privyOwnerId,
        account,
      };
      if (binding !== null && JSON.stringify(current) !== JSON.stringify(binding))
        throw conflict("Custody execution account changed");
      return {
        binding: current,
        wallet: boundWallet,
        access,
        credential,
        target: { ...target, wallet: target.wallet },
      };
    };
    const clientFor = (
      current: Awaited<ReturnType<typeof resolveAccess>>,
      beforeAsyncCreate?: () => Promise<void>
    ) =>
      asyncTransactionsFor({
        env: this.env,
        access: current.access,
        custodyMode: current.binding.account.mode,
        beforeAsyncCreate,
        admit: async () => {
          try {
            // Re-resolve the immutable account and live authority immediately before the create.
            const live = await resolveAccess(current.binding, true);
            const decide = await this.admitWalletRecord(live.target, ids, requiredAction);
            await admissionCheck(decide, {
              ...ids,
              provider: live.binding.provider,
              credential:
                current.credential === null
                  ? null
                  : {
                      bound: current.credential,
                      readCurrent: async () => live.credential,
                    },
            })();
          } catch (error) {
            throw new AsyncTransactionNotSentError(error);
          }
        },
      });
    return {
      provider: initial.provider,
      scope: Object.freeze({ ...wallet }),
      movement,
      address: initial.wallet.publicKey,
      prepare: async () => (await resolveAccess(null, true)).binding,
      create: async (binding, externalId, transaction, approvalDeadline, beforeDispatch) => {
        let current: Awaited<ReturnType<typeof resolveAccess>>;
        try {
          current = await resolveAccess(binding, true);
        } catch (error) {
          throw new AsyncTransactionNotSentError(error);
        }
        const calls = await clientFor(current, beforeDispatch).catch((cause: unknown) => {
          throw new AsyncTransactionNotSentError(cause);
        });
        return calls.create({
          approvalDeadline,
          wallet: current.wallet,
          transaction,
          externalId,
        });
      },
      read: async (binding, externalId, expected) => {
        const current = await resolveAccess(binding, false);
        return (await clientFor(current)).read(
          { by: "external_id", id: externalId, ...expected },
          current.wallet
        );
      },
      cancel: async (binding, providerId) => {
        const current = await resolveAccess(binding, false);
        return (await clientFor(current)).cancel(providerId);
      },
    };
  }

  /** Legacy sign-only transaction capability, retained to drain existing requests. */
  async transactionHandle(
    wallet: CustodyWalletRef,
    movement: WaistMovement<"earn">
  ): Promise<CustodyTransactionHandle> {
    const { organizationId, projectId, custodyWalletId } = wallet;
    const target = await this.resolveExactWalletRecord(organizationId, projectId, custodyWalletId);
    if (!isProposingTarget(target)) return { kind: "signer" };
    if (target.wallet.signingMode === "approval_required")
      throw conflict("This wallet requires the provider approval flow.");
    const ids = { organizationId, projectId, custodyWalletId, movement };
    const exact = async () => {
      const current = await this.resolveExactWalletRecord(
        organizationId,
        projectId,
        custodyWalletId
      );
      if (!isProposingTarget(current)) throw conflict("Custody transaction account changed");
      return current;
    };
    const live = async () => {
      const current = await exact();
      this.assertRuntimeExecutionAllowed(current, custodyWalletId);
      return this.loadProposalAccess(current, null);
    };
    return {
      kind: "transaction_proposer",
      proposer: admittedTransactionProposer(
        {
          prepare: async () => {
            const current = await exact();
            this.assertRuntimeExecutionAllowed(current, custodyWalletId);
            await this.admitWalletRecord(current, ids);
            return this.loadProposalAccess(current, null);
          },
          live,
          recovery: async (binding: OperationProposalBinding) =>
            this.loadProposalAccess(await exact(), binding),
        },
        async () => {
          const current = await exact();
          if (current.wallet.status !== "active")
            throw new ProposalAdmissionRefusedError(
              RUNTIME_EXECUTION_UNAVAILABLE_REASON,
              conflict("Custody Connection is unavailable")
            );
          return (await this.admitWalletRecord(current, ids))();
        },
        { ...ids, address: target.wallet.publicKey }
      ),
    };
  }

  /**
   * Read-only recovery for a recorded proposal. It skips admission and runtime availability on
   * purpose: disabling a Connection cannot cancel a transfer the provider already accepted, so
   * reconciliation must keep reading it. The live Connection must still match the recorded
   * intent, checked before any credential is decrypted; credential revocation still applies.
   */
  async proposalReader(
    wallet: CustodyWalletRef,
    binding: TransferProposalIntent & { sourceAddress: string | null }
  ): Promise<CustodyProposalReader> {
    const { organizationId, projectId, custodyWalletId } = wallet;
    const target = await this.resolveRetainedProposingTarget(
      { organizationId, projectId, custodyWalletId },
      "Fireblocks connection does not match the payment intent"
    );
    return proposalReader(() => this.loadProposalAccess(target, binding), binding);
  }

  /**
   * Trusted-worker recovery does not admit during construction: a refused principal or disabled
   * wallet must still be able to cancel an accepted proposal using its retained account binding.
   */
  async proposalRecovery<Module extends SdpModule = never>(
    wallet: CustodyWalletRef,
    binding: TransferProposalIntent & { sourceAddress: string | null },
    movement: WaistMovement<Module>
  ): Promise<CustodyProposalRecovery> {
    const { organizationId, projectId, custodyWalletId } = wallet;
    const identity = currentDatabaseIdentity();
    if (identity?.kind !== "system" || identity.component !== "cron:reconcile-custody-proposals") {
      throw internalError("Custody proposal recovery requires the recovery worker");
    }
    return proposalRecovery(
      async () =>
        this.loadProposalAccess(
          await this.resolveRetainedProposingTarget(
            { organizationId, projectId, custodyWalletId },
            "Fireblocks connection does not match the payment intent"
          ),
          binding
        ),
      binding,
      async () => {
        try {
          const target = await this.resolveRetainedWalletRecord(
            organizationId,
            projectId,
            custodyWalletId
          );
          if (!target)
            throw new ProposalAdmissionRefusedError(
              "custody_wallet_missing",
              notFound("Custody wallet")
            );
          if (!isProposingTarget(target))
            throw new ProposalAdmissionRefusedError(
              "proposal_binding_changed",
              conflict("Custody connection does not match the payment intent")
            );
          const credential = await this.loadConnectionCredential(target);
          if (target.wallet.status !== "active" || credential?.connection_status === "deactivated")
            throw new ProposalAdmissionRefusedError(
              RUNTIME_EXECUTION_UNAVAILABLE_REASON,
              conflict("Custody Connection is unavailable")
            );
          if (!credential || isProviderCredentialRevoked(credential.credential_status))
            throw new ProposalAdmissionRefusedError(
              "provider_credential_unavailable",
              conflict("Custody Connection is unavailable")
            );
          if (!this.proposalBindingMatches(target, credential, binding))
            throw new ProposalAdmissionRefusedError(
              "proposal_binding_changed",
              conflict("Custody connection does not match the payment intent")
            );
          const decide = await this.admitWalletRecord(target, {
            organizationId,
            projectId,
            custodyWalletId,
            movement,
          });
          assertWalletMovementAdmitted(await decide(), {
            organizationId,
            projectId,
            custodyWalletId,
            movement,
          });
          // Health checks and deployment gates do not revoke the recorded authority.
          // Check them after live policy so a real revocation still cancels during an outage.
          this.assertRuntimeExecutionAllowed(target, custodyWalletId);
          if (!isUsableCredentialOwner(credential))
            throw conflict("Custody Connection is unavailable", {
              reason: RUNTIME_EXECUTION_UNAVAILABLE_REASON,
            });
        } catch (error) {
          rethrowProposalAdmissionError(error);
        }
      }
    );
  }

  /**
   * Cancellation for a recorded proposal. Like the reader it skips admission and runtime
   * availability on purpose: disabling a Connection cannot unrequest a cancellation the provider
   * already accepted, so cleanup must keep reaching the proposal. The live Connection must still
   * match the recorded intent, checked before any credential is decrypted; credential revocation
   * still applies.
   */
  async proposalCanceller(
    wallet: CustodyWalletRef,
    binding: TransferProposalIntent & { sourceAddress: string | null }
  ): Promise<CustodyProposalCanceller> {
    const { organizationId, projectId, custodyWalletId } = wallet;
    const target = await this.resolveRetainedProposingTarget(
      { organizationId, projectId, custodyWalletId },
      "Fireblocks connection does not match the payment intent"
    );
    return proposalCanceller(() => this.loadProposalAccess(target, binding), binding);
  }

  /**
   * Recovery for a recorded signing proposal. Like the transfer reader and canceller it skips
   * admission and runtime availability on purpose, and the live Connection must still match the
   * recorded binding before any credential is decrypted.
   */
  async proposalObserver(
    wallet: CustodyWalletRef,
    binding: TransferProposalIntent & { sourceAddress: string | null }
  ): Promise<SigningProposalObserver> {
    const { organizationId, projectId, custodyWalletId } = wallet;
    const target = await this.resolveRetainedProposingTarget(
      { organizationId, projectId, custodyWalletId },
      "Fireblocks connection does not match the signing proposal"
    );
    return signingProposalObserver(() => this.loadProposalAccess(target, binding));
  }

  /** The exact custody-wallet row a money flow names, or the waist's not-found refusal. */
  private async resolveExactWalletRecord(
    organizationId: string,
    projectId: string,
    custodyWalletId: string
  ): Promise<CustodyRuntimeTarget> {
    const target = await this.resolveRetainedWalletRecord(
      organizationId,
      projectId,
      custodyWalletId
    );
    if (!target) {
      this.logMissingExactWallet({ organizationId, projectId, custodyWalletId });
      throw new SigningError("Custody wallet not found", "WALLET_NOT_FOUND");
    }
    return target;
  }

  private async resolveRetainedProposingTarget(
    ids: { organizationId: string; projectId: string; custodyWalletId: string },
    mismatch: string
  ): Promise<ConnectionRuntimeTarget & { wallet: RuntimeWallet }> {
    const target = await this.resolveRetainedWalletRecord(
      ids.organizationId,
      ids.projectId,
      ids.custodyWalletId
    );
    if (!target) throw notFound("Custody wallet");
    if (!isProposingTarget(target)) throw conflict(mismatch);
    return target;
  }

  /**
   * The prelude every signer and proposer shares, after the caller asserted runtime
   * availability: wallet purpose and provider entitlement, checked once at resolution. Returns the live admission decision that
   * each signature or proposal runs again: the organization's and the ambient principal's rows,
   * in one statement; an exit with no principal reads nothing.
   */
  private async admitWalletRecord(
    target: CustodyRuntimeTarget & { wallet: RuntimeWallet },
    ids: {
      organizationId: string;
      projectId: string;
      custodyWalletId: string;
      movement: MovementId;
    },
    requiredAction?: Parameters<typeof decideMovement>[3]
  ): Promise<() => Promise<MoneyAdmissionDecision>> {
    const { organizationId, projectId, custodyWalletId, movement } = ids;
    assertWalletMovementAdmitted(decideWalletPurpose(movement, target.wallet.purpose), ids);
    await assertCustodyProviderEntitled(this.env, this.db, organizationId, target.provider);
    const subject = { custodyWalletId };
    return async () =>
      decideMovement(
        movement,
        await readMovementFactsWith(
          this.db,
          this.env,
          { organizationId, projectId },
          movement,
          subject
        ),
        subject,
        requiredAction
      );
  }

  /**
   * The Connection's live Fireblocks credential, never deployment credentials. With no binding
   * (preparing or proposing) the Connection must be usable now. With a recorded binding
   * (recovery) it need not be, but must still be the exact account and wallet the intent named.
   */
  private async loadProposalAccess(
    target: ConnectionRuntimeTarget & { wallet: NonNullable<ConnectionRuntimeTarget["wallet"]> },
    binding: (TransferProposalIntent & { sourceAddress: string | null }) | null
  ): Promise<ProposalAccess> {
    const row = await this.loadConnectionCredential(target);
    if (row?.credential_status !== "active" || row.provider_account_fingerprint === null)
      throw conflict("Custody Connection is unavailable");
    if (!binding) {
      if (!isUsableCredentialOwner(row)) throw conflict("Custody Connection is unavailable");
    } else if (!this.proposalBindingMatches(target, row, binding)) {
      throw conflict("Fireblocks connection does not match the payment intent");
    }
    const account = proposingAccountOf(target.provider).fromWallet(target.wallet.walletId);
    if (
      (row.provider !== "fireblocks" && row.provider !== "privy") ||
      row.provider !== target.provider ||
      account === null
    )
      throw conflict("Invalid custody proposal wallet");
    return {
      route: {
        env: this.env,
        provider: row.provider,
        credential: storedCredential(row),
      },
      providerCredentialId: row.provider_credential_id,
      credentialVersion: row.credential_version,
      wallet: {
        walletId: target.wallet.walletId,
        address: target.wallet.publicKey,
        ...(target.wallet.privyOwnerId && { privyOwnerId: target.wallet.privyOwnerId }),
      },
      account,
      publicKey: target.wallet.publicKey,
      connectionId: target.connectionId,
      accountFingerprint: row.provider_account_fingerprint,
    };
  }

  private proposalBindingMatches(
    target: ConnectionRuntimeTarget & { wallet: RuntimeWallet },
    credential: ConnectionCredentialRow,
    binding: TransferProposalIntent & { sourceAddress: string | null }
  ): boolean {
    return (
      target.connectionId === binding.connectionId &&
      credential.provider_account_fingerprint === binding.accountFingerprint &&
      isV1BoundAccount(target.provider, binding.vaultAccountId, target.wallet.walletId) &&
      target.wallet.publicKey === binding.sourceAddress
    );
  }

  private async resolveConnection(
    organizationId: string,
    projectId: string,
    connectionId: string
  ): Promise<ConnectionRuntimeTarget | null> {
    const row = await this.db.queryOne<ConnectionOwnerRow>(
      `SELECT c.id AS connection_id, c.organization_id, c.project_id, c.provider,
              c.status AS connection_status, c.last_check_status,
              pc.status AS credential_status, c.provider_account_fingerprint
       FROM custody_connections c
       JOIN provider_credentials pc
         ON pc.id = c.provider_credential_id
        AND pc.project_id = c.project_id
       WHERE c.id = ?
         AND c.organization_id = ?
         AND c.project_id = ?
       LIMIT 1`,
      [connectionId, organizationId, projectId]
    );
    return row ? this.mapConnectionOwnerTarget(row) : null;
  }

  private async resolveWallet(
    organizationId: string,
    projectId: string,
    walletId: string
  ): Promise<CustodyRuntimeTarget | null> {
    const [connections, managed] = await Promise.all([
      this.db.queryMany<ConnectionWalletRow>(
        `${connectionTargetSelect()}
         WHERE c.organization_id = ?
           AND c.project_id = ?
           AND w.wallet_id = ?
         ORDER BY c.updated_at DESC, c.id DESC`,
        [organizationId, projectId, walletId]
      ),
      this.db.queryMany<ManagedWalletRow>(
        `${managedWalletSelect()}
         WHERE w.custody_connection_id IS NULL
           AND w.organization_id = ?
           AND w.project_id = ?
           AND w.status = 'active'
           AND w.wallet_id = ?
         ORDER BY w.created_at DESC, w.id DESC`,
        [organizationId, projectId, walletId]
      ),
    ]);

    if (connections.length + managed.length > 1) {
      throw conflict("Custody wallet ownership is ambiguous");
    }
    if (connections[0]) {
      return this.mapConnectionWalletTarget(connections[0]);
    }
    if (managed[0]) {
      return this.mapManagedWalletTarget(managed[0]);
    }
    return null;
  }

  private async resolveWalletRecord(
    organizationId: string,
    projectId: string,
    custodyWalletId: string
  ): Promise<CustodyRuntimeTarget | null> {
    const [connections, managed] = await Promise.all([
      this.db.queryMany<ConnectionWalletRow>(
        `${connectionTargetSelect()}
         WHERE c.organization_id = ?
           AND c.project_id = ?
           AND c.status = 'active'
           AND w.status = 'active'
           AND w.id = ?`,
        [organizationId, projectId, custodyWalletId]
      ),
      this.db.queryMany<ManagedWalletRow>(
        `${managedWalletSelect()}
         WHERE w.custody_connection_id IS NULL
           AND w.organization_id = ?
           AND w.project_id = ?
           AND w.status = 'active'
           AND w.id = ?`,
        [organizationId, projectId, custodyWalletId]
      ),
    ]);

    if (connections.length + managed.length > 1) {
      throw conflict("Custody wallet ownership is ambiguous");
    }
    if (connections[0]) return this.mapConnectionWalletTarget(connections[0]);
    if (managed[0]) return this.mapManagedWalletTarget(managed[0]);
    return null;
  }

  private async resolveRetainedWalletRecord(
    organizationId: string,
    projectId: string,
    custodyWalletId: string
  ): Promise<CustodyRuntimeTarget | null> {
    const [connections, managed] = await Promise.all([
      this.db.queryMany<ConnectionWalletRow>(
        `${connectionTargetSelect()}
         WHERE c.organization_id = ?
           AND c.project_id = ?
           AND w.id = ?`,
        [organizationId, projectId, custodyWalletId]
      ),
      this.db.queryMany<ManagedWalletRow>(
        `${managedWalletSelect()}
         WHERE w.custody_connection_id IS NULL
           AND w.organization_id = ?
           AND w.project_id = ?
           AND w.id = ?`,
        [organizationId, projectId, custodyWalletId]
      ),
    ]);

    if (connections.length + managed.length > 1) {
      throw conflict("Custody wallet ownership is ambiguous");
    }
    if (connections[0]) return this.mapConnectionWalletTarget(connections[0]);
    if (managed[0]) return this.mapManagedWalletTarget(managed[0]);
    return null;
  }

  private async getConnectionSigner(
    target: ConnectionRuntimeTarget,
    wallet: RuntimeWallet,
    movement: MovementId
  ): Promise<{ makeSigner: WalletSignerFactory; credential: SignerCredentialBinding }> {
    const row = await this.loadConnectionCredential(target);
    if (!row || !isUsableCredentialOwner(row)) {
      this.logUnavailable(target, "connection_changed");
      throw conflict("Custody Connection is unavailable", {
        reason: RUNTIME_EXECUTION_UNAVAILABLE_REASON,
      });
    }

    if (!isByokCustodyProvider(row.provider)) {
      getLogger().error(
        {
          organizationId: target.organizationId,
          projectId: target.projectId,
          provider: row.provider,
          targetKind: "connection",
          reason: "unsupported_connection_provider",
        },
        "custody_runtime_target_unexpected"
      );
      throw internalError();
    }

    const access = byokAccess(row);
    const makeSigner = walletSignerFactory({
      env: this.env,
      access,
      custodyMode: "byok",
      requestDelayMs: row.request_delay_ms ?? 0,
      tracking:
        access.provider === "fireblocks"
          ? trackFireblocksProposals(this.db, target, {
              connectionId: target.connectionId,
              walletId: wallet.walletId,
              sourceAddress: wallet.publicKey,
              accountFingerprint: row.provider_account_fingerprint,
              movement,
              signingTimeoutMs: custodySigningTimeoutMs(this.env),
            })
          : null,
    });
    return { makeSigner, credential: connectionCredentialBinding(row) };
  }

  /**
   * The Connection's current usable credential, read before each signature by
   * a signer built from an earlier one. No secret columns.
   */
  private async readCurrentConnectionCredential(
    target: ConnectionRuntimeTarget
  ): Promise<SignerCredentialBinding | null> {
    const row = await this.db.queryOne<
      Pick<
        ConnectionCredentialRow,
        | "connection_id"
        | "connection_status"
        | "last_check_status"
        | "provider_credential_id"
        | "credential_status"
        | "provider_account_fingerprint"
        | "credential_version"
        | "secret_version_ref"
      >
    >(
      `SELECT c.id AS connection_id, c.status AS connection_status, c.last_check_status,
              c.provider_account_fingerprint,
              pc.id AS provider_credential_id, pc.status AS credential_status,
              pc.credential_version, pc.secret_version_ref
       FROM custody_connections c
       JOIN provider_credentials pc
         ON pc.id = c.provider_credential_id
        AND pc.project_id = c.project_id
       WHERE c.id = ?
         AND c.organization_id = ?
         AND c.project_id = ?
       LIMIT 1`,
      [target.connectionId, target.organizationId, target.projectId]
    );
    return row && isUsableCredentialOwner(row) ? connectionCredentialBinding(row) : null;
  }

  private async loadConnectionCredential(
    target: ConnectionRuntimeTarget
  ): Promise<ConnectionCredentialRow | null> {
    return this.db.queryOne<ConnectionCredentialRow>(
      `SELECT c.id AS connection_id, c.provider,
              c.status AS connection_status, c.last_check_status,
              c.provider_account_fingerprint, c.request_delay_ms,
              pc.id AS provider_credential_id,
              pc.status AS credential_status,
              pc.credential_version, pc.secret_version_ref
       FROM custody_connections c
       JOIN provider_credentials pc
         ON pc.id = c.provider_credential_id
        AND pc.project_id = c.project_id
        AND pc.organization_id = c.organization_id
        AND pc.provider = c.provider
       WHERE c.id = ?
         AND c.organization_id = ?
         AND c.project_id = ?
       LIMIT 1`,
      [target.connectionId, target.organizationId, target.projectId]
    );
  }

  private async persistConnectionWallet(
    target: ConnectionRuntimeTarget,
    credential: ConnectionCredentialRow,
    wallet: {
      id: string;
      walletId: string;
      publicKey: string;
      label?: string;
      purpose: CustodyWalletPurpose;
      signingMode?: WalletSigningSetup["signingMode"];
      privyOwnerId?: string;
      providerPolicy?: ProviderPolicyCheck;
      idempotency: CustodyWalletIdempotency | null;
    }
  ): Promise<CreatedCustodyConnectionWallet> {
    return this.db.transaction(async (tx) => {
      const project = await tx.queryOne<{ id: string }>(
        `SELECT id
         FROM projects
         WHERE id = ? AND organization_id = ? AND status = 'active'
         FOR UPDATE`,
        [target.projectId, target.organizationId]
      );
      if (!project) {
        throw conflict("Custody Connection changed during wallet creation");
      }

      const connection = await tx.queryOne<LockedConnectionWalletCreationRow>(
        `SELECT provider_credential_id, provider_credential_scope_key, status, last_check_status,
                provider_account_fingerprint
         FROM custody_connections
         WHERE id = ? AND organization_id = ? AND project_id = ?
         FOR UPDATE`,
        [target.connectionId, target.organizationId, target.projectId]
      );
      if (!connection) {
        throw conflict("Custody Connection changed during wallet creation");
      }

      // A custody wallet belongs to the Provider account, not one Credential
      // version. Rotation and rollback may change the pointer while the
      // Provider request is in flight, so re-lock the current scoped
      // Credential and rely on the unchanged account fingerprint above.
      const currentCredential = await tx.queryOne<LockedCredentialWalletCreationRow>(
        `SELECT status
         FROM provider_credentials
         WHERE id = ?
           AND organization_id = ?
           AND provider = ?
           AND scope_key = ?
           AND project_id = ?
         FOR UPDATE`,
        [
          connection.provider_credential_id,
          target.organizationId,
          target.provider,
          connection.provider_credential_scope_key,
          target.projectId,
        ]
      );
      if (
        connection.status !== "active" ||
        connection.last_check_status !== "success" ||
        connection.provider_account_fingerprint !== credential.provider_account_fingerprint ||
        currentCredential?.status !== "active"
      ) {
        throw conflict("Custody Connection changed during wallet creation");
      }

      const created = await tx.queryOne<CreatedConnectionWalletRow>(
        `INSERT INTO custody_wallets (
           id, custody_connection_id, organization_id, project_id,
           provider, environment, wallet_id, public_key, label, purpose, status,
           signing_mode, privy_owner_id, provider_policy, idempotency_request_id, idempotency_fingerprint, updated_at
         )
         SELECT ?, connection.id, connection.organization_id, connection.project_id,
                connection.provider, project.environment, ?, ?, ?, ?, 'active', ?, ?, ?::jsonb, ?, ?, sdp_iso_now()
           FROM custody_connections connection
           JOIN projects project ON project.id = connection.project_id
          WHERE connection.id = ?
         RETURNING id, wallet_id, public_key, label, purpose, created_at`,
        [
          wallet.id,
          wallet.walletId,
          wallet.publicKey,
          wallet.label ?? null,
          wallet.purpose,
          wallet.signingMode ?? null,
          wallet.privyOwnerId ?? null,
          initialWalletPolicy(wallet.providerPolicy, credential.provider_credential_id),
          wallet.idempotency?.requestId ?? null,
          wallet.idempotency?.fingerprint ?? null,
          target.connectionId,
        ]
      );
      if (!created) {
        throw new Error("Wallet persistence returned no row");
      }

      return {
        id: created.id,
        custodyConnectionId: target.connectionId,
        isRuntimeExecutionAllowed: true,
        walletId: created.wallet_id,
        ...(wallet.signingMode && { signingMode: wallet.signingMode }),
        ...(wallet.providerPolicy && { providerPolicy: wallet.providerPolicy }),
        publicKey: created.public_key,
        label: created.label,
        purpose: created.purpose,
        status: "active",
        createdAt: created.created_at,
      };
    });
  }

  private logWalletOrphanRisk(
    target: ConnectionRuntimeTarget,
    reason: "provider_result_unknown" | "persistence_failed",
    auditIntentId: string,
    walletId?: string
  ): void {
    getLogger().error(
      {
        organizationId: target.organizationId,
        projectId: target.projectId,
        connectionId: target.connectionId,
        provider: target.provider,
        reason,
        auditIntentId,
        walletId,
      },
      "custody_wallet_orphan_risk"
    );
  }

  private mapManagedWalletTarget(row: ManagedWalletRow): ManagedRuntimeTarget {
    return {
      kind: "managed",
      provider: this.parseProvider(row.provider),
      organizationId: row.organization_id,
      projectId: row.project_id,
      wallet: {
        walletId: row.wallet_id,
        publicKey: row.wallet_public_key as Address,
        purpose: parseWalletPurpose(row.wallet_purpose),
        status: row.wallet_status,
      },
      isRuntimeAvailable: row.wallet_status === "active",
    };
  }

  /**
   * Refuses a target whose (provider, custody mode) pair the release channel
   * leaves out. A wallet without a Connection is Managed custody, one with a Connection is BYOK.
   *
   * @param target - The custody target about to execute.
   * @param custodyWalletId - The wallet row the caller named, for the refusal log.
   * @throws 403 when the pair is outside the release channel.
   */
  private assertTargetInReleaseChannel(
    target: CustodyRuntimeTarget,
    custodyWalletId?: string
  ): void {
    const mode: CustodyMode = target.kind === "managed" ? "managed" : "byok";
    if (isCustodyProviderAvailable(this.env, target.provider, mode)) {
      return;
    }
    this.logUnavailable(target, "not_in_release_channel", custodyWalletId);
    throw custodyProviderNotInReleaseChannel(target.provider, mode);
  }

  private assertRuntimeExecutionAllowed(
    target: CustodyRuntimeTarget,
    custodyWalletId: string
  ): asserts target is CustodyRuntimeTarget & { wallet: RuntimeWallet } {
    this.assertTargetInReleaseChannel(target, custodyWalletId);
    if (target.kind === "managed") {
      if (!target.isRuntimeAvailable || !target.wallet) {
        this.logUnavailable(target, RUNTIME_EXECUTION_UNAVAILABLE_REASON, custodyWalletId);
        throw conflict("Custody wallet is unavailable", {
          reason: RUNTIME_EXECUTION_UNAVAILABLE_REASON,
        });
      }
      return;
    }

    if (!target.isRuntimeAvailable || !target.wallet) {
      this.logUnavailable(target, "connection_unusable", custodyWalletId);
      throw conflict("Custody Connection is unavailable", {
        reason: RUNTIME_EXECUTION_UNAVAILABLE_REASON,
      });
    }
  }

  private mapConnectionOwnerTarget(row: ConnectionOwnerRow): ConnectionRuntimeTarget {
    return {
      kind: "connection",
      provider: this.parseProvider(row.provider),
      organizationId: row.organization_id,
      projectId: row.project_id,
      connectionId: row.connection_id,
      wallet: null,
      isRuntimeAvailable: this.isConnectionRuntimeAvailable(row),
    };
  }

  private mapConnectionWalletTarget(row: ConnectionWalletRow): ConnectionRuntimeTarget {
    return {
      ...this.mapConnectionOwnerTarget(row),
      wallet: {
        signingMode: row.signing_mode ?? undefined,
        privyOwnerId: row.privy_owner_id ?? undefined,
        walletId: row.wallet_id,
        publicKey: row.wallet_public_key as Address,
        purpose: parseWalletPurpose(row.wallet_purpose),
        status: row.wallet_status,
      },
      isRuntimeAvailable: this.isConnectionRuntimeAvailable(row) && row.wallet_status === "active",
    };
  }

  /**
   * The project's active wallets of both owner kinds in one statement. The
   * caller sorts them (`sortRuntimeWallets` orders by creation time and id), so
   * the statement orders nothing.
   */
  private async findOperationalWallets(
    organizationId: string,
    projectId: string
  ): Promise<OperationalWalletRow[]> {
    return this.db.queryMany<OperationalWalletRow>(
      `SELECT 'managed' AS owner_kind,
              w.id AS wallet_record_id, w.provider,
              w.wallet_id, w.signing_mode,w.privy_owner_id,w.public_key AS wallet_public_key,
              w.label AS wallet_label, w.purpose AS wallet_purpose,
              w.created_at AS wallet_created_at,
              NULL::text AS connection_id, NULL::text AS organization_id,
              NULL::text AS project_id, NULL::text AS connection_status,
              NULL::text AS last_check_status, NULL::text AS credential_status,
              NULL::text AS provider_account_fingerprint, NULL::text AS wallet_status
       FROM custody_wallets w
       WHERE w.custody_connection_id IS NULL
         AND w.organization_id = ?
         AND w.status = 'active'
         AND w.project_id = ?
       UNION ALL
       SELECT 'connection' AS owner_kind,
              w.id AS wallet_record_id, c.provider,
              w.wallet_id, w.signing_mode,w.privy_owner_id,w.public_key AS wallet_public_key,
              w.label AS wallet_label, w.purpose AS wallet_purpose,
              w.created_at AS wallet_created_at,
              c.id AS connection_id, c.organization_id, c.project_id,
              c.status AS connection_status, c.last_check_status,
              pc.status AS credential_status, c.provider_account_fingerprint,
              w.status AS wallet_status
       FROM custody_connections c
       JOIN provider_credentials pc
         ON pc.id = c.provider_credential_id
        AND pc.project_id = c.project_id
       JOIN custody_wallets w ON w.custody_connection_id = c.id
       WHERE c.organization_id = ?
         AND c.project_id = ?
         AND c.status = 'active'
         AND w.status = 'active'`,
      [organizationId, projectId, organizationId, projectId]
    );
  }

  private mapOperationalManagedWallet(
    row: OperationalManagedWalletRow,
    availability: OrganizationProviderAvailabilityResponse,
    managedUseAllowed: boolean
  ): CustodyRuntimeWalletProjection {
    const provider = this.parseProvider(row.provider);
    return {
      id: row.wallet_record_id,
      provider,
      isRuntimeExecutionAllowed:
        managedUseAllowed &&
        isCustodyProviderAvailable(this.env, provider, "managed") &&
        isCustodyProviderEntitled(availability, provider),
      walletId: row.wallet_id,
      publicKey: row.wallet_public_key,
      label: row.wallet_label,
      purpose: parseWalletPurpose(row.wallet_purpose),
      status: "active",
      createdAt: row.wallet_created_at,
    };
  }

  private mapOperationalConnectionWallet(
    row: OperationalConnectionWalletRow,
    availability: OrganizationProviderAvailabilityResponse
  ): CustodyRuntimeWalletProjection {
    const provider = this.parseProvider(row.provider);
    return {
      id: row.wallet_record_id,
      custodyConnectionId: row.connection_id,
      ...(row.signing_mode && { signingMode: row.signing_mode }),
      provider,
      isRuntimeExecutionAllowed:
        this.isConnectionRuntimeAvailable(row) && isCustodyProviderEntitled(availability, provider),
      walletId: row.wallet_id,
      publicKey: row.wallet_public_key,
      label: row.wallet_label,
      purpose: parseWalletPurpose(row.wallet_purpose),
      status: "active",
      createdAt: row.wallet_created_at,
    };
  }

  private isConnectionRuntimeAvailable(row: ConnectionOwnerRow): boolean {
    return isCustodyConnectionRuntimeAvailable(this.env, this.parseProvider(row.provider), row);
  }

  private mapOwnedWallet(row: {
    id: string;
    custody_connection_id: string | null;
    provider: string;
    wallet_id: string;
  }): CustodyOwnedWallet {
    const wallet = {
      id: row.id,
      provider: this.parseProvider(row.provider),
      walletId: row.wallet_id,
    };
    if (row.custody_connection_id === null) return wallet;
    return { ...wallet, custodyConnectionId: row.custody_connection_id };
  }

  private parseProvider(provider: string): CustodyProvider {
    if (CUSTODY_PROVIDERS.includes(provider as CustodyProvider)) {
      return provider as CustodyProvider;
    }

    getLogger().error(
      { provider, targetKind: "connection", reason: "unknown_connection_provider" },
      "custody_runtime_target_unexpected"
    );
    throw internalError();
  }

  private logMissingExactWallet(params: {
    organizationId: string;
    projectId: string;
    custodyWalletId: string;
  }): void {
    logEvent("warn", {
      event: "sdp_api_custody_runtime_target_unavailable",
      organization_id: params.organizationId,
      project_id: params.projectId,
      custody_wallet_id: params.custodyWalletId,
      reason: "exact_wallet_not_found",
    });
  }

  private logUnavailable(
    target: CustodyRuntimeTarget,
    reason:
      | "not_in_release_channel"
      | "runtime_execution_unavailable"
      | "connection_unusable"
      | "connection_changed",
    custodyWalletId?: string
  ): void {
    logEvent("warn", {
      event: "sdp_api_custody_runtime_target_unavailable",
      organization_id: target.organizationId,
      project_id: target.projectId,
      provider: target.provider,
      custody_mode: target.kind === "managed" ? "managed" : "byok",
      target_id: target.kind === "managed" ? null : target.connectionId,
      custody_wallet_id: custodyWalletId,
      reason,
    });
  }
}

/**
 * Every purpose a stored wallet may carry.
 *
 * Derived from the union rather than restated as switch cases, and that is the
 * point: this parser THROWS on anything it does not recognise, so a purpose
 * added to the type and written to a row took the entire wallet list down for
 * the project with "Unknown custody wallet purpose" — the list, the pickers
 * that read it, and every screen built on top.
 *
 * As a `satisfies` record, adding a purpose to `CustodyWalletPurpose` without
 * adding it here is a compile error rather than a runtime outage.
 */
const KNOWN_WALLET_PURPOSES = {
  root: true,
  mint_authority: true,
  freeze_authority: true,
  fee_payer: true,
  transfer: true,
  dvp_settlement_authority: true,
} as const satisfies Record<CustodyWalletPurpose, true>;

function parseWalletPurpose(purpose: string | null): CustodyWalletPurpose | null {
  if (purpose === null) {
    return null;
  }
  if (purpose in KNOWN_WALLET_PURPOSES) {
    return purpose as CustodyWalletPurpose;
  }
  // Still a throw: an unrecognised purpose is untrusted data in a signing path,
  // and guessing at it would let a row nobody wrote decide how a wallet is used.
  throw internalError("Unknown custody wallet purpose");
}

function sortRuntimeWallets(
  wallets: CustodyRuntimeWalletProjection[]
): CustodyRuntimeWalletProjection[] {
  return wallets.sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
  );
}

function connectionTargetSelect(): string {
  return `SELECT c.id AS connection_id, c.organization_id, c.project_id, c.provider,
                 c.status AS connection_status, c.last_check_status,
                 pc.status AS credential_status, c.provider_account_fingerprint,
                 w.wallet_id,w.signing_mode,w.privy_owner_id,
                 w.public_key AS wallet_public_key,
                 w.purpose AS wallet_purpose,
                 w.status AS wallet_status
          FROM custody_connections c
          JOIN provider_credentials pc
            ON pc.id = c.provider_credential_id
           AND pc.project_id = c.project_id
          JOIN custody_wallets w
            ON w.custody_connection_id = c.id`;
}

// Managed wallets only: a BYOK wallet always has its Connection.
function managedWalletSelect(): string {
  return `SELECT w.organization_id, w.project_id, w.provider, w.wallet_id,
                 w.public_key AS wallet_public_key,
                 w.purpose AS wallet_purpose, w.status AS wallet_status
          FROM custody_wallets w`;
}

function connectionCredentialBinding(
  row: Pick<
    ConnectionCredentialRow,
    "connection_id" | "provider_credential_id" | "credential_version" | "secret_version_ref"
  >
): SignerCredentialBinding {
  return {
    connectionId: row.connection_id,
    providerCredentialId: row.provider_credential_id,
    credentialVersion: row.credential_version,
    secretVersionRef: row.secret_version_ref,
  };
}

function isUsableCredentialOwner<
  T extends Pick<
    ConnectionCredentialRow,
    "connection_status" | "last_check_status" | "credential_status" | "provider_account_fingerprint"
  >,
>(row: T): row is T & { provider_account_fingerprint: string } {
  return (
    row.connection_status === "active" &&
    row.last_check_status === "success" &&
    row.credential_status === "active" &&
    row.provider_account_fingerprint !== null
  );
}

/** The Connection's provider and the stored secret version Safe Proxy authenticates with. */
function byokAccess(
  row: ConnectionCredentialRow
): Extract<CustodyAccess, { provider: SafeProxyProvider }> {
  if (!isByokCustodyProvider(row.provider)) throw internalError();
  return { provider: row.provider, credential: storedCredential(row) };
}

function storedCredential(row: ConnectionCredentialRow): CustodyCredential {
  return byokCredentialRef({ secretVersionRef: row.secret_version_ref });
}
