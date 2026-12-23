import { createKoraAdapter, resolveKoraEndpoint } from "@sdp/fee-payment";
import {
  type FeePaymentPort,
  isStructuredProviderRejection,
  type SponsorshipProviderConfiguration,
} from "@sdp/fee-payment/port";
import { currentClusterScope } from "@sdp/rpc/scope";
import type { MovementId, WaistMovement } from "@sdp/types/movements";
import type { SdpModule } from "@sdp/types/release-channels";
import type { Address, Signature } from "@solana/kit";
import type { Context } from "hono";
import { getDb } from "@/db/client";
import { getAuth } from "@/lib/auth";
import { AppError, badRequest, internalError } from "@/lib/errors";
import type { MoneyAdmissionSubject } from "@/lib/money-admission";
import { getDeploymentMode } from "@/lib/runtime-env";
import { logEvent } from "@/runtime/money-path-events";
import { instrumentVendorPort } from "@/runtime/vendor-calls";
import { assertSynchronousCustodyWallet } from "@/services/custody/execution-mode";
import type { Env } from "@/types/env";
import { ProjectService } from "./project.service";
import type { SponsorPrefundGrant } from "./sponsor-lamport-transfers";
import { assertSponsorshipAdmitted, readSponsorshipAdmissionFacts } from "./sponsorship-admission";
import { BudgetedFeePayment, getFullySignedSubmission } from "./sponsorship-budget.service";
import { assertSponsorSignedSameMessage } from "./sponsorship-integrity";

type SponsorshipActorType =
  | "api_key"
  | "payment_request"
  | "project"
  | "subscription"
  | "user"
  | "wallet";

/**
 * Who is sponsored. The environment and cluster are not here: the sponsor reads them from the open
 * cluster scope, so the Kora endpoint, the budget policies and the network-fee read always follow
 * the scope, never a value a caller threads through.
 */
export interface SponsorshipScope {
  organizationId: string;
  projectId: string;
  actor: {
    type: SponsorshipActorType;
    id: string;
  };
}

/**
 * A scope bound to the movement it serves and the custody wallet it pays for, built only inside
 * `createSponsorshipFeePayment`. The sponsor refuses to sign a start the organization may not make
 * right now (HOO-1955), or any movement the principal may not make with that wallet (HOO-2099).
 */
export type SponsorshipMovementScope = SponsorshipScope & {
  movement: MovementId;
  custodyWalletId: string | null;
  /** The one owner-rent prefund this sponsor may fund; null for every non-Earn flow. */
  prefund: SponsorPrefundGrant | null;
};

export interface OwnedSignedSubmission {
  signedTransaction: Uint8Array;
  signature: Signature;
}

export interface PreparedOwnedSubmission extends OwnedSignedSubmission {
  releaseDefinitelyUnbroadcast(error: unknown): Promise<void>;
}

export interface OwnedSubmissionLifecycle {
  persistSigned(submission: OwnedSignedSubmission): Promise<void>;
  /**
   * Records that the send may start. A throw means it never does: `prepareOwnedSubmission`
   * releases its reservation and rethrows the error unchanged.
   */
  markStarted(): Promise<void>;
}

/** App-local extension for SDP-owned submission flows. */
export interface SponsorshipFeePayment extends FeePaymentPort {
  prepareOwnedSubmission(
    transaction: Uint8Array,
    lifecycle: OwnedSubmissionLifecycle
  ): Promise<PreparedOwnedSubmission>;
}

/** Async-only wallets cannot reach a sync sponsor, including address and configuration reads. */
function syncSponsorshipProvider(
  env: Env,
  scope: SponsorshipMovementScope,
  provider: FeePaymentPort
): FeePaymentPort {
  const admit = async () => {
    if (scope.custodyWalletId !== null)
      await assertSynchronousCustodyWallet(env, {
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        custodyWalletId: scope.custodyWalletId,
      });
  };
  return {
    providerId: provider.providerId,
    getFeePayer: async () => {
      await admit();
      return provider.getFeePayer();
    },
    getSponsorshipConfiguration: async () => {
      await admit();
      return provider.getSponsorshipConfiguration();
    },
    signAsFeePayer: async (transaction) => {
      await admit();
      return provider.signAsFeePayer(transaction);
    },
  };
}

/**
 * Local sponsorship: checks money admission before each sponsor
 * signature (one organization read; none for an exit).
 */
