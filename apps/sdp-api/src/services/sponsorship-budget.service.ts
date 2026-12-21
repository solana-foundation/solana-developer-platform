import { createHash } from "node:crypto";
import { priceSponsoredTransaction } from "@sdp/fee-payment/chain-reads";
import {
  FeePaymentError,
  type FeePaymentPort,
  isStructuredProviderRejection,
  type SponsorshipProviderConfiguration,
} from "@sdp/fee-payment/port";
import { type ClusterScope, currentClusterScope } from "@sdp/rpc/scope";
import {
  type Address,
  assertIsFullySignedTransaction,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  type Transaction,
} from "@solana/kit";
import { getDb } from "@/db/client";
import {
  type CreateSponsorshipReservationInput,
  type SignaturePersistResult,
  type SponsorshipBudgetPolicy,
  SponsorshipBudgetRepository,
  type SponsorshipNetwork,
  type SponsorshipReservation,
  type SponsorshipReservationStatus,
  sponsorshipNetworkForCluster,
} from "@/db/repositories/sponsorship-budget.repository";
import { getDeploymentMode } from "@/lib/runtime-env";
import { describeError, logEvent } from "@/runtime/money-path-events";
import { SponsorshipBudgetRedis } from "@/runtime/sponsorship-budget-redis";
import {
  assertSponsorSignedSameMessage,
  SponsorMessageMismatchError,
  SponsorResponseUndecodableError,
  SponsorResponseUnusableError,
} from "@/services/sponsorship-integrity";
import type { Env } from "@/types/env";
import { assertSponsorLamportTransfers } from "./sponsor-lamport-transfers";
import type {
  OwnedSignedSubmission,
  OwnedSubmissionLifecycle,
  PreparedOwnedSubmission,
  SponsorshipFeePayment,
  SponsorshipMovementScope,
} from "./sponsorship.service";
import { assertSponsorshipAdmitted, readSponsorshipAdmissionFacts } from "./sponsorship-admission";

const MAX_SAFE_LAMPORTS = BigInt(Number.MAX_SAFE_INTEGER);

type BudgetRepository = Pick<
  SponsorshipBudgetRepository,
  | "resolvePolicies"
  | "loadWindowAdmissionSnapshot"
  | "getReservation"
  | "createReservation"
  | "reopenReleasedReservation"
  | "markSigned"
  | "markSubmitted"
  | "markChargedUnknown"
  | "markReleased"
  | "settleReservation"
  | "markRedisSettled"
  | "tripGlobalBreaker"
>;

export function getFullySignedSubmission(decoded: Transaction): OwnedSignedSubmission {
  try {
    assertIsFullySignedTransaction(decoded);
  } catch {
    throw new Error("Sponsored transaction is not fully signed");
  }
  return {
    signedTransaction: new Uint8Array(getTransactionEncoder().encode(decoded)),
    signature: getSignatureFromTransaction(decoded),
  };
}

type BudgetRedis = Pick<SponsorshipBudgetRedis, "reserve" | "cancel" | "settle" | "syncPolicy">;

export interface BudgetedFeePaymentDependencies {
  repository?: BudgetRepository;
  budgetRedis?: BudgetRedis;
  priceTransaction?: typeof priceSponsoredTransaction;
  now?: () => Date;
}

type AdmissionCancel = Parameters<SponsorshipBudgetRedis["cancel"]>[0];
type AdmissionSettlement = Parameters<SponsorshipBudgetRedis["settle"]>[0];
type AdmissionResult = {
  id: string;
  attempt: number;
  replay: SponsorshipReservation | null;
  cancel: AdmissionCancel | null;
  settlement: AdmissionSettlement | null;
  feePayer: Address;
  requested: Transaction;
};
type DurableAdmission =
  | { kind: "owned" | "replay"; result: AdmissionResult }
  | { kind: "in_progress" };
type AdmissionContext = {
  id: string;
  network: SponsorshipNetwork;
  decoded: Transaction;
  amount: number;
  transactionDigest: string;
  feePayer: Address;
  providerConfigFingerprint: string;
  recentBlockhash: string;
  lastValidBlockHeight: bigint;
  hourBucket: string;
  dayBucket: string;
};

function encodeBase64(value: Uint8Array): string {
  return getBase64Decoder().decode(value);
}

function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(getBase64Encoder().encode(value));
}

function getRecentBlockhash(transaction: Uint8Array): string {
  const decoded = getTransactionDecoder().decode(transaction);
  const message = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
  if (!("lifetimeToken" in message) || typeof message.lifetimeToken !== "string") {
    throw new FeePaymentError(
      "Sponsored transaction does not contain a recent blockhash",
      "SIGNING_FAILED"
    );
  }
  return message.lifetimeToken;
}

function utcBuckets(now: Date): { hour: string; day: string } {
  const iso = now.toISOString();
  return { hour: `${iso.slice(0, 13)}:00:00.000Z`, day: `${iso.slice(0, 10)}T00:00:00.000Z` };
}

function policyVersions(policies: SponsorshipBudgetPolicy[]): Record<string, number> {
  return Object.fromEntries(policies.map((policy) => [policy.id, policy.version]));
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return '"__undefined__"';
  if (typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  throw new Error("Unsupported sponsorship provider configuration value");
}

/**
 * The message digest a sponsorship reservation is keyed by, so a caller can bind an audit record
 * to the reservation `signAsFeePayer` will admit before it signs.
 *
 * @param messageBytes - The compiled message of the transaction to sponsor.
 * @returns The hex SHA-256 digest of the message bytes.
 */
export function sponsoredMessageDigest(messageBytes: Transaction["messageBytes"]): string {
  return createHash("sha256").update(new Uint8Array(messageBytes)).digest("hex");
}

/** Stable digest of every provider setting that can increase fee-payer outflow. */
export function sponsorshipProviderConfigFingerprint(
  configuration: SponsorshipProviderConfiguration
): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        maxAllowedLamports: configuration.maxAllowedLamports,
        // No longer sizes the ceiling, but it stays an input: every open reservation pins a
        // fingerprint that includes it, and the reconciler trips on any mismatch.
        feePayerMayTransferLamports: configuration.feePayerMayTransferLamports,
        feePayerPolicy: configuration.feePayerPolicy,
      })
    )
    .digest("hex");
}

// A deliberate denial before signing is definitive. A policy read failure or
// ambiguous provider response must retain the original attempt for recovery.
export class SponsorshipDisabledError extends FeePaymentError {
  constructor() {
    super("Sponsorship is disabled for this scope", "PROVIDER_NOT_AVAILABLE");
  }
}

/** Quote-time check only. Signing still admits against the current policy after durable replay. */
export async function isSponsorshipBudgetEnabled(
  env: Env,
  scope: Pick<SponsorshipMovementScope, "organizationId" | "projectId">
): Promise<boolean> {
  if (getDeploymentMode(env) === "local") return true;
  const policies = await new SponsorshipBudgetRepository(getDb(env)).resolvePolicies({
    network: sponsorshipNetworkForCluster(currentClusterScope().cluster),
    organizationId: scope.organizationId,
    projectId: scope.projectId,
  });
  return policies.every((policy) => policy.enabled);
}

export class BudgetedFeePayment implements SponsorshipFeePayment {
  readonly providerId: string;
  /** The open scope's environment and its cluster's budget network, read once at construction. */
  private readonly environment: ClusterScope["environment"];
  private readonly network: SponsorshipNetwork;
  private readonly repository: BudgetRepository;
  private readonly budgetRedis: BudgetRedis;
  private readonly priceTransaction: typeof priceSponsoredTransaction;
  private readonly now: () => Date;

  constructor(
    private readonly env: Env,
    private readonly scope: SponsorshipMovementScope,
    private readonly provider: FeePaymentPort,
    dependencies: BudgetedFeePaymentDependencies = {}
  ) {
    this.providerId = provider.providerId;
    const { environment, cluster } = currentClusterScope();
    this.environment = environment;
    this.network = sponsorshipNetworkForCluster(cluster);
    this.repository = dependencies.repository ?? new SponsorshipBudgetRepository(getDb(env));
    this.budgetRedis = dependencies.budgetRedis ?? new SponsorshipBudgetRedis(env);
    this.priceTransaction = dependencies.priceTransaction ?? priceSponsoredTransaction;
    this.now = dependencies.now ?? (() => new Date());
  }