function withOwnedSubmissionLifecycle(
  provider: FeePaymentPort,
  admission: { env: Env; scope: SponsorshipMovementScope }
): SponsorshipFeePayment {
  const admit = async () => {
    assertSponsorshipAdmitted(
      admission.scope,
      await readSponsorshipAdmissionFacts(admission.env, admission.scope)
    );
  };
  const signVerified = async (transaction: Uint8Array) => {
    await admit();
    const signedTransaction = await provider.signAsFeePayer(transaction);
    const decoded = await assertSponsorSignedSameMessage({
      requested: transaction,
      sponsorSigned: signedTransaction,
      sponsor: await provider.getFeePayer(),
    });
    return { signedTransaction, decoded };
  };
  return {
    providerId: provider.providerId,
    getFeePayer: () => provider.getFeePayer(),
    signAsFeePayer: async (transaction) => (await signVerified(transaction)).signedTransaction,
    getSponsorshipConfiguration: () => provider.getSponsorshipConfiguration(),
    async prepareOwnedSubmission(transaction, lifecycle) {
      const { decoded } = await signVerified(transaction);
      const submission = {
        ...getFullySignedSubmission(decoded),
        releaseDefinitelyUnbroadcast: async () => {},
      };
      await lifecycle.persistSigned(submission);
      await lifecycle.markStarted();
      return submission;
    },
  };
}

type AppContext = Context<{ Bindings: Env }>;

function requireScopeSegment(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new AppError("INTERNAL_ERROR", `${label} is required`);
  }
  return encodeURIComponent(normalized);
}

/**
 * Build the only Kora `user_id` shape emitted by authenticated SDP paths.
 *
 * Every segment comes from authentication middleware or persisted tenant data;
 * transaction payloads and public caller input never participate in the quota
 * identity.
 */
function buildKoraUserId(scope: SponsorshipScope): string {
  const environment = requireScopeSegment(
    currentClusterScope().environment,
    "Sponsorship environment"
  );
  const organizationId = requireScopeSegment(scope.organizationId, "Sponsorship organization id");
  const projectId = requireScopeSegment(scope.projectId, "Sponsorship project id");
  const actorType = requireScopeSegment(scope.actor.type, "Sponsorship actor type");
  const actorId = requireScopeSegment(scope.actor.id, "Sponsorship actor id");

  return `sdp:v1:${environment}:${organizationId}:project:${projectId}:${actorType}:${actorId}`;
}

/**
 * The one construction of a fee-payment adapter: every sponsor, address read and configuration read
 * goes through it, so they share the Kora endpoint selection and the vendor-call instrumentation.
 *
 * @param env - API environment for provider configuration.
 * @param userId - The Kora `user_id` the adapter forwards.
 * @returns The instrumented adapter for the open scope's cluster.
 */
function instrumentedAdapter(env: Env, userId: string): FeePaymentPort {
  const adapter = createKoraAdapter(env, userId);
  return instrumentVendorPort("kora", adapter, (operation) =>
    operation === "getFeePayer" ? adapter.feePayerReadSource() : undefined
  );
}

/** One refusal signal for HTTP and worker signing, before either projects its error. */
function withRefusalEvents(
  provider: FeePaymentPort,
  scope: SponsorshipMovementScope
): FeePaymentPort {
  const { environment, cluster } = currentClusterScope();
  return {
    providerId: provider.providerId,
    getFeePayer: () => provider.getFeePayer(),
    getSponsorshipConfiguration: () => provider.getSponsorshipConfiguration(),
    async signAsFeePayer(transaction) {
      try {
        return await provider.signAsFeePayer(transaction);
      } catch (error) {
        if (isStructuredProviderRejection(error)) {
          logEvent("warn", {
            event: "sdp_api_sponsorship_refused",
            environment,
            cluster,
            organization_id: scope.organizationId,
            project_id: scope.projectId,
            custody_wallet_id: scope.custodyWalletId,
            movement: scope.movement,
            provider: provider.providerId,
            code: error.code,
          });
        }
        throw error;
      }
    },
  };
}

/**
 * The only sponsor that can sign: binds the scope to its movement, then wraps the adapter in money
 * admission and the budget (managed) or the owned submission lifecycle (local).
 *
 * @param env - API environment for provider, database and Redis access.
 * @param scope - Who is sponsored.
 * @param movement - The movement the sponsored transaction serves, one of the calling module's
 *   (HOO-2098).
 * @param subject - The custody wallet that signs the sponsored transaction, decided against the
 *   principal's wallet scope on every sponsor signature; null only when no custody wallet signs it
 *   (`/pay`).
 * @returns The sponsor.
 */