  getFeePayer(): Promise<Address> {
    return this.provider.getFeePayer();
  }

  getSponsorshipConfiguration(): Promise<SponsorshipProviderConfiguration> {
    return this.provider.getSponsorshipConfiguration();
  }

  private async verifySponsorResponse(
    sponsorSigned: Uint8Array,
    reservation: AdmissionResult
  ): Promise<Transaction> {
    try {
      return await assertSponsorSignedSameMessage({
        requested: reservation.requested,
        sponsorSigned,
        sponsor: reservation.feePayer,
      });
    } catch (error) {
      if (error instanceof SponsorResponseUndecodableError) {
        return this.accountingUnavailable(
          this.network,
          "Signed sponsorship result could not be reconstructed",
          "Sponsor response bytes were undecodable",
          error
        );
      }
      if (error instanceof SponsorResponseUnusableError) {
        await this.releaseDeterministic(reservation, error);
      } else {
        await this.markAmbiguous(reservation, error);
      }
      throw error;
    }
  }

  private async replayedSponsorTransaction(reservation: AdmissionResult): Promise<Uint8Array> {
    const stored = reservation.replay?.signedTransaction;
    if (!stored) {
      throw new FeePaymentError(
        "Stored sponsored transaction does not match the requested message",
        "PROVIDER_NOT_AVAILABLE"
      );
    }
    const replayed = decodeBase64(stored);
    try {
      await assertSponsorSignedSameMessage({
        requested: reservation.requested,
        sponsorSigned: replayed,
        sponsor: reservation.feePayer,
      });
    } catch (error) {
      logEvent("error", {
        event: "sdp_api_sponsorship_replay_integrity_failure",
        reservation_id: reservation.id,
        failure_class:
          error instanceof SponsorMessageMismatchError
            ? "mismatch"
            : error instanceof SponsorResponseUnusableError
              ? "unusable"
              : error instanceof SponsorResponseUndecodableError
                ? "undecodable"
                : "invalid_signature",
        organization_id: this.scope.organizationId,
        project_id: this.scope.projectId,
        reason: describeError(error),
      });
      throw new FeePaymentError(
        "Stored sponsored transaction does not match the requested message",
        "PROVIDER_NOT_AVAILABLE",
        error instanceof Error ? error : undefined
      );
    }
    return replayed;
  }

  async signAsFeePayer(transaction: Uint8Array): Promise<Uint8Array> {
    const reservation = await this.admit(transaction);
    if (reservation.replay?.signedTransaction) {
      return this.replayedSponsorTransaction(reservation);
    }
    let signed: Uint8Array;
    try {
      signed = await this.provider.signAsFeePayer(transaction);
    } catch (error) {
      if (isStructuredProviderRejection(error)) {
        // Kora answered with a policy verdict, so nothing was signed and the
        // same bytes will be refused again. Release so a corrected retry is
        // not blocked by a charged_unknown row.
        await this.releaseDeterministic(reservation, error);
        throw error;
      }
      // Otherwise, once custody has been asked to sign, no error proves that a
      // usable signature was not produced before the response was lost.
      // Retain the full reservation and block an unsafe replay.
      await this.markAmbiguous(reservation, error);
      throw error;
    }
    const signedTransaction = await this.verifySponsorResponse(signed, reservation);
    const signature = getSignatureFromTransaction(signedTransaction);
    let result: SignaturePersistResult;
    try {
      result = await this.repository.markSigned(
        reservation.id,
        reservation.attempt,
        encodeBase64(signed),
        signature
      );
    } catch (error) {
      return this.accountingUnavailable(
        this.network,
        "Signed sponsorship outcome could not be persisted",
        "Signed sponsorship persistence failed",
        error
      );
    }
    if (result === "duplicate_signature") {
      await this.releaseDuplicateSignature(reservation);
      return signed;
    }
    if (
      result !== "persisted" &&
      !(await this.durablyAdvanced(reservation, [
        "signed",
        "submitted",
        "committed",
        "charged_unknown",
      ]))
    ) {
      return this.accountingUnavailable(
        this.network,
        "Signed sponsorship outcome could not be persisted",
        "Signed sponsorship outcome lost its durable state transition"
      );
    }
    return signed;
  }

  async prepareOwnedSubmission(
    transaction: Uint8Array,
    lifecycle: OwnedSubmissionLifecycle
  ): Promise<PreparedOwnedSubmission> {
    const reservation = await this.admit(transaction);
    if (reservation.replay) {
      throw new FeePaymentError(
        "An identical owned submission is already in progress",
        "PROVIDER_NOT_AVAILABLE"
      );
    }
    let signedTransaction: Uint8Array;
    try {
      signedTransaction = await this.provider.signAsFeePayer(transaction);
    } catch (error) {
      // As in signAsFeePayer: a structured Kora verdict proves nothing was signed.
      if (isStructuredProviderRejection(error)) {
        await this.releaseDeterministic(reservation, error);
        throw error;
      }
      await this.markAmbiguous(reservation, error);
      throw error;
    }
    const decoded = await this.verifySponsorResponse(signedTransaction, reservation);
    let submission: PreparedOwnedSubmission;
    try {
      // Before anything is persisted: a refusal here must not leave a saved signature behind on
      // the caller's row, which only a definite send refusal clears.
      const policies = await this.resolveEnabledPolicies(this.network);
      if (policies.some((policy) => !policy.enabled)) {
        throw new FeePaymentError(
          "Sponsorship is disabled for this scope",
          "PROVIDER_NOT_AVAILABLE"
        );
      }
      submission = {
        ...getFullySignedSubmission(decoded),
        releaseDefinitelyUnbroadcast: (error) =>
          this.releaseDeterministic(reservation, error, "after_submission"),
      };
      const signedResult = await this.repository.markSigned(
        reservation.id,
        reservation.attempt,
        encodeBase64(signedTransaction),
        submission.signature
      );
      if (signedResult !== "persisted") {
        throw new FeePaymentError(
          "Owned sponsorship signature could not be persisted",
          "PROVIDER_NOT_AVAILABLE"
        );
      }
      await lifecycle.persistSigned(submission);
    } catch (error) {
      await this.releaseDeterministic(reservation, error);
      throw error;
    }
    try {
      await lifecycle.markStarted();
    } catch (error) {
      // The caller sends only after this method returns and nothing resends saved bytes, so a
      // failed marker write proves this submission was never broadcast, even when the write
      // committed and only its reply was lost (APE-841).
      try {
        await this.releaseDeterministic(reservation, error);
      } catch (releaseError) {
        // The release reports its own outage (breaker, accounting log); the marker failure stays
        // the answer so the payment row fails instead of staying processing.
        logEvent("error", {
          event: "sdp_api_sponsorship_unstarted_release_failed",
          network: this.network,
          organization_id: this.scope.organizationId,
          project_id: this.scope.projectId,
          reservation_id: reservation.id,
          signature: submission.signature,
          ...describeError(releaseError),
        });
      }
      throw error;
    }
    let submittedResult: SignaturePersistResult;
    try {
      submittedResult = await this.repository.markSubmitted(
        reservation.id,
        reservation.attempt,
        submission.signature
      );
    } catch (error) {
      return this.accountingUnavailable(
        this.network,
        "Owned submission accounting could not be persisted",
        "Owned submission accounting persistence failed",
        error,
        { signature: submission.signature, reservationId: reservation.id }
      );
    }
    if (
      submittedResult !== "persisted" &&
      !(await this.durablyAdvanced(reservation, ["submitted", "committed", "charged_unknown"]))
    ) {
      return this.accountingUnavailable(
        this.network,
        "Owned submission accounting could not be persisted",
        "Owned submission accounting lost its durable state transition",
        undefined,
        { signature: submission.signature, reservationId: reservation.id }
      );
    }
    return submission;
  }