export function createSponsorshipFeePayment<Module extends SdpModule = never>(
  env: Env,
  scope: SponsorshipScope,
  movement: WaistMovement<Module>,
  subject: MoneyAdmissionSubject,
  prefund: SponsorPrefundGrant | null = null
): SponsorshipFeePayment {
  const admitted: SponsorshipMovementScope = {
    ...scope,
    movement,
    custodyWalletId: subject.custodyWalletId,
    prefund,
  };
  const provider = withRefusalEvents(
    syncSponsorshipProvider(env, admitted, instrumentedAdapter(env, buildKoraUserId(admitted))),
    admitted
  );
  const mode = getDeploymentMode(env);
  switch (mode) {
    case "managed":
      return new BudgetedFeePayment(env, admitted, provider);
    case "local":
      return withOwnedSubmissionLifecycle(provider, { env, scope: admitted });
    default: {
      const unhandled: never = mode;
      throw new Error(`Unhandled deployment mode: ${String(unhandled)}`);
    }
  }
}

/**
 * The fee payer a sponsored transaction will name, for flows that build a
 * transaction someone else signs and submits. Returns only the address: no
 * way to sponsor-sign escapes it, so it needs no movement.
 */
export function resolveSponsoredFeePayer(env: Env, scope: SponsorshipScope): Promise<Address> {
  return instrumentedAdapter(env, buildKoraUserId(scope)).getFeePayer();
}

/**
 * Whether a Kora serves the open scope's cluster, so a flow that may degrade to signer-paid fees
 * can decide before it asks for a sponsor.
 *
 * @param env - API environment naming the per-cluster Kora endpoints.
 * @returns True when the scope's cluster has a Kora.
 */
export function isKoraSponsorshipConfigured(env: Env): boolean {
  return resolveKoraEndpoint(env) !== null;
}

/** Read the open scope's cluster's Kora security configuration through the same construction. */
export async function getManagedSponsorshipProviderConfiguration(
  env: Env
): Promise<SponsorshipProviderConfiguration> {
  return instrumentedAdapter(
    env,
    "sdp:v1:system:sponsorship-reconciliation"
  ).getSponsorshipConfiguration();
}

/**
 * Resolve the request's sponsorship scope. The project comes from the open cluster scope the
 * project middleware opened; only the organization and actor come from authentication.
 *
 * @param c - The request context, inside the project middleware's cluster scope.
 * @returns The sponsorship scope.
 * @throws AppError 400 when the open scope has no project.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 */
export function resolveRequestSponsorshipScope(c: AppContext): SponsorshipScope {
  const auth = getAuth(c);
  const { projectId } = currentClusterScope();
  if (projectId === null) {
    throw badRequest("Project scope is required");
  }

  return {
    organizationId: auth.organizationId,
    projectId,
    actor:
      auth.authType === "api_key"
        ? { type: "api_key", id: auth.id }
        : { type: "user", id: auth.id },
  };
}

/**
 * Resolve a sponsorship scope from persisted project ownership, for work with no request (jobs,
 * `/pay`) or that acts for a stored owner. The project must belong to the open scope's
 * environment: the sponsor pays on the scope's cluster, so a project from the other environment
 * would be sponsored by the wrong cluster's Fee Payer.
 *
 * @param env - API environment for database access.
 * @param owner - The persisted owner of the sponsored work.
 * @param owner.organizationId - The organization the project must belong to.
 * @param owner.projectId - The project the work belongs to.
 * @param owner.actor - The quota actor; its id comes from persisted service state (for example a
 *   custody wallet id), never a public request field.
 * @returns The sponsorship scope.
 * @throws AppError `FORBIDDEN` when the project is missing, inactive or in another organization.
 * @throws AppError `INTERNAL_ERROR` when the project's environment is not the open scope's.
 * @throws SdpRpcError `CLUSTER_SCOPE_MISSING` outside a cluster scope.
 */
export async function resolveProjectSponsorshipScope(
  env: Env,
  owner: { organizationId: string; projectId: string; actor: SponsorshipScope["actor"] }
): Promise<SponsorshipScope> {
  const project = await new ProjectService(getDb(env)).getProject(owner.projectId);
  if (!project || project.organizationId !== owner.organizationId || project.status !== "active") {
    throw new AppError("FORBIDDEN", "Sponsorship project is not active or accessible");
  }
  const scopeEnvironment = currentClusterScope().environment;
  if (project.environment !== scopeEnvironment) {
    throw internalError(
      `Sponsorship for a ${project.environment} project opened in a ${scopeEnvironment} cluster scope`
    );
  }

  return {
    organizationId: project.organizationId,
    projectId: project.id,
    actor: owner.actor,
  };
}