  private async admit(transaction: Uint8Array): Promise<AdmissionResult> {
    const context = await this.prepareAdmission(transaction);
    // Money admission (HOO-1955) is read alongside the reservation and decided
    // after replay: a sponsorship already signed is returned as it was, and only
    // a new signature can be refused.
    const [durableReservation, admissionFacts] = await Promise.all([
      this.readReservation(context),
      readSponsorshipAdmissionFacts(this.env, this.scope),
    ]);
    const durableReplay = this.resolveDurableReplay(context, durableReservation);
    if (durableReplay) return durableReplay;
    assertSponsorshipAdmitted(this.scope, admissionFacts);
    if (this.network === "mainnet") {
      assertSponsorLamportTransfers({
        transaction: context.decoded,
        sponsor: context.feePayer,
        movement: this.scope.movement,
        prefund: this.scope.prefund,
      });
    }
    const attempt =
      durableReservation?.status === "released"
        ? durableReservation.attempt + 1
        : (durableReservation?.attempt ?? 1);
    return this.admitAgainstCurrentPolicy(context, attempt);
  }

  private async prepareAdmission(transaction: Uint8Array): Promise<AdmissionContext> {
    const network = this.network;
    let providerConfig: Awaited<ReturnType<FeePaymentPort["getSponsorshipConfiguration"]>>;
    let price: Awaited<ReturnType<typeof priceSponsoredTransaction>>;
    try {
      [providerConfig, price] = await Promise.all([
        this.provider.getSponsorshipConfiguration(),
        this.priceTransaction(transaction),
      ]);
    } catch (error) {
      throw new FeePaymentError(
        "Sponsorship preflight is unavailable",
        "PROVIDER_NOT_AVAILABLE",
        error instanceof Error ? error : undefined
      );
    }
    // The policy read is not bound to the signature Kora returns, so the
    // reservation assumes the worst outflow Kora allows; reconciliation settles
    // the actual lamports from the chain.
    const ceiling = price.networkFee + providerConfig.maxAllowedLamports;
    if (ceiling < 0n || ceiling > MAX_SAFE_LAMPORTS) {
      throw new FeePaymentError(
        "Sponsored transaction cost cannot be represented safely",
        "TRANSACTION_TOO_LARGE"
      );
    }
    const amount = Number(ceiling);
    const providerConfigFingerprint = sponsorshipProviderConfigFingerprint(providerConfig);
    const decodedTransaction = getTransactionDecoder().decode(transaction);
    const recentBlockhash = getRecentBlockhash(transaction);
    const transactionDigest = sponsoredMessageDigest(decodedTransaction.messageBytes);
    const id = `sbr_${createHash("sha256")
      .update(
        JSON.stringify({
          network,
          productEnvironment: this.environment,
          organizationId: this.scope.organizationId,
          projectId: this.scope.projectId,
          actor: this.scope.actor,
          feePayer: providerConfig.signerAddress,
          transactionDigest,
        })
      )
      .digest("hex")}`;
    const buckets = utcBuckets(this.now());
    return {
      id,
      network,
      decoded: decodedTransaction,
      amount,
      transactionDigest,
      feePayer: providerConfig.signerAddress,
      providerConfigFingerprint,
      recentBlockhash,
      lastValidBlockHeight: price.lastValidBlockHeight,
      hourBucket: buckets.hour,
      dayBucket: buckets.day,
    };
  }

  private resolveDurableReplay(
    context: AdmissionContext,
    durableReplay: SponsorshipReservation | null
  ): AdmissionResult | null {
    if (durableReplay && reservationHasResponse(durableReplay)) {
      return {
        id: context.id,
        attempt: durableReplay.attempt,
        replay: durableReplay,
        cancel: null,
        settlement: null,
        feePayer: context.feePayer,
        requested: context.decoded,
      };
    }
    if (durableReplay?.status === "charged_unknown") {
      throw new FeePaymentError(
        "Previous sponsorship outcome is ambiguous and cannot be retried safely",
        "PROVIDER_NOT_AVAILABLE"
      );
    }
    return null;
  }

  private async resolveEnabledPolicies(
    network: SponsorshipNetwork
  ): Promise<SponsorshipBudgetPolicy[]> {
    let policies: SponsorshipBudgetPolicy[];
    try {
      policies = await this.repository.resolvePolicies({
        network,
        organizationId: this.scope.organizationId,
        projectId: this.scope.projectId,
      });
    } catch (error) {
      return this.accountingUnavailable(
        network,
        "Sponsorship policy resolution is unavailable",
        "Policy resolution failed",
        error
      );
    }
    return policies;
  }

  private async assertSponsorshipEnabled(
    context: AdmissionContext,
    policies: SponsorshipBudgetPolicy[],
    durable: DurableAdmission | null,
    reservationAttempt: number
  ): Promise<void> {
    if (policies.every((policy) => policy.enabled)) return;
    if (durable?.kind === "owned") {
      await this.releaseDurable(
        context,
        reservationAttempt,
        "sponsorship disabled during admission"
      );
    }
    throw new SponsorshipDisabledError();
  }

  private async admitAgainstCurrentPolicy(
    context: AdmissionContext,
    reservationAttempt: number
  ): Promise<AdmissionResult> {
    let durable: DurableAdmission | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const policies = await this.resolveEnabledPolicies(context.network);
      await this.assertSponsorshipEnabled(context, policies, durable, reservationAttempt);
      if (!durable) {
        durable = await this.persistReservationDurable(context, policies, reservationAttempt);
        if (durable.kind === "replay") return durable.result;
        if (durable.kind === "in_progress") {
          throw new FeePaymentError(
            "An identical sponsorship operation is already in progress",
            "PROVIDER_NOT_AVAILABLE"
          );
        }
      }
      const admission = await this.reserveBudget(context, policies, reservationAttempt);
      if (admission === "stale_policy" && attempt === 0) continue;
      if (admission === "denied" || admission === "stale_policy") {
        await this.releaseDurable(
          context,
          reservationAttempt,
          admission === "denied"
            ? "budget exceeded during admission"
            : "policy changed during admission"
        );
        throw new FeePaymentError(
          admission === "denied"
            ? "Sponsorship budget exceeded"
            : "Sponsorship policy changed during admission",
          admission === "denied" ? "RATE_LIMITED" : "PROVIDER_NOT_AVAILABLE"
        );
      }
      if (admission === "duplicate") {
        await this.releaseDurable(
          context,
          reservationAttempt,
          "redundant redis reservation during admission"
        );
        throw new FeePaymentError(
          "An identical sponsorship operation is already in progress",
          "PROVIDER_NOT_AVAILABLE"
        );
      }
      return durable.result;
    }
    if (durable?.kind === "owned") {
      await this.releaseDurable(context, reservationAttempt, "policy changed during admission");
    }
    throw new FeePaymentError(
      "Sponsorship policy changed during admission",
      "PROVIDER_NOT_AVAILABLE"
    );
  }

  private async reserveBudget(
    context: AdmissionContext,
    policies: SponsorshipBudgetPolicy[],
    attempt: number
  ): Promise<Awaited<ReturnType<SponsorshipBudgetRedis["reserve"]>>> {
    try {
      const { usage, liveReservations } = await this.repository.loadWindowAdmissionSnapshot({
        network: context.network,
        organizationId: this.scope.organizationId,
        projectId: this.scope.projectId,
        hourBucket: context.hourBucket,
        dayBucket: context.dayBucket,
        excludeReservationId: context.id,
      });
      return await this.budgetRedis.reserve({
        network: context.network,
        organizationId: this.scope.organizationId,
        projectId: this.scope.projectId,
        hourBucket: context.hourBucket,
        dayBucket: context.dayBucket,
        reservationId: context.id,
        attempt,
        amount: context.amount,
        policies,
        usage,
        liveReservations,
      });
    } catch (error) {
      return this.accountingUnavailable(
        context.network,
        "Sponsorship budget admission is unavailable",
        "Budget reconstruction or Redis admission failed",
        error
      );
    }
  }

  private async persistReservationDurable(
    context: AdmissionContext,
    policies: SponsorshipBudgetPolicy[],
    attempt: number
  ): Promise<DurableAdmission> {
    const cancel = this.cancelInput(context, attempt);
    const reservationInput: CreateSponsorshipReservationInput = {
      id: context.id,
      network: context.network,
      productEnvironment: this.environment,
      organizationId: this.scope.organizationId,
      projectId: this.scope.projectId,
      actorType: this.scope.actor.type,
      actorId: this.scope.actor.id,
      transactionDigest: context.transactionDigest,
      feePayer: context.feePayer,
      providerConfigFingerprint: context.providerConfigFingerprint,
      recentBlockhash: context.recentBlockhash,
      lastValidBlockHeight: context.lastValidBlockHeight,
      reservedLamports: context.amount,
      hourBucket: context.hourBucket,
      dayBucket: context.dayBucket,
      policyVersions: policyVersions(policies),
    };
    const owned = (): DurableAdmission => ({
      kind: "owned",
      result: {
        id: context.id,
        attempt,
        replay: null,
        cancel,
        settlement: this.settlementInput(context, attempt),
        feePayer: context.feePayer,
        requested: context.decoded,
      },
    });
    try {
      if (attempt === 1 && (await this.repository.createReservation(reservationInput))) {
        return owned();
      }
      const existing = await this.repository.getReservation(context.id);
      if (existing?.status === "released" && existing.attempt + 1 === attempt) {
        const reopenedAttempt = await this.repository.reopenReleasedReservation(
          reservationInput,
          existing.attempt
        );
        if (reopenedAttempt === attempt) {
          return owned();
        }
      }
      if (existing && reservationHasResponse(existing)) {
        return {
          kind: "replay",
          result: {
            id: context.id,
            attempt: existing.attempt,
            replay: existing,
            cancel: null,
            settlement: null,
            feePayer: context.feePayer,
            requested: context.decoded,
          },
        };
      }
      if (existing) {
        return { kind: "in_progress" };
      }
      throw new Error("Reservation insert conflicted without a durable ledger row");
    } catch (error) {
      if (error instanceof FeePaymentError) {
        throw error;
      }
      return this.accountingUnavailable(
        context.network,
        "Sponsorship reservation persistence is unavailable",
        "Durable reservation persistence failed",
        error
      );
    }
  }

  private async releaseDurable(
    context: AdmissionContext,
    attempt: number,
    reason: string
  ): Promise<void> {
    try {
      await this.repository.markReleased(context.id, attempt, reason);
      await this.repository.markRedisSettled(context.id, attempt);
    } catch (error) {
      return this.accountingUnavailable(
        context.network,
        "Sponsorship reservation release is unavailable",
        "Durable reservation release failed",
        error
      );
    }
  }

  private async readReservation(context: AdmissionContext): Promise<SponsorshipReservation | null> {
    try {
      return await this.repository.getReservation(context.id);
    } catch (error) {
      return this.accountingUnavailable(
        context.network,
        "Sponsorship reservation state is unavailable",
        "Durable reservation read failed",
        error
      );
    }
  }

  private cancelInput(context: AdmissionContext, attempt: number): AdmissionCancel {
    return {
      network: context.network,
      organizationId: this.scope.organizationId,
      projectId: this.scope.projectId,
      hourBucket: context.hourBucket,
      dayBucket: context.dayBucket,
      reservationId: context.id,
      attempt,
    };
  }

  private settlementInput(context: AdmissionContext, attempt: number): AdmissionSettlement {
    return {
      ...this.cancelInput(context, attempt),
      reservedLamports: context.amount,
      actualLamports: context.amount,
    };
  }

  private async tripBreaker(network: SponsorshipNetwork, reason: string): Promise<void> {
    const policy = await this.repository.tripGlobalBreaker(network, reason);
    logEvent("error", {
      event: "sdp_api_sponsorship_breaker_tripped",
      network,
      reason,
      already_tripped: policy === null,
      organization_id: this.scope.organizationId,
      project_id: this.scope.projectId,
    });
    if (policy) await this.budgetRedis.syncPolicy(policy);
  }

  private async durablyAdvanced(
    reservation: AdmissionResult,
    forwardStatuses: SponsorshipReservationStatus[]
  ): Promise<boolean> {
    let current: SponsorshipReservation | null;
    try {
      current = await this.repository.getReservation(reservation.id);
    } catch {
      return false;
    }
    return Boolean(
      current && current.attempt === reservation.attempt && forwardStatuses.includes(current.status)
    );
  }

  private async accountingUnavailable(
    network: SponsorshipNetwork,
    message: string,
    breakerReason: string,
    error?: unknown,
    // On post-broadcast paths, carry the one fact that makes the forced manual
    // reconciliation trivial: the broadcast signature (a public on-chain
    // identifier — redaction-safe) and the reservation it belongs to.
    submission?: { signature: string; reservationId: string }
  ): Promise<never> {
    logEvent("error", {
      event: "sdp_api_sponsorship_accounting_unavailable",
      network,
      reason: breakerReason,
      organization_id: this.scope.organizationId,
      project_id: this.scope.projectId,
      ...(submission === undefined
        ? {}
        : { signature: submission.signature, reservation_id: submission.reservationId }),
      ...(error === undefined ? {} : describeError(error)),
    });
    try {
      await this.tripBreaker(network, breakerReason);
    } catch {
      // The original accounting outage remains the primary failure. Admission
      // still fails closed even when the breaker cannot be synchronized.
    }
    throw new FeePaymentError(
      message,
      "PROVIDER_NOT_AVAILABLE",
      error instanceof Error ? error : undefined
    );
  }

  private async markAmbiguous(reservation: AdmissionResult, error: unknown): Promise<void> {
    const reason = error instanceof Error ? error.message : "Unknown Kora failure";
    try {
      const persisted = await this.repository.markChargedUnknown(
        reservation.id,
        reservation.attempt,
        reason
      );
      if (persisted) return;
    } catch (persistenceError) {
      return this.accountingUnavailable(
        this.network,
        "Ambiguous sponsorship outcome could not be persisted",
        "Failed to persist ambiguous Kora outcome",
        persistenceError
      );
    }
    return this.accountingUnavailable(
      this.network,
      "Ambiguous sponsorship outcome could not be persisted",
      "Ambiguous sponsorship state transition was lost"
    );
  }

  private async releaseDuplicateSignature(
    reservation: Awaited<ReturnType<BudgetedFeePayment["admit"]>>
  ): Promise<void> {
    await this.releaseDeterministic(
      reservation,
      new FeePaymentError("Transaction already sponsored under another reservation", "RATE_LIMITED")
    );
  }

  private async releaseDeterministic(
    reservation: Awaited<ReturnType<BudgetedFeePayment["admit"]>>,
    error: unknown,
    boundary: "before_submission" | "after_submission" = "before_submission"
  ): Promise<void> {
    const reason = error instanceof Error ? error.message : "Kora rejected sponsorship";
    let released: boolean;
    try {
      released =
        boundary === "after_submission"
          ? await this.repository.settleReservation(
              reservation.id,
              reservation.attempt,
              "released",
              0,
              reason
            )
          : await this.repository.markReleased(reservation.id, reservation.attempt, reason);
    } catch (releaseError) {
      return this.accountingUnavailable(
        this.network,
        "Sponsorship release state is unavailable",
        "Deterministic release persistence failed",
        releaseError
      );
    }
    if (!released || !reservation.settlement) {
      await this.tripBreaker(
        this.network,
        "Deterministic release lost its durable ownership transition"
      );
      throw new FeePaymentError(
        "Sponsorship release could not be persisted safely",
        "PROVIDER_NOT_AVAILABLE"
      );
    }
    try {
      await this.budgetRedis.settle({
        ...reservation.settlement,
        actualLamports: 0,
        detectMissingReservation: true,
      });
      const persisted = await this.repository.markRedisSettled(reservation.id, reservation.attempt);
      if (!persisted) throw new Error("Released reservation lost its Redis settlement ownership");
    } catch (compensationError) {
      return this.accountingUnavailable(
        this.network,
        "Sponsorship release accounting is unavailable",
        "Redis release invariant failed",
        compensationError
      );
    }
  }
}

function reservationHasResponse(reservation: SponsorshipReservation): boolean {
  return (
    ["signed", "submitted", "committed"].includes(reservation.status) &&
    Boolean(reservation.signedTransaction)
  );
}
