import { compareDecimalAmounts, isDecimalString } from "@sdp/solana/amount";
import type { SdpEnvironment } from "@sdp/types/api-keys";
import { CUSTODY_ASYNC_OPEN_STATUSES } from "@sdp/types/custody-async-transactions";
import type {
  EarnExecutionModel,
  EarnMovementDirection,
  EarnMovementStatus,
} from "@sdp/types/earn";
import {
  EARN_CLOSED_VAULT_WITHDRAWAL_REQUEST_STATUSES,
  EARN_MOVEMENT_DIRECTIONS,
  EARN_MOVEMENT_TRANSITIONS,
  EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES,
} from "@sdp/types/earn";
import {
  EARN_PROVIDER_REPORT_TRANSITIONS,
  type EarnProviderReport,
  type EarnProviderSettlement,
  type EarnProviderSettlementHold,
  earnProviderReportSchema,
  earnProviderSettlementHoldSchema,
  earnProviderSettlementSchema,
} from "@sdp/types/earn-provider-orders";
import {
  type EarnTransactionFailureCode,
  earnTransactionFailureCodeSchema,
} from "@sdp/types/operations";
import {
  EARN_ATOMIC_DEPOSIT_PROVIDERS,
  EARN_PROVIDER_WITHDRAWAL_SETTLEMENT,
} from "@sdp/types/provider-access";
import { z } from "zod";
import {
  type DatabaseClient as AppDb,
  asTransactionalClient,
  type DatabaseExecutor,
} from "@/db/client";
import { rowByIdSql, sqlLiteralList } from "@/db/postgres-utils";
import { conflict, internalError } from "@/lib/errors";
import { CUSTOMER_ROUTE_MATCHES_POSITION_SQL } from "./earn-customer-routes.repository";
import {
  claimSelectedEarnObservations,
  EARN_OPEN_PROVIDER_ORDER_SQL,
  EARN_PROVIDER_ORDER_DUE_AT_SQL,
  EARN_PROVIDER_REPORT_STATUS_SQL,
  readEarnRecoveryObservations,
  scheduleEarnObservations,
} from "./earn-observation-claims";
import { PENDING_OWNER_TRANSACTION_POSITIONS } from "./earn-owner-transaction-scans";
import {
  CURRENT_REDEMPTION_RELEASED_AT_SQL,
  FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL,
} from "./earn-redemption-release.repository";
import { earnTitleColumnsSql, earnTitleListReadSql } from "./earn-title-overrides";
import { payoutSwapColumnsSchema } from "./earn-wallet-transactions.repository";

/**
 * The unified Earn movement ledger (PRO-1705, migrations 0062-0065).
 *
 * `earn_movements` is the single authoritative record of every Earn money
 * movement — both directions, both execution models — and `earn_positions` is
 * the single holdings table behind it. This module owns writing them.
 *
 * This is the ONLY writer and the only reader. The mechanism-split tables it
 * replaced (`earn_program_withdrawals`, `earn_vault_movements`,
 * `earn_vault_positions`) are gone, dropped by migration 0068 along with the
 * projection views that carried their history across.
 */

/**
 * Prefix of a minted holding id.
 *
 * Exported because the backfill migrations mint the same ids in SQL and cannot
 * import this: a conformance test asserts the literal in 0064 matches this
 * constant, so the two mints cannot come to disagree on the id shape.
 */
export const EARN_POSITION_ID_PREFIX = "earn_position_";

export function generateEarnPositionId(): string {
  return `${EARN_POSITION_ID_PREFIX}${crypto.randomUUID()}`;
}

/**
 * One id space for every movement, both execution models.
 *
 * History keeps the ids the projection preserved (`earn_vault_movement_…`,
 * `earn_program_withdrawal_…`), so the table holds a mix for as long as those rows
 * live. That is why nothing may parse a movement id for its kind — read
 * `execution_model`.
 */
export function generateEarnMovementId(): string {
  return `earn_movement_${crypto.randomUUID()}`;
}

/**
 * Assert a prior movement under this idempotency key is THIS request's own replay
 * — same project AND same fingerprint — before it is returned as one.
 *
 * THIS FUNCTION IS THE RULE, and it is exported so every site that resolves a
 * replay enforces the same one. It kept re-appearing as a bug precisely because it
 * was re-implemented per site: the vault anchor is org-scoped and the server
 * fingerprint omits the project, so any site that forgets this check hands a
 * sibling project's movement back as the caller's own replay — answering the wrong
 * deposit, with its amount and its signature.
 *
 * A different project answers with the SAME conflict as a divergent fingerprint,
 * deliberately: the key really has been used by a different request, and a distinct
 * message would disclose that a sibling project holds it. A null `project_id`
 * (owner deleted) conflicts too — the key is genuinely burnt either way.
 */
export function assertMovementIsOwnReplay(
  movement: EarnMovementRow,
  request: { projectId: string; idempotencyFingerprint: string }
): void {
  if (
    movement.project_id !== request.projectId ||
    movement.idempotency_fingerprint !== request.idempotencyFingerprint
  ) {
    throw conflict("Idempotency key already used with different request payload");
  }
}

export interface EarnPositionRow {
  id: string;
  /** Canonical strategy link; older holdings can resolve it by instrument. */
  strategy_id?: string | null;
  /** Canonical instrument identity; vault_address is the rolling-compat alias. */
  strategy_reference?: string | null;
  /** False for imported holdings whose acquisition history is unknown. */
  cost_basis_known?: boolean;
  organization_id: string;
  project_id: string | null;
  environment: SdpEnvironment;
  provider: string;
  kind: EarnExecutionModel;
  /** vault_direct only, SDP-signed shape: the custody wallet holds the shares. */
  custody_wallet_id: string | null;
  /**
   * vault_direct only, owner-address claim (PRO-1722): the wallet whose owner
   * signs directly and holds the shares. Exactly one of this and
   * `custody_wallet_id` is set on a vault row; SDP holds no key for it.
   */
  owner_address: string | null;
  /** vault_direct only: provider reference for the vault, market, or yield token. */
  vault_address: string | null;
  share_mint: string | null;
  token_mint: string | null;
  /** Raw provider label as stored — identical on a first execution and its replay. */
  label: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  activated_at: string | null;
  closed_at: string | null;
  /**
   * Legacy projection of creation claims. New Kamino writes leave this NULL:
   * an idempotent build cannot prove who paid for the live account instance.
   * It must not authorize a Kamino rent refund.
   */
  share_ata_rent_funder: string | null;
}

/**
 * A position READ result: the raw row plus the active override's display
 * label. Writes (position claims) return the plain row — `RETURNING *` has no
 * display column — so every consumer that shows a label takes the readable
 * type and never falls back to the raw field.
 */
export interface EarnReadablePositionRow extends EarnPositionRow {
  /** The saved title when an override is active, the raw label otherwise. */
  display_label: string;
}

export interface EarnMovementRow {
  id: string;
  organization_id: string;
  project_id: string | null;
  environment: SdpEnvironment;
  provider: string;
  /** Instrument reference, distinct from provider_reference (order identity). */
  strategy_reference?: string | null;
  execution_model: EarnExecutionModel;
  direction: EarnMovementDirection;
  position_id: string;
  status: EarnMovementStatus;
  failure_code: EarnTransactionFailureCode | null;
  failure_reason: string | null;
  /** Optimistic chain commitment (vault only); not settlement. */
  confirmed_at: string | null;
  /** Irreversible chain commitment for a provider-order leg; not provider settlement. */
  chain_finalized_at: string | null;
  /** Success-terminal: finalization (vault) or provider completion (custodial). */
  settled_at: string | null;
  /** `usd`, or the token mint — the unit every amount below is denominated in. */
  denomination: string;
  amount_requested: string;
  amount_settled: string | null;
  fee_amount: string | null;
  /**
   * What settled in the position's DEPOSIT token (migration 0103): the deposit
   * amount, or a withdrawal's observed payout from the finalized transaction.
   * NULL until finalized, and NULL when a payout could not be observed.
   */
  token_amount_settled: string | null;
  /** Share units, never comparable to the amount columns. */
  min_shares_out: string | null;
  shares_out: string | null;
  /** Legacy custodial payout stablecoin symbol; NOT the asset identity. */
  payout_token: string | null;
  /**
   * A withdrawal's same-transaction payout swap (0318): the stablecoin it pays in, the
   * deposit-token amount it spends, and what it delivered once observed. Absent or null
   * when the withdrawal pays in the deposit token.
   */
  payout_swap_mint?: string | null;
  payout_swap_input?: string | null;
  payout_swap_settled?: string | null;
  custody_wallet_id: string | null;
  /** The wallet address whose owner signed this movement; exactly one of this and
   * `custody_wallet_id` is set on a vault row (PRO-1722). */
  owner_address: string | null;
  vault_address: string | null;
  source_address: string | null;
  destination_address: string | null;
  /** The provider's id for THIS movement; null while an intent is unresolved. */
  provider_reference: string | null;
  signature: string | null;
  signed_transaction: string | null;
  /** NUMERIC in Postgres, read back as a string so uint64 round-trips exactly. */
  last_valid_block_height: string | null;
  /** Null for observed payouts; command identity belongs to initiated movements. */
  request_id: string | null;
  idempotency_fingerprint: string;
  provider_data: Record<string, unknown>;
  created_by: string | null;
  initiated_by_key_id: string | null;
  created_at: string;
  updated_at: string;
  /** Build-time share-account creation claim, not proof of a landed rent payment. */
  creates_share_account: boolean;
  /** Planned rent payer. Null means the owner; execution can make a create a no-op. */
  share_ata_rent_funder: string | null;
  /**
   * When the sweep first saw this SUBMITTED movement's signature unknown to
   * RPC after its blockhash window closed (migration 0092, PRO-1904). One
   * observation parks the row; a second on a later tick expires it.
   */
  unknown_signature_observed_at: string | null;
}

/**
 * ── Reads ──────────────────────────────────────────────────────────────────
 *
 * Every Earn read serves from the unified tables. The wire contracts are
 * unchanged: ids were preserved by the projection, so a movement is still found
 * by the id a caller already holds, and both paging styles the two families
 * published are kept as they were (offset+total for withdrawal history, keyset
 * for vault deposits and holdings) rather than harmonised behind the callers'
 * backs.
 *
 * Scoping is preserved statement-for-statement from the legacy queries, because
 * these are the rules that decide who may see whose money. Where a rule was
 * enforced in SQL it stays in SQL — moving one into a handler would make it
 * skippable by the next caller.
 */

interface EarnMovementCursor {
  createdAt: string;
  id: string;
}

export interface EarnMovementsRepository {
  /**
   * One movement by id, organization-scoped in the QUERY (BOLA): a caller who
   * may not see a movement must not be able to tell it exists.
   */
  getMovementById(params: {
    movementId: string;
    organizationId: string;
  }): Promise<EarnMovementRow | null>;
  /** Direct operation resources, batched within their exact project and environment. */
  getMovementsByIds(params: {
    organizationId: string;
    projectId: string;
    environment: SdpEnvironment;
    movementIds: readonly string[];
  }): Promise<EarnMovementRow[]>;
  /** Shared position reads for already authorized movement resources. */
  getPositionsByIds(params: {
    organizationId: string;
    environment: SdpEnvironment;
    positionIds: readonly string[];
  }): Promise<EarnReadablePositionRow[]>;
  getPositionById(params: {
    organizationId: string;
    environment: SdpEnvironment;
    positionId: string;
  }): Promise<EarnReadablePositionRow | null>;
  /** One visible holding, under the same source boundaries as the positions list. */
  getReadablePositionById(params: {
    organizationId: string;
    projectId: string;
    environment: SdpEnvironment;
    positionId: string;
    custodyWalletIds: readonly string[];
    /** Detail reads may include a closed holding before verifying its movement floor. */
    includeClosed?: boolean;
  }): Promise<EarnReadablePositionRow | null>;
  /** A discovered selector can resolve to a visible holding already tracked in this scope. */
  getReadablePositionByInstrument(params: {
    organizationId: string;
    projectId: string;
    environment: SdpEnvironment;
    provider: string;
    providerReference: string;
    tokenMint: string;
    shareMint: string;
    source: { walletId: string } | { ownerAddress: string };
    /** As in {@link getReadablePositionById}. */
    includeClosed?: boolean;
  }): Promise<EarnReadablePositionRow | null>;
  /** Vault holdings with live movement evidence, newest first, as a keyset page. */
  listVaultPositions(params: {
    organizationId: string;
    environment: SdpEnvironment;
    custodyWalletIds: readonly string[];
    limit: number;
    before: EarnMovementCursor | null;
  }): Promise<{ rows: EarnReadablePositionRow[]; hasMore: boolean }>;
  /** Wallet vault claims, exact-project scoped, newest first. */
  listWalletPositions(params: {
    customerDepositRoutesOnly?: boolean;
    organizationId: string;
    projectId: string;
    environment: SdpEnvironment;
    ownerAddress?: string;
    limit: number;
    before: EarnMovementCursor | null;
  }): Promise<{ rows: EarnReadablePositionRow[]; hasMore: boolean }>;
  /**
   * Stamp `closed_at` on a vault position the caller has just observed EMPTY
   * on chain (live shares "0" after a finalized withdrawal). Takes the same
   * position lock `advanceVaultMovement` takes, so it serialises against a
   * concurrent deposit transition; that transition re-opens (`closed_at =
   * NULL`) whenever it runs later, and the visibility predicates already show
   * a closed row while a deposit re-entry is pending. Returns true when this
   * call closed the row, false when it was already closed or not found.
   */
  closeVaultPositionIfEmpty(params: {
    positionId: string;
    organizationId: string;
    /**
     * The position row's `updated_at` as read BEFORE the balance observation.
     * Every deposit transition bumps it while re-opening the row, so a stale
     * zero-share snapshot can never close a holding a deposit refilled in the
     * meantime: the close is refused and the next observation decides.
     */
    observedUpdatedAt: string;
    oldestSlot: number;
    /** Save this verified zero with the close unless hydration already recorded it. */
    zero: {
      readStartedAt: string;
      observedAt: string;
      newestSlot: number;
      intermediateMint: string | null;
    };
  }): Promise<boolean>;
  /**
   * Finalized withdrawals in one environment whose payout was not observed at
   * settlement (`token_amount_settled IS NULL`), oldest attempt first, bounded
   * to rows settled after `settledAfter` (RPC transaction history is finite)
   * and not attempted since `retryBefore`. Stamps `reconciliation_attempted_at`
   * on the claim so the repair sweep spaces its retries.
   */
  claimUnvaluedWithdrawalPayouts(params: {
    environment: SdpEnvironment;
    limit: number;
    settledAfter: string;
    retryBefore: string;
  }): Promise<EarnMovementRow[]>;
  /**
   * Record a payout observed after settlement. Writes only a finalized
   * withdrawal that is still unvalued, so a repeated observation never
   * overwrites the first one. Returns true when this call recorded it.
   */
  recordWithdrawalPayout(params: {
    sharesBefore?: string;
    receiptSlot?: string;
    movementId: string;
    organizationId: string;
    tokenAmountSettled: string;
    /** What a payout swap delivered in its payout token, when the movement has one. */
    payoutSwapSettled?: string | null;
  }): Promise<boolean>;
  /**
   * Stamp a withdrawal's payout swap on its movement, in the transaction that records the
   * signed intent. Writes once: a replay that finds it stamped changes nothing.
   */
  attachPayoutSwap(params: {
    movementId: string;
    organizationId: string;
    mint: string;
    input: string;
  }): Promise<void>;
  /** Bounded, retry-spaced receipt repair in one environment, including historical Kamino deposits. */
  claimUnvaluedDeposits(params: {
    environment: SdpEnvironment;
    limit: number;
    retryBefore: string;
  }): Promise<EarnMovementRow[]>;
  /** A fixed-input receipt can only fill in missing shares. */
  recordDepositShares(params: {
    sharesBefore?: string;
    receiptSlot?: string;
    movementId: string;
    organizationId: string;
    sharesOut: string;
  }): Promise<boolean>;
  /** Record a finalized Kamino receipt once, without rewriting its requested amount. */
  recordKaminoDepositReceipt(params: {
    movementId: string;
    organizationId: string;
    amount: string;
    sharesOut: string;
  }): Promise<boolean>;
  /**
   * Ledger inputs to a position's cost basis and earnings, keyed by position
   * (PRO-1772, PRO-2671): finalized deposit total and finalized withdrawal
   * payout total (both in deposit-token units, so the SUMs never cross
   * denominations), how many finalized movements carry NO observed amount,
   * how many movements are still unsettled, how many queued withdrawal
   * requests are still open, and how many movements or requests changed at or
   * after `changedSince`. Failed movements add nothing: that money never
   * moved.
   *
   * Keyed by position, not owner, so custody and owner-address holdings read
   * alike. Pass only positions the caller already authorized. No project
   * filter: custody rows can carry a null or sibling project stamp, and a
   * missed deposit would read as yield.
   */
  aggregatePositionLedgers(params: {
    organizationId: string;
    environment: SdpEnvironment;
    positionIds: readonly string[];
    /** ISO time, compared with each row's `updated_at` (the `sdp_iso_now()` shape). */
    changedSince: string;
  }): Promise<Map<string, PositionLedgerTotals>>;
  recordExternalDetections(params: {
    organizationId: string;
    environment: SdpEnvironment;
    holdingDigests: string[];
  }): Promise<number>;
  recordPositionObservations(params: {
    organizationId: string;
    environment: SdpEnvironment;
    readStartedAt: string;
    observedAt: string;
    observations: readonly (PositionObservation & { oldestSlot: number; newestSlot: number })[];
  }): Promise<ReadonlySet<string>>;
  /**
   * Net deposits across all organizations in one vault (ADR 0004).
   * Only observed token payouts reduce a position's settled deposits.
   * Pending deposits reserve their full amount until settlement or failure.
   */
  sumVaultDepositExposure(params: {
    environment: SdpEnvironment;
    provider: string;
    vaultAddress: string;
  }): Promise<string>;
  /** Read fresh unleased candidates for one shared recovery observation. */
  readRecoveryObservations(
    rows: readonly EarnMovementRow[]
  ): Promise<{ rows: EarnMovementRow[]; skippedLeased: number }>;
  /** Reserve recovery candidates and return their current state after taking ownership. */
  claimRecoveryObservations(
    rows: readonly EarnMovementRow[],
    leaseSeconds: number
  ): Promise<{
    rows: EarnMovementRow[];
    token: string;
  }>;
  /** Rotate due fast-scan hints without taking processing leases. */
  scheduleDueObservations(
    environment: SdpEnvironment,
    limit: number
  ): Promise<{
    rows: EarnMovementRow[];
    scanned: number;
    token: string;
  }>;
  /**
   * Atomically select a fair, bounded batch of one environment's movements and
   * rotate its attempt cursor; not a work lease. One environment per claim, so
   * each cluster's sweep registration works only its own rows.
   *
   * Provider-order rows remain in the queue through reversible confirmation.
   * Once `chain_finalized_at` records irreversible finality, another chain read
   * cannot advance them and they leave this queue until provider reconciliation.
   */
  claimUnsettledVaultMovements(params: {
    environment: SdpEnvironment;
    limit: number;
  }): Promise<EarnMovementRow[]>;
  /**
   * Backlog telemetry over the SAME predicate the claim uses (PRO-1863): how
   * many of one environment's vault movements remain unsettled, and how old the
   * oldest one is. Read after a sweep tick so the reported backlog is what the
   * tick left behind.
   *
   * Dimensioned, because the flat total is not alertable. A `confirmed` row
   * whose signature ages out of RPC history is a PERMANENT member of this set
   * (PRO-1716 gives `confirmed` no exit but `finalized`, and the sweep must
   * neither expire nor rebroadcast it), so a total-only age would latch and
   * page forever. `blockhashBound` is the actionable subset the sweep can
   * still act on, and the withdrawal split keeps the exit path visible on its
   * own (ADR 0002). Provider-order rows with durable chain-finality evidence
   * are excluded here exactly as they are from the claim — they are
   * awaiting-provider surface, not chain-reconciliation backlog.
   */
  getUnsettledVaultMovementStats(params: { environment: SdpEnvironment }): Promise<{
    backlog: number;
    backlogBlockhashBound: number;
    backlogConfirmed: number;
    backlogWithdrawals: number;
    oldestUnsettledCreatedAt: string | null;
    oldestBlockhashBoundCreatedAt: string | null;
    oldestWithdrawalCreatedAt: string | null;
  }>;

  // ── Writes ───────────────────────────────────────────────────────────────

  /**
   * Atomically claim/refresh the vault holding, insert the signed movement, and
   * activate the holding. A divergent idempotency loser throws so the entire
   * claim rolls back; an identical loser returns the winning signed row.
   */
  createSignedVaultDepositIntent(input: CreateSignedVaultDepositIntentInput): Promise<{
    position: EarnPositionRow;
    movement: EarnMovementRow;
    replayed: boolean;
  }>;
  /**
   * Atomically record one signed vault withdrawal against an EXISTING holding.
   * Never creates or activates a holding: an exit is only ever
   * asked of a position the organization already holds, and the movement
   * rows' composite FK onto that position is what refuses a claim whose vault
   * or wallet does not match. A divergent idempotency loser throws so the
   * transaction rolls back; an identical loser returns the winning movement.
   */
  createSignedVaultWithdrawalIntent(input: CreateSignedVaultWithdrawalIntentInput): Promise<{
    position: EarnPositionRow;
    movement: EarnMovementRow;
    replayed: boolean;
  }>;
  /**
   * Atomically consume one BUILT wallet transaction into a signed deposit
   * movement: claim/refresh the wallet holding, insert the movement, mark
   * the built transaction consumed, and activate the holding (PRO-1722).
   *
   * The built-transaction row is locked FIRST: one built transaction can land
   * on chain at most once, so a second submit under a different idempotency
   * key must answer a clean conflict instead of racing the movement insert
   * into the ledger's unique signature index. A same-key retry resolves the
   * recorded movement as a replay before that conflict is reachable.
   */
  createSignedWalletDepositIntent(input: CreateSignedWalletDepositIntentInput): Promise<{
    position: EarnPositionRow;
    movement: EarnMovementRow;
    replayed: boolean;
  }>;
  /**
   * The withdrawal mirror of the above, against an EXISTING wallet holding.
   * Never creates or activates a holding; the movement's composite FK onto
   * (vault, owner) is what refuses a claim that does not match the position.
   */
  createSignedWalletWithdrawalIntent(input: CreateSignedWalletWithdrawalIntentInput): Promise<{
    position: EarnPositionRow;
    movement: EarnMovementRow;
    replayed: boolean;
  }>;
  /**
   * Guarded CAS on a vault movement. Legal source states come from the shared
   * transition matrix, so terminal regression is unrepresentable rather than
   * merely discouraged, and a lost race returns null rather than an error.
   */
  advanceVaultMovement(input: AdvanceVaultMovementInput): Promise<EarnMovementRow | null>;
  /**
   * Claim open provider orders due another check, most overdue first: a minute
   * after the last one, or an hour while the order is `unreported`. An unreadable
   * last check holds that row and lets the others proceed.
   */
  claimProviderOrderMovements(input: {
    environment: SdpEnvironment;
    providers: readonly string[];
    limit: number;
  }): Promise<EarnMovementRow[]>;
  /** Park a confirmed provider obligation without asserting success or nonexecution. */
  holdProviderOrderMovement(
    input: ProviderOrderKey & { hold: EarnProviderSettlementHold }
  ): Promise<EarnMovementRow | null>;
  /**
   * Move an open order's report status from a source its table allows. The order
   * stays open and settles as before. Null when it settled, was held or already
   * has the status.
   */
  transitionProviderReport(
    input: ProviderOrderKey & { report: EarnProviderReport }
  ): Promise<EarnMovementRow | null>;
  /**
   * Record irreversible Solana finality for a provider-order leg without
   * claiming that the provider has economically settled it. Guarded to a
   * confirmed vault row; null means a concurrent transition won first.
   */
  recordVaultMovementChainFinalization(input: {
    movementId: string;
    organizationId: string;
    observedAt: string;
  }): Promise<EarnMovementRow | null>;
  /**
   * The sweep's first piece of evidence that a SUBMITTED vault movement did not
   * land (PRO-1904): its signature came back unknown after the blockhash window
   * closed. Idempotent (COALESCE) and status-guarded, so a burst of ticks
   * records one observation and a row that has since moved on is untouched.
   * Returns the row when the mark was written or already present, null when
   * the row is no longer `submitted`.
   */
  recordUnknownSignatureObservation(input: {
    movementId: string;
    organizationId: string;
  }): Promise<EarnMovementRow | null>;
}

export interface CreateSignedVaultDepositIntentInput
  extends ShareAccountRentAttribution,
    LedgerAdmissionHook {
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  provider: string;
  /** The vault's on-chain address. */
  vaultAddress: string;
  custodyWalletId: string;
  shareMint: string;
  tokenMint: string;
  label: string;
  /**
   * Decimal string in the vault token's units, as the caller sent it. Also what
   * settlement reports: `requireAcceptedPlan` asserts it numerically equal to
   * the plan's canonical amount before anything is signed, so the writer stamps
   * `amount_settled` from it once the chain speaks.
   */
  requestedAmount: string;
  acceptedMinSharesOut?: string | null;
  /** The wallet that signs and holds the shares — the depositor, on chain. */
  sourceAddress: string;
  signature: string;
  signedTransaction: string;
  lastValidBlockHeight: string;
  requestId: string;
  idempotencyFingerprint: string;
  createdBy?: string | null;
  initiatedByKeyId?: string | null;
}

/**
 * A platform admission re-check that runs INSIDE the ledger transaction that
 * records a deposit's `requested` row: after the per-vault write lock
 * (`earnVaultDepositWriteLockKey`) is held and the idempotency replay has been
 * re-checked under it, before the holding is claimed. It receives the
 * transaction's own executor, so every statement it issues sees the previous
 * lock holder's commit, and a throw rolls the whole write back with nothing
 * recorded.
 *
 * The one caller today is the vault exposure cap (ADR 0004 layer 1,
 * `ledgerVaultExposureGate`): the admission gate before the build reads the
 * ledger, but two deposits admitted a moment apart can each read the same
 * headroom, so the ledger write decides again on what is actually committed.
 * A replay never reaches the hook: a request whose row already exists, or
 * whose same-key twin committed while this write waited for the lock, is
 * answered from that row.
 */
interface LedgerAdmissionHook {
  admit?: (transaction: DatabaseExecutor) => Promise<void>;
}

/**
 * The per-vault transaction advisory lock every vault DEPOSIT write takes
 * before it re-checks replay and runs the admission hook. Serializes writers
 * to one vault across processes for the life of the transaction; released
 * with the commit or rollback. Same `hashtext(key)` convention as the session
 * locks in `db/client.ts`; a hash collision with another key only adds
 * serialization. Exits never take it (ADR 0002: nothing queues money out).
 */
function earnVaultDepositWriteLockKey(key: {
  environment: SdpEnvironment;
  provider: string;
  vaultAddress: string;
}): string {
  return `earn:vault-deposit-write:${key.environment}:${key.provider}:${key.vaultAddress}`;
}

export async function lockVaultDepositWrites(
  transaction: AppDb,
  key: { environment: SdpEnvironment; provider: string; vaultAddress: string }
): Promise<void> {
  await transaction
    // biome-ignore lint/security/noSecrets: parameterized PostgreSQL function call.
    .prepare("SELECT pg_advisory_xact_lock(hashtext(?))")
    .bind(earnVaultDepositWriteLockKey(key))
    .first();
}

/** Planning metadata only. The ledger cannot infer a rent payment from a build. */
interface ShareAccountRentAttribution {
  /** The builder observed the ATA missing before execution. */
  createsShareAccount?: boolean;
  /** Planned payer for a creation, or null for the owner. */
  shareAtaRentFunder?: string | null;
}

export interface PositionObservation {
  positionId: string;
  shares: string;
  intermediateMint: string | null;
  intermediateAmount: string;
}

/** Queue units leave at request time, even if payment arrives days later. */
const accountingEvent = z.object({
  at: z.string().nullable(),
  id: z.string(),
  shares: z.string(),
});
const movementEvent = accountingEvent.extend({
  before: z.string().nullable(),
  amount: z.string().nullable(),
  slot: z.string().regex(/^\d+$/).nullish(),
});
export const positionAccountingEventSchema = z.discriminatedUnion("kind", [
  movementEvent.extend({
    kind: z.enum(EARN_MOVEMENT_DIRECTIONS),
    shares: z.string().nullable(),
  }),
  movementEvent.extend({
    kind: z.enum(EARN_CLOSED_VAULT_WITHDRAWAL_REQUEST_STATUSES),
    intermediateMint: z.string().nullable(),
    intermediateAmount: z.string().nullable(),
    closedAt: z.string().nullable(),
    closingSlot: movementEvent.shape.slot,
  }),
  accountingEvent.extend({
    kind: z.literal("balance"),
    newestSlot: z.int().nonnegative(),
    intermediateMint: z.string().nullable(),
    intermediateAmount: z.string(),
  }),
]);
const positionAccountingEvents = z.array(positionAccountingEventSchema);
const siblingEvents = z.array(positionAccountingEvents);
export type PositionAccountingEvent = z.infer<typeof positionAccountingEvents>[number];

/** Per-position ledger totals behind a position's `costBasis` and `earned`. */
export interface PositionLedgerTotals {
  events: PositionAccountingEvent[];
  sharedHolding: boolean;
  /** Separate claims on the same physical holding, including closed positions. */
  siblingEvents: PositionAccountingEvent[][];
  /** A scoped read may compare the wallet balance with these other open, settled claims. */
  siblingsReadyForObservation: boolean;
  preparedOwnerTransaction: boolean;
  /** Σ finalized deposits, deposit-token units. */
  finalizedDeposits: string;
  /** Finalized deposits whose actual amount has not been observed. */
  unvaluedDepositCount: number;
  /** Σ observed payouts of finalized withdrawals, deposit-token units. */
  finalizedWithdrawals: string;
  finalizedWithdrawalCount: number;
  /** Finalized withdrawals whose payout was never observed (NULL column). */
  unvaluedWithdrawalCount: number;
  unsettledMovementCount: number;
  /**
   * Non-terminal queued withdrawal requests: shares escrowed or burned out of
   * the owner's wallet whose payout the ledger does not yet hold. A redemption
   * its owner released is not one: its intermediate is back in the wallet.
   */
  openWithdrawalRequestCount: number;
  /**
   * Movements and requests that changed at or after `changedSince`, a release
   * included. Financial transitions bump `updated_at`, as do a provider order's
   * hold and report status, which change what its operation says; scheduling and
   * polling writes leave it alone.
   */
  recentChangeCount: number;
}

/** One tenant's provider order, as the settlement writers address it. */
interface ProviderOrderKey {
  movementId: string;
  organizationId: string;
  projectId: string | null;
  environment: SdpEnvironment;
}

interface AdvanceVaultMovementInput {
  providerSettlement?: EarnProviderSettlement;
  movementId: string;
  organizationId: string;
  toStatus: string;
  receiptSlot?: string;
  /** Validated pre-balance of a provider's single share account. */
  sharesBefore?: string;
  sharesOut?: string | null;
  failureCode?: EarnTransactionFailureCode;
  failureReason?: string | null;
  confirmedAt?: string | null;
  settledAt?: string | null;
  /** Finalized Kamino CPI receipt; a requested maximum is never a receipt. */
  depositReceipt?: { amount: string; sharesOut: string };
  /**
   * Finalizing only. A withdrawal's observed payout in deposit-token units.
   * Kamino deposits use depositReceipt instead of this generic payout field.
   */
  tokenAmountSettled?: string | null;
  /** Finalizing only. What a payout swap delivered, in its payout token (0318). */
  payoutSwapSettled?: string | null;
}

interface CreateSignedVaultWithdrawalIntentInput extends ShareAccountRentAttribution {
  redemptionMode?: "standard" | "instant";
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  provider: string;
  /** The EXISTING vault holding being exited; never created here. */
  positionId: string;
  /** Claim facts, FK-verified against the position row on insert. */
  vaultAddress: string;
  custodyWalletId: string;
  /**
   * The share mint: the exact quantity the transaction encodes is shares, and
   * tokens received are decided by the chain.
   */
  shareMint: string;
  /** Total caller intent in share units; stored on the withdrawal movement. */
  requestedShares: string;
  /** The custody wallet's public key: shares burn from it, tokens return to it. */
  walletAddress: string;
  signature: string;
  signedTransaction: string;
  lastValidBlockHeight: string;
  requestId: string;
  idempotencyFingerprint: string;
  createdBy?: string | null;
  initiatedByKeyId?: string | null;
}

export interface CreateSignedWalletDepositIntentInput extends LedgerAdmissionHook {
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  provider: string;
  /** The vault's on-chain address. */
  vaultAddress: string;
  /** The wallet that signed; SDP holds no key for it. */
  ownerAddress: string;
  shareMint: string;
  tokenMint: string;
  label: string;
  /** Decimal string in the vault token's units, as encoded in the transaction. */
  requestedAmount: string;
  acceptedMinSharesOut?: string | null;
  signature: string;
  signedTransaction: string;
  lastValidBlockHeight: string;
  /** The caller's Idempotency-Key: the movement's org-scoped anchor. */
  requestId: string;
  idempotencyFingerprint: string;
  /** The built transaction being consumed (`earn_wallet_transactions.id`). */
  walletTransactionId: string;
  /** The builder's observation that this deposit creates the share account. */
  createsShareAccount?: boolean;
  /**
   * Who funded the share-ATA rent when the build creates the account, carried
   * from the build row: the partner fee payer when one was named (its address
   * was embedded as the provider's rentPayer), otherwise NULL — the 0066/0067
   * convention for "the owner paid its own rent and keeps it". The exit's
   * refund follows this recorded value, never the fee mode of the day.
   */
  shareAtaRentFunder?: string | null;
  createdBy?: string | null;
  initiatedByKeyId?: string | null;
}

interface CreateSignedWalletWithdrawalIntentInput {
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  provider: string;
  /** The EXISTING wallet holding being exited; never created here. */
  positionId: string;
  /** Claim facts, FK-verified against the position row on insert. */
  vaultAddress: string;
  ownerAddress: string;
  /** The share mint: the exact quantity the transaction encodes is shares. */
  shareMint: string;
  /** Total caller intent in share units; stored on the withdrawal movement. */
  requestedShares: string;
  signature: string;
  signedTransaction: string;
  lastValidBlockHeight: string;
  requestId: string;
  idempotencyFingerprint: string;
  /** The built transaction being consumed (`earn_wallet_transactions.id`). */
  walletTransactionId: string;
  createsShareAccount?: boolean;
  /** Same build-time rent attribution as the deposit intent's field. */
  shareAtaRentFunder?: string | null;
  createdBy?: string | null;
  initiatedByKeyId?: string | null;
}

/**
 * The legal source states for a transition, read from the shared matrix rather
 * than spelled again here — so the guard cannot drift from the vocabulary it is
 * supposed to enforce.
 */
function allowedSourceStatuses(model: EarnExecutionModel, toStatus: string): readonly string[] {
  const matrix: Record<string, readonly string[]> = EARN_MOVEMENT_TRANSITIONS[model];
  const sources = matrix[toStatus];
  if (!sources || sources.length === 0) {
    throw new Error(`Illegal earn movement transition: ${model} -> ${toStatus}`);
  }
  return sources;
}

/** Mirrors 0062's amount format checks, so app-layer refusals match the DB's. */
const DECIMAL_STRING = /^\d+(?:\.\d+)?$/;
const NON_ZERO_DIGIT = /[1-9]/;

const fixedInputDeposits = sqlLiteralList(
  EARN_ATOMIC_DEPOSIT_PROVIDERS.filter((id) => id !== "kamino")
);

const ATOMIC_VAULT_PROVIDERS_BY_DIRECTION = {
  deposit: EARN_ATOMIC_DEPOSIT_PROVIDERS,
  withdrawal: Object.entries(EARN_PROVIDER_WITHDRAWAL_SETTLEMENT)
    .filter(([, settlement]) => settlement === "atomic")
    .map(([provider]) => provider),
} as const satisfies Record<EarnMovementDirection, readonly string[]>;

const ATOMIC_SETTLED_STATUSES_BY_DIRECTION = {
  // The legacy deposit DTO has no finality state and has always stopped at
  // confirmed for atomic providers. Keep that compatibility boundary here.
  deposit: ["confirmed", "finalized"],
  withdrawal: ["finalized"],
} as const satisfies Record<EarnMovementDirection, readonly EarnMovementStatus[]>;

/**
 * A failed movement is terminal for every provider. Success is terminal only
 * for a provider whose Solana leg is itself atomic. Provider orders (and
 * unknown historical providers) remain discoverable even if a legacy row says
 * finalized; a future authenticated provider reconciler must introduce its
 * own durable completion fact before this predicate can close those rows.
 */
function _vaultSettlementFilter(
  direction: EarnMovementDirection,
  settled: boolean | undefined
): { clause: string; values: readonly unknown[] } {
  if (settled === undefined) return { clause: "", values: [] };
  const predicate =
    "(status = 'failed' OR (provider = ANY (?::text[]) AND status = ANY (?::text[])) OR (status = 'finalized' AND provider_data -> 'providerSettlement' IS NOT NULL))";
  return {
    clause: settled ? `AND ${predicate}` : `AND NOT ${predicate}`,
    values: [
      [...ATOMIC_VAULT_PROVIDERS_BY_DIRECTION[direction]],
      [...ATOMIC_SETTLED_STATUSES_BY_DIRECTION[direction]],
    ],
  };
}

const storedFailureCode = earnTransactionFailureCodeSchema.nullable();

function mapMovementRow(row: Record<string, unknown>): EarnMovementRow {
  const payout = payoutSwapColumnsSchema.parse(row);
  // Old revisions populated these columns from the requested maximum. Keep
  // rolling deployments compatible without exposing that projection as fact.
  const unobservedKaminoDeposit =
    row.execution_model === "vault_direct" &&
    row.provider === "kamino" &&
    row.direction === "deposit" &&
    row.deposit_receipt_observed_at == null;
  return {
    id: row.id as string,
    organization_id: row.organization_id as string,
    project_id: row.project_id as string | null,
    environment: row.environment as SdpEnvironment,
    provider: row.provider as string,
    execution_model: row.execution_model as EarnExecutionModel,
    direction: row.direction as EarnMovementDirection,
    position_id: row.position_id as string,
    status: row.status as EarnMovementStatus,
    failure_code: storedFailureCode.parse(row.failure_code),
    failure_reason: row.failure_reason as string | null,
    confirmed_at: row.confirmed_at as string | null,
    chain_finalized_at: row.chain_finalized_at == null ? null : String(row.chain_finalized_at),
    settled_at: row.settled_at as string | null,
    denomination: row.denomination as string,
    amount_requested: row.amount_requested as string,
    amount_settled: unobservedKaminoDeposit ? null : (row.amount_settled as string | null),
    fee_amount: row.fee_amount as string | null,
    token_amount_settled: unobservedKaminoDeposit
      ? null
      : (row.token_amount_settled as string | null),
    min_shares_out: row.min_shares_out as string | null,
    shares_out: unobservedKaminoDeposit ? null : (row.shares_out as string | null),
    payout_token: row.payout_token as string | null,
    payout_swap_mint: payout.payout_swap_mint,
    payout_swap_input: payout.payout_swap_input,
    payout_swap_settled: payout.payout_swap_settled,
    custody_wallet_id: row.custody_wallet_id as string | null,
    owner_address: row.owner_address as string | null,
    strategy_reference: (row.strategy_reference ?? row.vault_address) as string | null,
    vault_address: (row.strategy_reference ?? row.vault_address) as string | null,
    source_address: row.source_address as string | null,
    destination_address: row.destination_address as string | null,
    provider_reference: row.provider_reference as string | null,
    signature: row.signature as string | null,
    signed_transaction: row.signed_transaction as string | null,
    last_valid_block_height: row.last_valid_block_height as string | null,
    request_id: row.request_id as string | null,
    idempotency_fingerprint: row.idempotency_fingerprint as string,
    provider_data: (row.provider_data ?? {}) as Record<string, unknown>,
    created_by: row.created_by as string | null,
    initiated_by_key_id: row.initiated_by_key_id as string | null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    creates_share_account: row.creates_share_account === true,
    share_ata_rent_funder: row.share_ata_rent_funder as string | null,
    unknown_signature_observed_at: row.unknown_signature_observed_at as string | null,
  };
}

const QUEUED_FULFILLMENT_MOVEMENT_PREFIX = "earn_queue_fulfillment_";

/**
 * The ledger id for a fulfilled queued withdrawal's payout movement, shared by
 * the writer (advanceRequest) and the read-side projection so a persisted row
 * and its synthetic fallback can never both appear.
 */
export function queuedFulfillmentMovementId(requestId: string): string {
  return `${QUEUED_FULFILLMENT_MOVEMENT_PREFIX}${requestId}`;
}

/**
 * What a fulfilled request's payout movement is denominated in, shared by the
 * writer and the read-side projection: the shares the request consumed, or,
 * for a par request that burned none because it redeemed intermediate the
 * owner already held, the intermediate its operator burned. 0062 requires a
 * non-zero amount either way.
 */
export function fulfilledQueueQuantity(request: {
  mechanism: string;
  shares: string;
  share_mint: string;
  intermediate_mint: string | null;
  intermediate_amount: string | null;
}): { denomination: string; amount: string } {
  if (
    request.mechanism === "operator_redemption" &&
    !/[1-9]/.test(request.shares) &&
    request.intermediate_mint !== null &&
    request.intermediate_amount !== null
  ) {
    return { denomination: request.intermediate_mint, amount: request.intermediate_amount };
  }
  return { denomination: request.share_mint, amount: request.shares };
}

/**
 * How a fulfilled request's payout movement names it at the provider, shared by
 * the writer and the read-side projection: by the signature that opened it. The
 * ledger takes a reference once, and an operator redemption reuses one request
 * address per owner, so the address never stands in.
 */
export function fulfilledQueueReference(creationSignature: string | null): string {
  if (creationSignature === null)
    throw internalError("Fulfilled withdrawal request has no creation signature");
  return creationSignature;
}

function queuedRequestIdFromMovementId(movementId: string): string | null {
  return movementId.startsWith(QUEUED_FULFILLMENT_MOVEMENT_PREFIX)
    ? movementId.slice(QUEUED_FULFILLMENT_MOVEMENT_PREFIX.length)
    : null;
}

function mapFulfilledQueueMovement(row: Record<string, unknown>): EarnMovementRow {
  const requestId = String(row.id);
  const settledAt = String(row.fulfilled_at ?? row.updated_at);
  const quantity = fulfilledQueueQuantity({
    mechanism: String(row.mechanism),
    shares: String(row.shares),
    share_mint: String(row.share_mint),
    intermediate_mint: row.intermediate_mint == null ? null : String(row.intermediate_mint),
    intermediate_amount: row.intermediate_amount == null ? null : String(row.intermediate_amount),
  });
  return {
    id: queuedFulfillmentMovementId(requestId),
    organization_id: String(row.organization_id),
    project_id: row.project_id == null ? null : String(row.project_id),
    environment: row.environment as SdpEnvironment,
    provider: String(row.provider),
    execution_model: "vault_direct",
    direction: "withdrawal",
    position_id: String(row.position_id),
    status: "finalized",
    failure_code: null,
    failure_reason: null,
    confirmed_at: settledAt,
    chain_finalized_at: null,
    settled_at: settledAt,
    denomination: quantity.denomination,
    amount_requested: quantity.amount,
    amount_settled: quantity.amount,
    fee_amount: null,
    token_amount_settled: row.assets_paid == null ? null : String(row.assets_paid),
    min_shares_out: null,
    shares_out: null,
    payout_token: null,
    custody_wallet_id: row.custody_wallet_id == null ? null : String(row.custody_wallet_id),
    owner_address: String(row.owner_address),
    vault_address: String(row.vault_address),
    // Veda's solver is the asset source; the vault is only the instrument and
    // request scope. Until the lifecycle event persists a solver address, SDP
    // has not observed a truthful source address.
    source_address: null,
    destination_address: String(row.owner_address),
    provider_reference: fulfilledQueueReference(
      row.creation_signature == null ? null : String(row.creation_signature)
    ),
    signature: String(row.closing_signature),
    signed_transaction: null,
    last_valid_block_height: null,
    request_id: null,
    idempotency_fingerprint: String(row.idempotency_fingerprint),
    provider_data: {
      observation: "provider_solver_fulfillment",
      withdrawalRequestId: requestId,
      requestAddress: String(row.request_address),
      nonce: row.nonce == null ? null : String(row.nonce),
    },
    created_by: row.created_by == null ? null : String(row.created_by),
    initiated_by_key_id: row.initiated_by_key_id == null ? null : String(row.initiated_by_key_id),
    created_at: settledAt,
    updated_at: String(row.updated_at),
    creates_share_account: false,
    share_ata_rent_funder: null,
    unknown_signature_observed_at: null,
  };
}

async function getFulfilledQueueMovement(
  db: DatabaseExecutor,
  params: { organizationId: string; movementId: string }
): Promise<EarnMovementRow | null> {
  const requestId = queuedRequestIdFromMovementId(params.movementId);
  if (!requestId) return null;
  const row = await db
    .prepare(
      `SELECT * FROM earn_vault_withdrawal_requests
        WHERE id = ? AND organization_id = ? AND status = 'fulfilled'
          AND closing_signature IS NOT NULL`
    )
    .bind(requestId, params.organizationId)
    .first<Record<string, unknown>>();
  return row ? mapFulfilledQueueMovement(row) : null;
}

/**
 * Holding visibility is shared by list, detail and reconciliation reads. An
 * imported holding (unknown cost basis, claimed from a verified live balance)
 * needs no movement: its balance, not SDP history, made it a holding.
 */
const VISIBLE_VAULT_POSITION_SQL = `kind = 'vault_direct'
               AND activated_at IS NOT NULL
               AND (
                 closed_at IS NULL
                 OR EXISTS (
                   SELECT 1 FROM earn_movements reentry
                   WHERE reentry.position_id = earn_positions.id
                     AND reentry.direction = 'deposit'
                     AND reentry.status IN ('requested', 'submitted')
                 )
               )
               AND (NOT earn_positions.cost_basis_known OR EXISTS (
                 SELECT 1 FROM earn_movements movement
                 WHERE movement.position_id = earn_positions.id
                   AND movement.status IN ('requested', 'submitted', 'confirmed', 'finalized')
               ) OR EXISTS (
                 SELECT 1 FROM earn_vault_withdrawal_requests request
                 WHERE request.position_id = earn_positions.id
                   AND request.creation_signature IS NOT NULL
               ))`;

/**
 * Joins `requested` positions to the custody wallet found by `wallet`, then to what the other kind
 * of claim holds under `claim`. OFFSET 0 keeps Postgres on that key: it otherwise expects few
 * holders per vault and reads all of them for each position.
 */
const siblingsSql = (wallet: string, claim: string) => `
SELECT p.id, other.id AS sibling_id,
       p.closed_at IS NULL AND other.closed_at IS NULL AND other.cost_basis_known
         AS both_open
  FROM requested p
  JOIN custody_wallets wallet ON wallet.organization_id = p.organization_id AND ${wallet}
  JOIN LATERAL (
    SELECT * FROM earn_positions
     WHERE organization_id = p.organization_id AND environment = p.environment AND ${claim}
    OFFSET 0
  ) other ON other.provider = p.provider AND other.vault_address = p.vault_address
   AND other.share_mint = p.share_mint AND other.token_mint = p.token_mint
   AND other.kind = 'vault_direct'`;

// Use the same tenant, wallet and instrument identity for replay and writes. A custody wallet or
// an owner address claims a position, never both, so each kind looks for the other.
const POSITION_SIBLINGS_SQL = `
-- Even a closed sibling can be waiting for a new deposit
-- or hold intermediate units. Check its ledger on detail reads too.
${siblingsSql(
  "wallet.id = p.custody_wallet_id",
  "project_id = wallet.project_id AND owner_address = wallet.public_key"
)}
UNION ALL
${siblingsSql(
  "wallet.project_id = p.project_id AND wallet.public_key = p.owner_address",
  `provider = p.provider AND vault_address = p.vault_address
       AND custody_wallet_id = wallet.id AND kind = 'vault_direct'`
)}`;

/** Lock every claim on each requested balance in the same order. After a
 * concurrent writer commits, the next statement sees its observation in a
 * fresh READ COMMITTED snapshot, whichever claim the writer could see. */
async function lockObservationClaims(
  tx: DatabaseExecutor,
  organizationId: string,
  positionIds: readonly string[],
  environment?: SdpEnvironment
) {
  const rows = await tx.queryMany<{ position_id: string; claim_id: string }>(
    `WITH requested AS (
       SELECT * FROM earn_positions
        WHERE id = ANY(?::text[]) AND organization_id = ? AND kind = 'vault_direct'
          AND environment = COALESCE(?, environment)
     ), siblings AS (
       ${POSITION_SIBLINGS_SQL}
     ), claims AS (
       SELECT id, id AS claim_id FROM requested
       UNION ALL
       SELECT id, sibling_id FROM siblings
     )
     SELECT claims.id AS position_id, p.id AS claim_id
       FROM claims JOIN earn_positions p ON p.id = claims.claim_id
      ORDER BY p.id FOR UPDATE OF p`,
    [positionIds, organizationId, environment ?? null]
  );
  const claims = new Map<string, string[]>();
  for (const { position_id, claim_id } of rows) {
    const ids = claims.get(position_id) ?? [];
    ids.push(claim_id);
    claims.set(position_id, ids);
  }
  return claims;
}

/** Binds organization, environment and the project's readable custody wallet IDs. */
const CUSTODY_VAULT_CLAIM_VISIBILITY_SQL = `organization_id = ?
               AND environment = ?
               AND custody_wallet_id = ANY (?::text[])
               AND ${VISIBLE_VAULT_POSITION_SQL}`;

// Single-row reads use the scalar form; list reads join the override table
// once instead of one lookup per row (10,001 holdings must not run 10,001
// lookups). The joined columns are unambiguous: the override table shares no
// column name with the position predicates below.
const POSITION_COLUMNS_SQL = `${earnTitleColumnsSql("earn_positions")},
  COALESCE(strategy_reference, vault_address) AS strategy_reference`;
const POSITION_LIST_READ_SQL = earnTitleListReadSql("earn_positions");
const POSITION_LIST_COLUMNS_SQL = `${POSITION_LIST_READ_SQL.columns},
  COALESCE(earn_positions.strategy_reference, earn_positions.vault_address) AS strategy_reference`;

/** One open provider order. Binds movement, organization, project and environment. */
const OPEN_PROVIDER_ORDER_BY_KEY_SQL = `id=? AND organization_id=? AND project_id IS NOT DISTINCT FROM ?
          AND environment=? AND ${EARN_OPEN_PROVIDER_ORDER_SQL}
          AND provider_data -> 'providerSettlement' IS NULL`;

/**
 * What one movement settled, in deposit-token units. An amount SDP never observed adds 0 and counts
 * as unvalued. Lifetime ledgers and period totals share it, so they value a movement the same way.
 */
export const SETTLED_MOVEMENT_SQL = `CASE WHEN direction = 'deposit' AND status = 'finalized'
         THEN CASE WHEN provider = 'kamino' AND execution_model = 'vault_direct'
                          AND deposit_receipt_observed_at IS NULL
                   THEN 0::numeric ELSE COALESCE(amount_settled, '0')::numeric END
         ELSE 0::numeric END AS finalized_deposits,
    CASE WHEN direction = 'deposit' AND status = 'finalized'
               AND (amount_settled IS NULL OR (
                 provider = 'kamino' AND execution_model = 'vault_direct'
                 AND deposit_receipt_observed_at IS NULL))
         THEN 1 ELSE 0 END AS unvalued_deposit_count,
    CASE WHEN direction = 'withdrawal' AND status = 'finalized'
         THEN COALESCE(token_amount_settled, '0')::numeric
         ELSE 0::numeric END AS finalized_withdrawals,
    CASE WHEN direction = 'withdrawal' AND status = 'finalized'
         THEN 1 ELSE 0 END AS finalized_withdrawal_count,
    CASE WHEN direction = 'withdrawal' AND status = 'finalized'
               AND token_amount_settled IS NULL
         THEN 1 ELSE 0 END AS unvalued_withdrawal_count`;

export function createPostgresEarnMovementsRepository(db: AppDb): EarnMovementsRepository {
  return {
    async getMovementById(params) {
      const row = await db
        .prepare(`SELECT * FROM earn_movements WHERE id = ? AND organization_id = ?`)
        .bind(params.movementId, params.organizationId)
        .first<Record<string, unknown>>();
      if (row) return mapMovementRow(row);
      return getFulfilledQueueMovement(db, params);
    },

    async getPositionById(params) {
      return db
        .prepare(
          `SELECT ${POSITION_COLUMNS_SQL} FROM earn_positions
             WHERE id = ? AND organization_id = ? AND environment = ?`
        )
        .bind(params.positionId, params.organizationId, params.environment)
        .first<EarnReadablePositionRow>();
    },

    async getMovementsByIds(params) {
      if (params.movementIds.length === 0) return [];
      const rows = await db
        .prepare(
          `SELECT * FROM earn_movements
         WHERE organization_id = ? AND project_id = ? AND environment = ?
           AND id = ANY(?::text[])`
        )
        .bind(params.organizationId, params.projectId, params.environment, params.movementIds)
        .all<Record<string, unknown>>();
      return (rows.results ?? []).map(mapMovementRow);
    },

    async getPositionsByIds(params) {
      if (params.positionIds.length === 0) return [];
      const rows = await db
        .prepare(
          `SELECT ${POSITION_LIST_COLUMNS_SQL}
         FROM ${POSITION_LIST_READ_SQL.from} WHERE organization_id = ? AND environment = ?
           AND id = ANY(?::text[])`
        )
        .bind(params.organizationId, params.environment, params.positionIds)
        .all<EarnReadablePositionRow>();
      return rows.results ?? [];
    },

    async getReadablePositionById(params) {
      return db
        .prepare(
          `SELECT ${POSITION_COLUMNS_SQL}
             FROM earn_positions
            WHERE id = ? AND organization_id = ? AND environment = ?
              AND (custody_wallet_id = ANY (?::text[])
                OR (owner_address IS NOT NULL AND project_id = ?))
              AND (${VISIBLE_VAULT_POSITION_SQL}
                OR (? AND kind = 'vault_direct' AND activated_at IS NOT NULL AND closed_at IS NOT NULL))`
        )
        .bind(
          params.positionId,
          params.organizationId,
          params.environment,
          params.custodyWalletIds,
          params.projectId,
          params.includeClosed === true
        )
        .first<EarnReadablePositionRow>();
    },

    async getReadablePositionByInstrument(params) {
      // Custody sources are resolved from the project's readable wallet IDs;
      // address claims additionally name their exact project in the query.
      const sourceClause =
        "walletId" in params.source
          ? "custody_wallet_id = ?"
          : "owner_address = ? AND project_id = ?";
      const sourceValues =
        "walletId" in params.source
          ? [params.source.walletId]
          : [params.source.ownerAddress, params.projectId];
      return db
        .prepare(
          `SELECT ${POSITION_COLUMNS_SQL}
           FROM earn_positions
          WHERE organization_id = ? AND environment = ?
            AND provider = ? AND vault_address = ? AND token_mint = ? AND share_mint = ?
            AND ${sourceClause}
            AND (${VISIBLE_VAULT_POSITION_SQL}
              OR (? AND kind = 'vault_direct' AND activated_at IS NOT NULL AND closed_at IS NOT NULL))`
        )
        .bind(
          params.organizationId,
          params.environment,
          params.provider,
          params.providerReference,
          params.tokenMint,
          params.shareMint,
          ...sourceValues,
          params.includeClosed === true
        )
        .first<EarnReadablePositionRow>();
    },

    async listVaultPositions(params) {
      if (params.custodyWalletIds.length === 0) {
        throw new Error(
          "listVaultPositions requires at least one project-scoped custody wallet id"
        );
      }
      const beforeClause = params.before ? "AND (created_at, id) < (?, ?)" : "";
      const beforeValues = params.before ? [params.before.createdAt, params.before.id] : [];
      const result = await db
        .prepare(
          `SELECT ${POSITION_LIST_COLUMNS_SQL} FROM ${POSITION_LIST_READ_SQL.from}
             WHERE ${CUSTODY_VAULT_CLAIM_VISIBILITY_SQL}
               ${beforeClause}
             ORDER BY created_at DESC, id DESC
             LIMIT ?`
        )
        .bind(
          params.organizationId,
          params.environment,
          params.custodyWalletIds,
          ...beforeValues,
          params.limit + 1
        )
        .all<EarnReadablePositionRow>();
      const rows = result.results ?? [];
      return { rows: rows.slice(0, params.limit), hasMore: rows.length > params.limit };
    },

    async listWalletPositions(params) {
      const beforeClause = params.before ? "AND (created_at, id) < (?, ?)" : "";
      // A watch survives handoff as evidence of a preparation. Deposits in
      // the ledger also qualify holdings opened before watches existed.
      const customerClause = params.customerDepositRoutesOnly
        ? `AND (EXISTS (SELECT 1 FROM earn_movements m
                         WHERE m.position_id = earn_positions.id AND m.direction = 'deposit')
                OR EXISTS (SELECT 1 FROM earn_customer_routes r
                            WHERE ${CUSTOMER_ROUTE_MATCHES_POSITION_SQL}))`
        : "";
      const ownerClause = params.ownerAddress ? "AND owner_address = ?" : "";
      const beforeValues = params.before ? [params.before.createdAt, params.before.id] : [];
      const ownerValues = params.ownerAddress ? [params.ownerAddress] : [];
      const result = await db
        .prepare(
          `SELECT ${POSITION_LIST_COLUMNS_SQL} FROM ${POSITION_LIST_READ_SQL.from}
             WHERE organization_id = ?
               AND project_id = ?
               AND environment = ?
               AND owner_address IS NOT NULL
               AND ${VISIBLE_VAULT_POSITION_SQL}
               ${customerClause}
               ${ownerClause}
               ${beforeClause}
             ORDER BY created_at DESC, id DESC
             LIMIT ?`
        )
        .bind(
          params.organizationId,
          params.projectId,
          params.environment,
          ...ownerValues,
          ...beforeValues,
          params.limit + 1
        )
        .all<EarnReadablePositionRow>();
      const rows = result.results ?? [];
      return { rows: rows.slice(0, params.limit), hasMore: rows.length > params.limit };
    },

    async closeVaultPositionIfEmpty(params) {
      const { zero } = params;
      return db.transaction(async (executor) => {
        const transaction = asTransactionalClient(executor);
        const claims = await lockObservationClaims(transaction, params.organizationId, [
          params.positionId,
        ]);
        const claimIds = claims.get(params.positionId);
        if (!claimIds) return false;
        // `updated_at = ?` is the snapshot boundary: a deposit transition that
        // landed after the caller observed zero shares bumped it (and cleared
        // closed_at), so the stale observation cannot close the refilled row.
        const closed = await transaction
          .prepare(
            `UPDATE earn_positions
                SET closed_at = sdp_iso_now(), updated_at = sdp_iso_now()
               FROM (SELECT ?::bigint AS oldest_slot) bank
              WHERE id = ? AND organization_id = ? AND closed_at IS NULL
                AND updated_at = ?
                AND NOT EXISTS (
                  SELECT 1 FROM earn_position_observations snapshot
                   WHERE snapshot.position_id = ANY(?::text[]) AND snapshot.status = 'active'
                     AND NOT (snapshot.observed_at = ?::timestamptz AND snapshot.newest_slot = ?
                              AND snapshot.shares::numeric = 0 AND snapshot.intermediate_amount::numeric = 0)
                     AND (snapshot.newest_slot > bank.oldest_slot
                          OR snapshot.observed_at >= ?::timestamptz)
                )
                AND NOT EXISTS (
                  SELECT 1 FROM earn_movements movement
                   WHERE movement.position_id = earn_positions.id
                     AND (movement.status IN ('requested', 'submitted', 'confirmed')
                       OR (movement.status = 'finalized' AND
                           (movement.provider_data ->> 'receiptSlot')::numeric > bank.oldest_slot))
                )
                -- A queued request escrows shares away from the wallet, so a
                -- perfectly truthful live balance of zero does not mean the
                -- holding is closed. Keep the claim visible until the queue
                -- lifecycle reaches fulfilled/cancelled/failed; cancellation
                -- can restore the wallet balance without creating a movement.
                -- A finalized release ends the redemptions it covers without
                -- changing their rows, so those hold nothing back.
                AND NOT EXISTS (
                  SELECT 1 FROM earn_vault_withdrawal_requests request
                    LEFT JOIN earn_request_balances inventory ON inventory.request_id = request.id
                      AND inventory.status = 'active'
                   WHERE request.position_id = earn_positions.id
                     AND ((request.status IN (${sqlLiteralList(EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
                           AND NOT ${FINALIZED_CURRENT_REDEMPTION_RELEASE_COVERS_REQUEST_SQL})
                       OR inventory.receipt_slot > bank.oldest_slot
                       OR inventory.closing_slot > bank.oldest_slot)
                )
              RETURNING id`
          )
          .bind(
            params.oldestSlot,
            params.positionId,
            params.organizationId,
            params.observedUpdatedAt,
            claimIds,
            zero.observedAt,
            zero.newestSlot,
            zero.readStartedAt
          )
          .first<{ id: string }>();
        if (!closed) return false;
        // Only a close that passed every movement and queue guard establishes
        // a zero. A failed insert rolls back the close, leaving hydration a retry.
        await transaction.execute(
          `INSERT INTO earn_position_observations
             (organization_id, environment, position_id, provider, observed_at, newest_slot,
              shares, intermediate_mint, intermediate_amount)
           SELECT organization_id, environment, id, provider, ?::timestamptz, ?, '0', ?, '0'
             FROM earn_positions p
            WHERE id = ? AND organization_id = ? AND cost_basis_known
              AND NOT EXISTS (
                SELECT 1 FROM earn_position_observations snapshot
                 WHERE snapshot.position_id = p.id AND snapshot.status = 'active'
                   AND snapshot.observed_at = ?::timestamptz AND snapshot.newest_slot = ?
                   AND snapshot.shares::numeric = 0 AND snapshot.intermediate_amount::numeric = 0
              )`,
          [
            zero.observedAt,
            zero.newestSlot,
            zero.intermediateMint,
            closed.id,
            params.organizationId,
            zero.observedAt,
            zero.newestSlot,
          ]
        );
        return true;
      });
    },

    async claimUnvaluedWithdrawalPayouts(params) {
      const result = await db
        .prepare(
          `WITH candidates AS MATERIALIZED (
             SELECT id FROM earn_movements
              WHERE execution_model = 'vault_direct'
                AND direction = 'withdrawal'
                AND status = 'finalized'
                AND token_amount_settled IS NULL
                AND signature IS NOT NULL
                AND environment = ?
                AND settled_at >= ?
                AND (reconciliation_attempted_at IS NULL OR reconciliation_attempted_at <= ?)
              ORDER BY COALESCE(reconciliation_attempted_at, settled_at) ASC, id ASC
              LIMIT ?
              FOR UPDATE SKIP LOCKED
           ), touched AS (
             UPDATE earn_movements movement
                SET reconciliation_attempted_at = sdp_iso_now()
               FROM candidates
              WHERE movement.id = candidates.id
             RETURNING movement.*
           )
           SELECT * FROM touched ORDER BY settled_at ASC, id ASC`
        )
        .bind(params.environment, params.settledAfter, params.retryBefore, params.limit)
        .all<Record<string, unknown>>();
      return (result.results ?? []).map(mapMovementRow);
    },

    async recordWithdrawalPayout(params) {
      const row = await db
        .prepare(
          `UPDATE earn_movements
              SET token_amount_settled = ?,
                  provider_data = provider_data || jsonb_strip_nulls(jsonb_build_object('sharesBefore', ?::text, 'receiptSlot', ?::text)),
                  payout_swap_settled = CASE WHEN payout_swap_mint IS NULL THEN NULL
                    ELSE COALESCE(payout_swap_settled, ?) END,
                  updated_at = sdp_iso_now()
            WHERE id = ? AND organization_id = ?
              AND execution_model = 'vault_direct'
              AND direction = 'withdrawal'
              AND status = 'finalized'
              AND token_amount_settled IS NULL
            RETURNING id`
        )
        .bind(
          params.tokenAmountSettled,
          params.sharesBefore ?? null,
          params.receiptSlot ?? null,
          params.payoutSwapSettled ?? null,
          params.movementId,
          params.organizationId
        )
        .first<{ id: string }>();
      return Boolean(row);
    },

    async attachPayoutSwap(params) {
      const row = await db
        .prepare(
          `UPDATE earn_movements
              SET payout_swap_mint = ?, payout_swap_input = ?, updated_at = sdp_iso_now()
            WHERE id = ? AND organization_id = ? AND direction = 'withdrawal'
              AND (payout_swap_mint IS NULL OR (payout_swap_mint = ? AND payout_swap_input = ?))
            RETURNING id`
        )
        .bind(
          params.mint,
          params.input,
          params.movementId,
          params.organizationId,
          params.mint,
          params.input
        )
        .first<{ id: string }>();
      if (!row) throw new Error("Withdrawal movement already names a different payout swap");
    },

    async claimUnvaluedDeposits(params) {
      const result = await db
        .prepare(
          `WITH candidates AS MATERIALIZED (
             SELECT id FROM earn_movements
              WHERE execution_model = 'vault_direct' AND direction = 'deposit'
                AND status = 'finalized' AND signature IS NOT NULL
                AND ((provider = 'kamino' AND deposit_receipt_observed_at IS NULL)
                  OR (provider IN (${fixedInputDeposits}) AND shares_out IS NULL))
                AND environment = ?
                AND (reconciliation_attempted_at IS NULL OR reconciliation_attempted_at <= ?)
              ORDER BY (reconciliation_attempted_at IS NOT NULL) ASC,
                       COALESCE(reconciliation_attempted_at, settled_at) ASC, id ASC
              LIMIT ? FOR UPDATE SKIP LOCKED
           ), touched AS (
             UPDATE earn_movements movement SET reconciliation_attempted_at = sdp_iso_now()
               FROM candidates WHERE movement.id = candidates.id RETURNING movement.*
           ) SELECT * FROM touched`
        )
        .bind(params.environment, params.retryBefore, params.limit)
        .all<Record<string, unknown>>();
      return (result.results ?? []).map(mapMovementRow);
    },

    async recordDepositShares(params) {
      assertReceiptAmount(params.sharesOut);
      return Boolean(
        await db.execute(
          `UPDATE earn_movements SET shares_out = ?, updated_at = sdp_iso_now(),
            provider_data = provider_data || jsonb_strip_nulls(jsonb_build_object('sharesBefore', ?::text, 'receiptSlot', ?::text))
          WHERE id = ? AND organization_id = ? AND provider IN (${fixedInputDeposits})
            AND execution_model = 'vault_direct' AND direction = 'deposit'
            AND status = 'finalized' AND shares_out IS NULL`,
          [
            params.sharesOut,
            params.sharesBefore ?? null,
            params.receiptSlot ?? null,
            params.movementId,
            params.organizationId,
          ]
        )
      );
    },

    async recordKaminoDepositReceipt(params) {
      assertDepositReceipt(params);
      const row = await db
        .prepare(
          `UPDATE earn_movements
              SET amount_settled = ?, token_amount_settled = ?, shares_out = ?,
                  deposit_receipt_observed_at = sdp_iso_now(), updated_at = sdp_iso_now()
            WHERE id = ? AND organization_id = ?
              AND execution_model = 'vault_direct' AND provider = 'kamino'
              AND direction = 'deposit' AND status = 'finalized'
              AND deposit_receipt_observed_at IS NULL
              AND ?::numeric <= amount_requested::numeric
            RETURNING id`
        )
        .bind(
          params.amount,
          params.amount,
          params.sharesOut,
          params.movementId,
          params.organizationId,
          params.amount
        )
        .first<{ id: string }>();
      return Boolean(row);
    },

    async recordExternalDetections({ organizationId, environment, holdingDigests }) {
      // Order overlapping batches consistently. Only the winner of a concurrent
      // first read reports the detection, even across different API instances.
      const inserted = await db.queryMany(
        `INSERT INTO earn_external_position_detections
           (organization_id, environment, holding_digest)
         SELECT ?, ?, digest FROM unnest(?::text[]) AS holdings(digest) ORDER BY digest
         ON CONFLICT DO NOTHING RETURNING 1`,
        [organizationId, environment, holdingDigests]
      );
      return inserted.length;
    },

    async recordPositionObservations(params) {
      return db.transaction(async (tx) => {
        const claims = await lockObservationClaims(
          tx,
          params.organizationId,
          params.observations.map((o) => o.positionId),
          params.environment
        );
        const observations = params.observations.flatMap((observation) => {
          const claimIds = claims.get(observation.positionId);
          return claimIds ? [{ ...observation, claimIds }] : [];
        });
        const recorded = await tx.queryMany<{ position_id: string }>(
          `INSERT INTO earn_position_observations
           (organization_id, environment, position_id, provider, observed_at, newest_slot, shares,
            intermediate_mint, intermediate_amount)
         SELECT p.organization_id, p.environment, p.id, p.provider, ?::timestamptz,
                o."newestSlot", o.shares, o."intermediateMint", o."intermediateAmount"
           FROM jsonb_to_recordset(?::jsonb) AS o("positionId" text, "claimIds" text[], "oldestSlot" bigint, "newestSlot" bigint, shares text,
                "intermediateMint" text, "intermediateAmount" text)
           JOIN earn_positions p ON p.id = o."positionId"
          WHERE p.organization_id = ? AND p.environment = ? AND p.cost_basis_known
            AND NOT EXISTS (SELECT 1 FROM earn_position_observations newer
                             WHERE newer.position_id = ANY(o."claimIds") AND newer.status = 'active'
                               AND (newer.observed_at >= ?::timestamptz
                                    OR newer.newest_slot > o."oldestSlot"))
         ON CONFLICT DO NOTHING RETURNING position_id`,
          [
            params.observedAt,
            JSON.stringify(observations),
            params.organizationId,
            params.environment,
            params.readStartedAt,
          ]
        );
        return new Set(recorded.map((row) => row.position_id));
      });
    },

    async aggregatePositionLedgers(params) {
      if (params.positionIds.length === 0) return new Map();
      // Postgres numeric is exact, and every summed row shares its position's
      // deposit-token denomination. Unknown receipts contribute no invented
      // amount and withhold earnings through the unvalued counts. Both halves
      // read through a position index (idx_earn_movements_position_created,
      // idx_earn_vault_withdrawal_requests_position).
      const result = await db
        .prepare(
          `WITH requested AS (
             SELECT * FROM earn_positions
              WHERE id = ANY(?::text[]) AND organization_id = ? AND environment = ?
           ), siblings AS (
             ${POSITION_SIBLINGS_SQL}
           ), holdings AS (
             SELECT id FROM requested UNION SELECT sibling_id FROM siblings
           ), facts AS (
             SELECT position_id,
                    ${SETTLED_MOVEMENT_SQL},
                    CASE WHEN status IN ('requested', 'submitted', 'confirmed')
                         THEN 1 ELSE 0 END AS unsettled_movement_count,
                    0 AS open_withdrawal_request_count,
                    CASE WHEN sdp_try_parse_timestamp(updated_at) >= ?::timestamptz THEN 1 ELSE 0 END AS recent_change_count,
                    CASE WHEN status = 'finalized' AND amount_settled::numeric IS DISTINCT FROM 0
                         THEN jsonb_build_object(
                           'kind', direction, 'at', sdp_format_timestamp(sdp_try_parse_timestamp(created_at)),
                           'id', id, 'before', provider_data ->> 'sharesBefore', 'slot', provider_data ->> 'receiptSlot',
                           'shares', CASE WHEN direction = 'deposit' THEN shares_out ELSE amount_settled END,
                           'amount', CASE WHEN direction = 'deposit' THEN amount_settled ELSE token_amount_settled END
                         ) END AS event
               FROM earn_movements
              WHERE organization_id = ?
                AND environment = ?
                AND position_id IN (SELECT id FROM holdings)
                -- A request owns its units, timing and payout. Count it once,
                -- including when the fulfillment writer has materialized it.
                AND withdrawal_request_id IS NULL
              UNION ALL
              -- Its own counter, not an unsettled movement: an open request can
              -- stay open for days, and the reason it drives says so.
              SELECT request.position_id,
                     0::numeric,
                     0,
                     CASE WHEN request.status = 'fulfilled'
                          THEN COALESCE(persisted.token_amount_settled, request.assets_paid, '0')::numeric
                          ELSE 0::numeric END,
                     CASE WHEN request.status = 'fulfilled' THEN 1 ELSE 0 END,
                     CASE WHEN request.status = 'fulfilled' AND (CASE WHEN persisted.id IS NULL THEN request.assets_paid ELSE persisted.token_amount_settled END) IS NULL
                          THEN 1 ELSE 0 END,
                     0,
                     CASE WHEN request.status IN (${sqlLiteralList(EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
                               AND released.finalized_at IS NULL THEN 1 ELSE 0 END,
                     CASE WHEN GREATEST(sdp_try_parse_timestamp(request.updated_at),
                                        released.finalized_at,
                                        sdp_try_parse_timestamp(persisted.updated_at)) >= ?::timestamptz THEN 1 ELSE 0 END,
                     CASE WHEN request.status IN (${sqlLiteralList(EARN_CLOSED_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
                               OR released.finalized_at IS NOT NULL THEN jsonb_build_object(
                       'kind', CASE WHEN released.finalized_at IS NOT NULL THEN 'cancelled' ELSE request.status END,
                       'id', request.id, 'closingSlot', inventory.closing_slot::text,
                       'at', sdp_format_timestamp(sdp_try_parse_timestamp(request.created_at)),
                       'closedAt', sdp_format_timestamp(COALESCE(released.finalized_at,
                         sdp_try_parse_timestamp(COALESCE(request.fulfilled_at, request.cancelled_at)))),
                       'shares', request.shares, 'before', inventory.units_before, 'slot', inventory.receipt_slot::text,
                       'amount', COALESCE(persisted.token_amount_settled, request.assets_paid),
                       'intermediateMint', request.intermediate_mint,
                       'intermediateAmount', request.intermediate_amount
                     ) END
                FROM earn_vault_withdrawal_requests request
                LEFT JOIN earn_request_balances inventory ON inventory.request_id = request.id
                  AND inventory.organization_id = request.organization_id
                  AND inventory.environment = request.environment AND inventory.status = 'active'
                LEFT JOIN earn_movements persisted ON persisted.withdrawal_request_id = request.id
                  AND persisted.position_id = request.position_id
                  AND persisted.organization_id = request.organization_id
                  AND persisted.environment = request.environment
               -- A released redemption keeps the status it last had. This is
               -- what tells it apart from one the provider still has to pay.
               CROSS JOIN LATERAL (
                 SELECT CASE WHEN request.status IN (${sqlLiteralList(EARN_OPEN_VAULT_WITHDRAWAL_REQUEST_STATUSES)})
                             THEN ${CURRENT_REDEMPTION_RELEASED_AT_SQL} END AS finalized_at
               ) released
               WHERE request.organization_id = ?
                 AND request.environment = ?
                 AND request.position_id IN (SELECT id FROM holdings)
               UNION ALL
               SELECT position_id, 0::numeric, 0, 0::numeric, 0, 0, 0, 0, 0,
                      jsonb_build_object('kind', 'balance', 'id', position_id,
                        'at', sdp_format_timestamp(observed_at), 'newestSlot', newest_slot, 'shares', shares,
                        'intermediateMint', intermediate_mint, 'intermediateAmount', intermediate_amount)
                 FROM earn_position_observations
                WHERE status = 'active' AND organization_id = ? AND environment = ?
                  AND position_id IN (SELECT id FROM holdings)
               UNION ALL
               -- An execution the custody provider owns is a movement in
               -- flight: while it is open the provider may still settle it,
               -- and a completed one whose ledger row is not yet recorded
               -- already raises the live position value. Either way the
               -- ledger withholds it, so an in-flight deposit never counts
               -- as yield. Failed and cancelled executions settle nothing.
               SELECT COALESCE(direct.position_id, queued.position_id, pending_position.id),
                      0::numeric,
                      0,
                      0::numeric,
                      0,
                      0,
                      CASE WHEN execution.status IN (${sqlLiteralList(CUSTODY_ASYNC_OPEN_STATUSES)})
                                OR (execution.status = 'completed' AND execution.verification_status <> 'failed'
                                    AND (CASE WHEN queued.consumed_attempt_id IS NOT NULL
                                              THEN queued.release_finalized_at IS NULL
                                              WHEN queued.id IS NOT NULL
                                              THEN queued.consumed_action_id IS NULL
                                              ELSE direct.movement_id IS NULL END))
                           THEN 1 ELSE 0 END,
                      0,
                      CASE WHEN execution.updated_at >= ? THEN 1 ELSE 0 END,
                      NULL
                 FROM custody_async_transactions execution
                 JOIN operation_attempts attempt
                       ON attempt.id = execution.external_id
                      AND attempt.organization_id = execution.organization_id
                      AND attempt.project_id = execution.project_id
                      AND attempt.environment = execution.environment
                 LEFT JOIN ${rowByIdSql("earn_wallet_transactions", "attempt.build_ref ->> 'id'")} direct
                       ON attempt.build_ref ->> 'kind' = 'earn.strategy_transaction'
                      AND direct.organization_id = attempt.organization_id
                      AND direct.project_id = attempt.project_id
                      AND direct.environment = attempt.environment
                 LEFT JOIN ${rowByIdSql("earn_wallet_withdrawal_request_transactions", "attempt.build_ref ->> 'id'")} queued
                       ON attempt.build_ref ->> 'kind' = 'earn.queued_transaction'
                      AND queued.organization_id = attempt.organization_id
                      AND queued.project_id = attempt.project_id
                      AND queued.environment = attempt.environment
                 -- LATERAL uses the whole unique key. A plain join may read every holder of the vault.
                 LEFT JOIN LATERAL (
                   SELECT id FROM earn_positions claim
                    WHERE claim.kind = 'vault_direct'
                      AND claim.organization_id = execution.organization_id
                      -- The position key is wallet-scoped, including historical rows with no project.
                      AND claim.environment = execution.environment
                      AND claim.provider = direct.provider
                      AND claim.vault_address = direct.vault_address
                      AND claim.custody_wallet_id = execution.custody_wallet_id
                    LIMIT 1
                 ) pending_position
                       ON direct.position_id IS NULL AND direct.direction = 'deposit'
                WHERE execution.organization_id = ?
                  AND execution.environment = ?
                  -- A build signs with the wallet that claims its position.
                  AND execution.custody_wallet_id = ANY(ARRAY(
                    SELECT custody_wallet_id FROM earn_positions
                     WHERE id IN (SELECT id FROM holdings)))
                  AND COALESCE(direct.position_id, queued.position_id, pending_position.id) IN (SELECT id FROM holdings)
               UNION ALL
               -- A matching receipt always withholds. Before the scan finds it,
               -- a prepared build only blocks inference of a balance change.
               SELECT pending.id, 0::numeric, 0, 0::numeric, 0, 0, pending.matched::int, 0, 0,
                      jsonb_build_object('kind', 'prepared')
                 FROM (${PENDING_OWNER_TRANSACTION_POSITIONS}) pending
           ), ledgers AS (
           SELECT position_id,
                  jsonb_agg(event) FILTER (WHERE event ->> 'kind' <> 'prepared') AS events,
                  bool_or(event ->> 'kind' = 'prepared') AS prepared_owner_transaction,
                  COALESCE(SUM(finalized_deposits), 0)::text AS finalized_deposits,
                  COALESCE(SUM(unvalued_deposit_count), 0) AS unvalued_deposit_count,
                  COALESCE(SUM(finalized_withdrawals), 0)::text AS finalized_withdrawals,
                  COALESCE(SUM(finalized_withdrawal_count), 0) AS finalized_withdrawal_count,
                  COALESCE(SUM(unvalued_withdrawal_count), 0) AS unvalued_withdrawal_count,
                  COALESCE(SUM(unsettled_movement_count), 0) AS unsettled_movement_count,
                  COALESCE(SUM(open_withdrawal_request_count), 0)
                    AS open_withdrawal_request_count,
                  COALESCE(SUM(recent_change_count), 0) AS recent_change_count
             FROM facts
            GROUP BY position_id
           ), sibling_exposure AS (
             SELECT siblings.id,
                    bool_or(peer.unsettled_movement_count > 0 OR peer.open_withdrawal_request_count > 0)
                      AS shared_holding,
                    bool_or(peer.prepared_owner_transaction) AS prepared,
                    bool_and(siblings.both_open AND peer.events IS NOT NULL
                             AND peer.unsettled_movement_count = 0 AND peer.open_withdrawal_request_count = 0
                             AND peer.unvalued_deposit_count = 0 AND peer.unvalued_withdrawal_count = 0
                             AND peer.recent_change_count = 0) AS ready_for_observation,
                    -- Lifetime share deltas miss outside transfers and returned
                    -- intermediates. Replay each peer with its own observations.
                    jsonb_agg(peer.events) FILTER (WHERE peer.events IS NOT NULL) AS histories
               FROM siblings LEFT JOIN ledgers peer ON peer.position_id = siblings.sibling_id
              GROUP BY siblings.id
           )
           SELECT ledger.*, COALESCE(sibling.shared_holding, false) AS shared_holding,
                  COALESCE(sibling.prepared, false) AS sibling_prepared,
                  COALESCE(sibling.ready_for_observation, false) AS siblings_ready_for_observation,
                  COALESCE(sibling.histories, '[]'::jsonb) AS sibling_events
             FROM ledgers ledger
             LEFT JOIN sibling_exposure sibling ON sibling.id = ledger.position_id
            WHERE ledger.position_id IN (SELECT id FROM requested)`
        )
        .bind(
          params.positionIds,
          params.organizationId,
          params.environment,
          params.changedSince,
          params.organizationId,
          params.environment,
          params.changedSince,
          params.organizationId,
          params.environment,
          params.organizationId,
          params.environment,
          params.changedSince,
          params.organizationId,
          params.environment,
          params.organizationId,
          params.environment
        )
        .all<{
          position_id: string;
          events: unknown;
          sibling_prepared: boolean;
          sibling_events: unknown;
          siblings_ready_for_observation: boolean;
          shared_holding: boolean;
          prepared_owner_transaction: boolean | null;
          finalized_deposits: string;
          unvalued_deposit_count: number;
          finalized_withdrawals: string;
          finalized_withdrawal_count: number;
          unvalued_withdrawal_count: number;
          unsettled_movement_count: number;
          open_withdrawal_request_count: number;
          recent_change_count: number;
        }>();
      const totals = new Map<string, PositionLedgerTotals>();
      for (const row of result.results ?? []) {
        totals.set(row.position_id, {
          events: positionAccountingEvents.parse(row.events ?? []),
          sharedHolding: row.shared_holding,
          siblingEvents: siblingEvents.parse(row.sibling_events),
          siblingsReadyForObservation: row.siblings_ready_for_observation,
          preparedOwnerTransaction: row.prepared_owner_transaction === true || row.sibling_prepared,
          finalizedDeposits: row.finalized_deposits,
          unvaluedDepositCount: Number(row.unvalued_deposit_count),
          finalizedWithdrawals: row.finalized_withdrawals,
          finalizedWithdrawalCount: Number(row.finalized_withdrawal_count),
          unvaluedWithdrawalCount: Number(row.unvalued_withdrawal_count),
          unsettledMovementCount: Number(row.unsettled_movement_count),
          openWithdrawalRequestCount: Number(row.open_withdrawal_request_count),
          recentChangeCount: Number(row.recent_change_count),
        });
      }
      return totals;
    },

    async sumVaultDepositExposure(params) {
      // The function scopes its own cross-tenant read. Both admission checks
      // use the same exact numeric result, even inside a tenant transaction.
      const row = await db
        .prepare(`SELECT earn_vault_deposit_exposure(?, ?, ?)::text AS exposure`)
        .bind(params.environment, params.provider, params.vaultAddress)
        .first<{ exposure: string }>();
      return row?.exposure ?? "0";
    },

    async readRecoveryObservations(rows) {
      const snapshot = await readEarnRecoveryObservations(db, "movement", rows);
      return { ...snapshot, rows: snapshot.rows.map(mapMovementRow) };
    },

    async claimRecoveryObservations(rows, leaseSeconds) {
      const claimed = await claimSelectedEarnObservations(db, "movement", rows, leaseSeconds);
      return { rows: claimed.rows.map(mapMovementRow), token: claimed.token };
    },

    async scheduleDueObservations(environment, limit) {
      const claimed = await scheduleEarnObservations(db, "movement", environment, limit);
      return {
        rows: claimed.rows.map(mapMovementRow),
        scanned: claimed.scanned,
        token: claimed.token,
      };
    },

    async claimUnsettledVaultMovements({ environment, limit }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 256) {
        throw new Error("claimUnsettledVaultMovements limit must be an integer from 1 to 256");
      }
      // `confirmed` is IN the queue: the sweep's job no longer ends at chain
      // commitment now that finalization is the terminal state. `requested` is in
      // it because a broadcast timeout or crash leaves a row unsubmitted WITH a
      // signature, which is precisely the ambiguous case reconciliation is for.
      //
      // Provider-order rows stay claimable at `confirmed` while their chain leg
      // is still reversible. The sweep's finality observation stamps a separate
      // durable fact (`chain_finalized_at`) that takes the row out of this queue
      // without advancing its economic lifecycle. It remains `confirmed` until
      // an authenticated provider completion path can truthfully settle it.
      //
      // Blockhash-bound work gets most of the batch, but never all of it once the
      // caller can process at least two rows. A confirmed signature can fall out
      // of RPC history and remain confirmed forever, while a sustained stream of
      // requested/submitted rows can likewise keep finalization from being
      // recorded. Reserve one quarter (at least one row) for confirmed work, then
      // fill any unused reservation from either side so the batch stays full.
      // Selection also advances an internal attempt cursor (not public
      // `updated_at`) so an RPC-null row rotates behind its peers instead of
      // monopolizing the same reserved slice forever. This is a fairness cursor,
      // not a lease held for the later RPC work.
      const confirmedQuota = limit > 1 ? Math.max(1, Math.floor(limit / 4)) : 0;
      const blockhashBoundQuota = limit - confirmedQuota;
      const result = await db
        .prepare(
          `WITH blockhash_bound AS MATERIALIZED (
             SELECT id FROM earn_movements
              WHERE execution_model = 'vault_direct'
                AND status IN ('requested', 'submitted')
                AND chain_finalized_at IS NULL
                AND environment = ?
              ORDER BY COALESCE(reconciliation_attempted_at, created_at) ASC,
                       created_at ASC,
                       id ASC
              LIMIT ?
              FOR UPDATE SKIP LOCKED
           ), confirmed AS MATERIALIZED (
             SELECT id FROM earn_movements
              WHERE execution_model = 'vault_direct'
                AND status = 'confirmed'
                AND chain_finalized_at IS NULL
                AND environment = ?
              ORDER BY COALESCE(reconciliation_attempted_at, created_at) ASC,
                       created_at ASC,
                       id ASC
              LIMIT ?
              FOR UPDATE SKIP LOCKED
           ), reserved AS MATERIALIZED (
             SELECT * FROM blockhash_bound
             UNION ALL
             SELECT * FROM confirmed
           ), overflow AS (
             SELECT movement.id
               FROM earn_movements movement
              WHERE movement.execution_model = 'vault_direct'
                AND movement.status IN ('requested', 'submitted', 'confirmed')
                AND movement.chain_finalized_at IS NULL
                AND movement.environment = ?
                AND NOT EXISTS (
                  SELECT 1 FROM reserved WHERE reserved.id = movement.id
                )
              ORDER BY (movement.status = 'confirmed') ASC,
                       COALESCE(movement.reconciliation_attempted_at, movement.created_at) ASC,
                       movement.created_at ASC,
                       movement.id ASC
              LIMIT GREATEST(0, ? - (SELECT COUNT(*) FROM reserved))
              FOR UPDATE OF movement SKIP LOCKED
           ), claimed AS (
             SELECT id FROM reserved
             UNION ALL
             SELECT id FROM overflow
           ), touched AS (
             UPDATE earn_movements movement
                SET reconciliation_attempted_at = sdp_iso_now()
               FROM claimed
              WHERE movement.id = claimed.id
              RETURNING movement.*
           )
           SELECT * FROM touched
           ORDER BY (status = 'confirmed') ASC, created_at ASC, id ASC`
        )
        .bind(environment, blockhashBoundQuota, environment, confirmedQuota, environment, limit)
        .all<Record<string, unknown>>();
      return (result.results ?? []).map(mapMovementRow);
    },

    async getUnsettledVaultMovementStats({ environment }) {
      // Keep this predicate in lockstep with claimUnsettledVaultMovements: the
      // backlog it reports must be the same set the sweep would claim. Bound by
      // the "reports exactly the rows the next claim would take" test in
      // services/jobs/reconcile-earn-vault-movements.test.ts, which seeds one
      // row in every reachable status and asserts this count against the
      // claimed id SET rather than a literal, so the two fail together instead
      // of drifting silently.
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS backlog,
                  COUNT(*) FILTER (WHERE status IN ('requested', 'submitted')) AS backlog_blockhash_bound,
                  COUNT(*) FILTER (WHERE status = 'confirmed') AS backlog_confirmed,
                  COUNT(*) FILTER (WHERE direction = 'withdrawal') AS backlog_withdrawals,
                  MIN(created_at) AS oldest_created_at,
                  MIN(created_at) FILTER (WHERE status IN ('requested', 'submitted'))
                    AS oldest_blockhash_bound_created_at,
                  MIN(created_at) FILTER (WHERE direction = 'withdrawal')
                    AS oldest_withdrawal_created_at
             FROM earn_movements
            WHERE execution_model = 'vault_direct'
              AND status IN ('requested', 'submitted', 'confirmed')
              AND chain_finalized_at IS NULL
              AND environment = ?`
        )
        .bind(environment)
        .first<{
          backlog: number | string;
          backlog_blockhash_bound: number | string;
          backlog_confirmed: number | string;
          backlog_withdrawals: number | string;
          oldest_created_at: string | null;
          oldest_blockhash_bound_created_at: string | null;
          oldest_withdrawal_created_at: string | null;
        }>();
      return {
        backlog: Number(row?.backlog ?? 0),
        backlogBlockhashBound: Number(row?.backlog_blockhash_bound ?? 0),
        backlogConfirmed: Number(row?.backlog_confirmed ?? 0),
        backlogWithdrawals: Number(row?.backlog_withdrawals ?? 0),
        oldestUnsettledCreatedAt: row?.oldest_created_at ?? null,
        oldestBlockhashBoundCreatedAt: row?.oldest_blockhash_bound_created_at ?? null,
        oldestWithdrawalCreatedAt: row?.oldest_withdrawal_created_at ?? null,
      };
    },

    async createSignedVaultDepositIntent(input) {
      // A real transaction for ordinary requests. When the caller supplied an
      // approved-operation transaction, asTransactionalClient makes this nested
      // call execute inline on that same connection.
      return db.transaction(async (executor) => {
        const transaction = asTransactionalClient(executor);

        const prior = await findVaultMovementByRequest(
          transaction,
          input.organizationId,
          input.requestId
        );
        if (prior) {
          assertMovementIsOwnReplay(prior, input);
          return {
            position: await requireMovementPosition(transaction, prior),
            movement: prior,
            replayed: true,
          };
        }

        // Serialize writers to this vault, then ask the replay question AGAIN
        // under the lock: a same-key twin that committed while this write
        // waited is this deposit already recorded, and must be answered as
        // the replay it is, never refused by the admission hook below. Nothing
        // upstream serializes same-key duplicates, so this is where they meet.
        await lockVaultDepositWrites(transaction, input);
        const twin = await findVaultMovementByRequest(
          transaction,
          input.organizationId,
          input.requestId
        );
        if (twin) {
          assertMovementIsOwnReplay(twin, input);
          return {
            position: await requireMovementPosition(transaction, twin),
            movement: twin,
            replayed: true,
          };
        }

        // Platform admission, decided on committed rows under the vault lock,
        // before anything is claimed. See `LedgerAdmissionHook`.
        await input.admit?.(executor);

        const claimed = await claimVaultPosition(transaction, input);
        const inserted = await insertVaultMovement(transaction, input, claimed.id);
        if (!inserted) {
          // A concurrent request committed after the preflight. A divergent
          // fingerprint throws and rolls the claim back with this transaction.
          const winner = await findVaultMovementByRequest(
            transaction,
            input.organizationId,
            input.requestId
          );
          if (!winner) throw new Error("Failed to resolve concurrent earn vault movement");
          assertMovementIsOwnReplay(winner, input);
          return {
            position: await requireMovementPosition(transaction, winner),
            movement: winner,
            replayed: true,
          };
        }

        // AFTER the insert, because the projection reads the row the insert
        // just wrote. A loser never reaches here, and would change nothing if it
        // did: it has no movement row to project from.
        await projectShareAccountRentFunder(transaction, claimed.id, input.organizationId);

        return { position: claimed, movement: inserted, replayed: false };
      });
    },

    async createSignedVaultWithdrawalIntent(input) {
      return db.transaction(async (executor) => {
        const transaction = asTransactionalClient(executor);

        const resolveReplay = async () => {
          const prior = await findVaultMovementByRequest(
            transaction,
            input.organizationId,
            input.requestId
          );
          if (!prior) return null;
          assertMovementIsOwnReplay(prior, input);
          if (prior.direction !== "withdrawal") {
            throw conflict("Idempotency key already used with different request payload");
          }
          return {
            position: await requireMovementPosition(transaction, prior),
            movement: prior,
            replayed: true,
          };
        };

        const prior = await resolveReplay();
        if (prior) return prior;

        const movement = await insertVaultWithdrawalMovement(transaction, input);
        if (!movement) {
          // A concurrent identical request committed after the preflight. Its
          // signed transaction, not ours, is the one that may be broadcast.
          const winner = await resolveReplay();
          if (!winner) throw new Error("Failed to resolve concurrent earn vault withdrawal");
          return winner;
        }

        // An exit that creates the share account funds its rent too, so it
        // joins the same projection. Same ordering reason as the deposit above.
        await projectShareAccountRentFunder(
          transaction,
          movement.position_id,
          input.organizationId
        );
        return {
          position: await requireMovementPosition(transaction, movement),
          movement,
          replayed: false,
        };
      });
    },

    async createSignedWalletDepositIntent(input) {
      return db.transaction(async (executor) => {
        const transaction = asTransactionalClient(executor);

        const resolved = await resolveWalletTransactionConsumption(transaction, input, "deposit");
        if (resolved) {
          return {
            position: await requireMovementPosition(transaction, resolved.movement),
            movement: resolved.movement,
            replayed: true,
          };
        }

        // The built-transaction row lock above serializes same-BUILD racers;
        // a same-KEY racer for a DIFFERENT build holds a different row lock,
        // so the request key is asked again under the vault lock, exactly as
        // the custody path does: a twin that committed while this write
        // waited is answered as its replay, and a divergent one is the
        // idempotency conflict, never a cap refusal from the hook below. The
        // vault lock is taken AFTER the row lock on purpose: the custody path
        // takes the vault lock first and never the row lock, so no cycle.
        await lockVaultDepositWrites(transaction, input);
        const twin = await findVaultMovementByRequest(
          transaction,
          input.organizationId,
          input.requestId
        );
        if (twin) {
          assertMovementIsOwnReplay(twin, input);
          return {
            position: await requireMovementPosition(transaction, twin),
            movement: twin,
            replayed: true,
          };
        }

        await input.admit?.(executor);

        const claimed = await claimWalletVaultPosition(transaction, input);
        const inserted = await insertWalletDepositMovement(transaction, input, claimed.id);
        if (!inserted) {
          // The built-transaction lock serializes same-build racers, so a loser
          // here reused its KEY against a different build and lost to it; the
          // fingerprint (which names the build) decides replay versus conflict.
          const winner = await findVaultMovementByRequest(
            transaction,
            input.organizationId,
            input.requestId
          );
          if (!winner) throw new Error("Failed to resolve concurrent earn wallet movement");
          assertMovementIsOwnReplay(winner, input);
          return {
            position: await requireMovementPosition(transaction, winner),
            movement: winner,
            replayed: true,
          };
        }

        await consumeWalletTransaction(transaction, input.walletTransactionId, inserted.id);
        // AFTER the insert, because the projection reads the row the insert
        // just wrote (same ordering rule as the custody deposit above).
        await projectShareAccountRentFunder(transaction, claimed.id, input.organizationId);

        return { position: claimed, movement: inserted, replayed: false };
      });
    },

    async createSignedWalletWithdrawalIntent(input) {
      return db.transaction(async (executor) => {
        const transaction = asTransactionalClient(executor);

        const resolved = await resolveWalletTransactionConsumption(
          transaction,
          input,
          "withdrawal"
        );
        if (resolved) {
          return {
            position: await requireMovementPosition(transaction, resolved.movement),
            movement: resolved.movement,
            replayed: true,
          };
        }

        const movement = await insertWalletWithdrawalMovement(transaction, input);
        if (!movement) {
          const winner = await findVaultMovementByRequest(
            transaction,
            input.organizationId,
            input.requestId
          );
          if (!winner) {
            throw new Error("Failed to resolve concurrent earn wallet withdrawal");
          }
          assertMovementIsOwnReplay(winner, input);
          return {
            position: await requireMovementPosition(transaction, winner),
            movement: winner,
            replayed: true,
          };
        }

        await consumeWalletTransaction(transaction, input.walletTransactionId, movement.id);
        // An exit that creates the share account claims its rent attribution
        // too, exactly like the custody exit.
        await projectShareAccountRentFunder(
          transaction,
          movement.position_id,
          input.organizationId
        );

        return {
          position: await requireMovementPosition(transaction, movement),
          movement,
          replayed: false,
        };
      });
    },

    async advanceVaultMovement(input) {
      assertVaultTransitionMetadata(input);
      const cancelled = input.providerSettlement?.outcome === "cancelled";
      const sources = allowedSourceStatuses("vault_direct", input.toStatus);
      const guards = sources.map(() => "?").join(", ");

      const assignments = ["status = ?", "updated_at = sdp_iso_now()"];
      const values: unknown[] = [input.toStatus];
      for (const [column, value] of [
        ["shares_out", input.sharesOut],
        ["failure_code", input.failureCode],
        ["failure_reason", input.failureReason],
        ["settled_at", input.settledAt],
      ] as const) {
        if (value !== undefined) {
          assignments.push(`${column} = ?`);
          values.push(value);
        }
      }
      appendProviderSettlementMetadata(input, assignments, values);
      if (input.confirmedAt !== undefined) {
        // COALESCEd rather than overwritten: a sweep whose first observation is
        // already finalized never saw a separate commitment, and 0062 requires the
        // column for any confirmed-or-finalized row — while a movement that DID
        // report commitment earlier keeps the moment it was actually observed.
        assignments.push("confirmed_at = COALESCE(confirmed_at, ?)");
        values.push(input.confirmedAt);
      }
      if (cancelled) {
        assignments.push("amount_settled = '0'", "token_amount_settled = '0'");
      }
      if (["confirmed", "finalized"].includes(input.toStatus) && !cancelled) {
        // Kamino encodes a maximum deposit. Only a finalized receipt establishes
        // its actual debit; confirmation alone never supplies an amount.
        assignments.push(`amount_settled = CASE
          WHEN provider = 'kamino' AND direction = 'deposit' THEN ?
          ELSE COALESCE(amount_settled, amount_requested) END`);
        values.push(input.depositReceipt?.amount ?? null);
      }
      if (input.toStatus === "finalized" && !cancelled) {
        assignments.push(
          `token_amount_settled = CASE
             WHEN provider = 'kamino' AND direction = 'deposit' THEN ?
             ELSE COALESCE(token_amount_settled,
               CASE WHEN direction = 'deposit' THEN COALESCE(amount_settled, amount_requested)
                    ELSE ? END) END`
        );
        values.push(input.depositReceipt?.amount ?? null, input.tokenAmountSettled ?? null);
        if (input.payoutSwapSettled != null) {
          assignments.push(`payout_swap_settled = CASE WHEN payout_swap_mint IS NULL THEN NULL
             ELSE COALESCE(payout_swap_settled, ?) END`);
          values.push(input.payoutSwapSettled);
        }
        if (input.depositReceipt) {
          assignments.push("shares_out = ?", "deposit_receipt_observed_at = sdp_iso_now()");
          values.push(input.depositReceipt.sharesOut);
        }
      }

      const providerGuard = providerSettlementPredicate(input.providerSettlement);
      const advance = (target: AppDb) =>
        target
          .prepare(
            `UPDATE earn_movements
                SET ${assignments.join(", ")}
              WHERE id = ?
                AND organization_id = ?
                AND execution_model = 'vault_direct'
                AND status IN (${guards})
                ${providerGuard.sql}
                ${input.depositReceipt ? "AND provider = 'kamino' AND direction = 'deposit' AND ?::numeric <= amount_requested::numeric" : ""}
              RETURNING *`
          )
          .bind(
            ...values,
            input.movementId,
            input.organizationId,
            ...sources,
            ...providerGuard.bindings,
            ...(input.depositReceipt ? [input.depositReceipt.amount] : [])
          )
          .first<Record<string, unknown>>();

      // Only an outcome that changes what the organization HOLDS needs the
      // position lock and the second statement.
      if (input.toStatus === "submitted") {
        const row = await advance(db);
        return row ? mapMovementRow(row) : null;
      }

      return db.transaction(async (executor) => {
        const transaction = asTransactionalClient(executor);
        const candidate = await transaction
          .prepare(
            `SELECT position_id, direction FROM earn_movements
              WHERE id = ? AND organization_id = ?`
          )
          .bind(input.movementId, input.organizationId)
          .first<{ position_id: string; direction: string }>();
        if (!candidate) return null;
        // Serialises concurrent activation decisions for this holding.
        await transaction
          .prepare("SELECT id FROM earn_positions WHERE id = ? FOR UPDATE")
          .bind(candidate.position_id)
          .first<{ id: string }>();
        const row = await advance(transaction);
        if (!row) return null;
        const movement = mapMovementRow(row);

        if (input.toStatus === "failed") {
          // De-activate only when nothing live remains: a failed attempt beside a
          // good one must not close a holding the organization still has. An
          // imported holding never depended on a movement, so a failed exit
          // leaves its funds visible.
          await transaction
            .prepare(
              `UPDATE earn_positions position
                  SET activated_at = NULL, updated_at = sdp_iso_now()
                WHERE position.id = ?
                  AND position.activated_at IS NOT NULL
                  AND position.cost_basis_known
                  AND NOT EXISTS (
                    SELECT 1 FROM earn_movements movement
                     WHERE movement.position_id = position.id
                       AND movement.status IN ('requested', 'submitted', 'confirmed', 'finalized')
                  )`
            )
            .bind(movement.position_id)
            .run();
          // A failed movement charged no rent: an expired transaction never
          // executed, and one that failed on chain had every effect reverted.
          // Re-projecting drops its claim and hands the attribution back to the
          // previous surviving claimant, so a close cannot refund a party whose
          // transaction did not land. Without this the stale claim outlives the
          // movement for as long as the position does.
          await projectShareAccountRentFunder(
            transaction,
            movement.position_id,
            input.organizationId
          );
        } else if (shouldActivateVaultPosition(candidate.direction, cancelled)) {
          await transaction
            .prepare(
              `UPDATE earn_positions
                  SET activated_at = COALESCE(activated_at, sdp_iso_now()),
                      closed_at = NULL,
                      updated_at = sdp_iso_now()
                WHERE id = ? AND organization_id = ?`
            )
            .bind(movement.position_id, input.organizationId)
            .run();
        }
        return movement;
      });
    },

    async claimProviderOrderMovements(input) {
      if (input.providers.length === 0) return [];
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 256)
        throw new Error("Invalid provider-order batch limit");
      const rows = await db
        .prepare(`WITH candidates AS (
        SELECT id FROM earn_movements WHERE ${EARN_OPEN_PROVIDER_ORDER_SQL}
          AND environment=? AND provider=ANY(?::text[])
          AND (reconciliation_attempted_at IS NULL OR ${EARN_PROVIDER_ORDER_DUE_AT_SQL} <= now())
        ORDER BY ${EARN_PROVIDER_ORDER_DUE_AT_SQL}, id
        LIMIT ? FOR UPDATE SKIP LOCKED
      ) UPDATE earn_movements m SET reconciliation_attempted_at=sdp_iso_now()
        FROM candidates c WHERE m.id=c.id RETURNING m.*`)
        .bind(input.environment, [...input.providers], input.limit)
        .all<Record<string, unknown>>();
      return rows.results.map(mapMovementRow);
    },

    async holdProviderOrderMovement(input) {
      const hold = earnProviderSettlementHoldSchema.parse(input.hold);
      const row = await db
        .prepare(`UPDATE earn_movements
        SET provider_data=jsonb_set(provider_data, '{providerSettlementHold}', ?::jsonb),
            updated_at=sdp_iso_now()
        WHERE ${OPEN_PROVIDER_ORDER_BY_KEY_SQL}
        RETURNING *`)
        .bind(
          JSON.stringify(hold),
          input.movementId,
          input.organizationId,
          input.projectId,
          input.environment
        )
        .first<Record<string, unknown>>();
      return row ? mapMovementRow(row) : null;
    },

    async transitionProviderReport(input) {
      const report = earnProviderReportSchema.parse(input.report);
      const row = await db
        .prepare(`UPDATE earn_movements
        SET provider_data=jsonb_set(provider_data, '{providerReport}', ?::jsonb),
            updated_at=sdp_iso_now()
        WHERE ${OPEN_PROVIDER_ORDER_BY_KEY_SQL}
          AND ${EARN_PROVIDER_REPORT_STATUS_SQL}=ANY(?::text[])
        RETURNING *`)
        .bind(
          JSON.stringify(report),
          input.movementId,
          input.organizationId,
          input.projectId,
          input.environment,
          [...EARN_PROVIDER_REPORT_TRANSITIONS[report.status]]
        )
        .first<Record<string, unknown>>();
      return row ? mapMovementRow(row) : null;
    },

    async recordVaultMovementChainFinalization(input) {
      const row = await db
        .prepare(
          `UPDATE earn_movements
              SET chain_finalized_at = ?,
                  updated_at = sdp_iso_now()
            WHERE id = ?
              AND organization_id = ?
              AND execution_model = 'vault_direct'
              AND status = 'confirmed'
              AND chain_finalized_at IS NULL
            RETURNING *`
        )
        .bind(input.observedAt, input.movementId, input.organizationId)
        .first<Record<string, unknown>>();
      return row ? mapMovementRow(row) : null;
    },

    async recordUnknownSignatureObservation(input) {
      const row = await db
        .prepare(
          `UPDATE earn_movements
              SET unknown_signature_observed_at = COALESCE(unknown_signature_observed_at, sdp_iso_now()),
                  updated_at = sdp_iso_now()
            WHERE id = ?
              AND organization_id = ?
              AND execution_model = 'vault_direct'
              AND status = 'submitted'
            RETURNING *`
        )
        .bind(input.movementId, input.organizationId)
        .first<Record<string, unknown>>();
      return row ? mapMovementRow(row) : null;
    },
  };
}

/**
 * Field coupling for a vault transition, checked before the statement runs.
 *
 * These throw rather than miss the CAS, because a caller asking to confirm without
 * a timestamp or fail without a reason has a bug — and 0062 would refuse the write
 * anyway. Failing here names the actual mistake instead of returning the null that
 * means "someone else got there first".
 */
function assertDepositReceipt(receipt: { amount: string; sharesOut: string }): void {
  assertReceiptAmount(receipt.amount);
  assertReceiptAmount(receipt.sharesOut);
}

function assertReceiptAmount(value: string) {
  if (value.length > 128 || !isDecimalString(value) || compareDecimalAmounts(value, "0") <= 0) {
    throw new Error("A deposit receipt must contain positive decimal amounts");
  }
}

function assertVaultTransitionMetadata(input: AdvanceVaultMovementInput): void {
  if (input.depositReceipt) {
    if (input.toStatus !== "finalized") {
      throw new Error("A deposit receipt requires finalized chain commitment");
    }
    assertDepositReceipt(input.depositReceipt);
  }
  if (input.failureReason !== undefined && input.toStatus !== "failed") {
    throw new Error("failureReason is only valid when failing an earn vault movement");
  }
  if (input.toStatus === "failed" && !input.failureReason?.trim()) {
    throw new Error("failureReason is required when failing an earn vault movement");
  }
  if (input.settledAt !== undefined && input.toStatus !== "finalized") {
    throw new Error("settledAt is only valid when finalizing an earn vault movement");
  }
  if (input.toStatus === "finalized" && !input.settledAt?.trim()) {
    throw new Error("settledAt is required when finalizing an earn vault movement");
  }
  if (
    input.confirmedAt !== undefined &&
    input.toStatus !== "confirmed" &&
    input.toStatus !== "finalized"
  ) {
    throw new Error("confirmedAt is only valid when confirming an earn vault movement");
  }
  if (["confirmed", "finalized"].includes(input.toStatus) && !input.confirmedAt?.trim()) {
    throw new Error("confirmedAt is required when confirming an earn vault movement");
  }
  if (input.tokenAmountSettled !== undefined && input.toStatus !== "finalized") {
    throw new Error("tokenAmountSettled is only valid when finalizing an earn vault movement");
  }
  if (
    input.sharesOut !== undefined &&
    input.toStatus !== "confirmed" &&
    input.toStatus !== "finalized"
  ) {
    throw new Error("sharesOut is only valid when confirming or finalizing an earn vault movement");
  }
  if (
    input.sharesOut !== undefined &&
    input.sharesOut !== null &&
    (input.sharesOut.length < 1 ||
      input.sharesOut.length > 128 ||
      !DECIMAL_STRING.test(input.sharesOut) ||
      !NON_ZERO_DIGIT.test(input.sharesOut))
  ) {
    throw new Error("sharesOut must be a positive unsigned decimal with at most 128 characters");
  }
}

/**
 * One withdrawal movement, inserted before its signed bytes are broadcast.
 *
 * The two composite FKs onto `earn_positions` are the claim check: a movement whose
 * (position, organization, environment, provider, vault, wallet) tuple does not
 * exactly match the holding fails the INSERT rather than recording money
 * against someone else's claim. Denomination is the SHARE MINT and
 * `amount_requested` is the exact shares the transaction encodes.
 */
async function insertVaultWithdrawalMovement(
  db: AppDb,
  input: CreateSignedVaultWithdrawalIntentInput
): Promise<EarnMovementRow | null> {
  // Built explicitly: a conditional empty-object spread is a banned form.
  const providerData: { redemptionMode?: string } = {};
  if (input.redemptionMode !== undefined) providerData.redemptionMode = input.redemptionMode;
  const row = await db
    .prepare(
      `INSERT INTO earn_movements (
         id, organization_id, project_id, environment, provider,
         execution_model, direction, position_id, status,
         denomination, amount_requested,
         custody_wallet_id, vault_address, source_address, destination_address,
         signature, signed_transaction, last_valid_block_height,
         request_id, idempotency_fingerprint,
         created_by, initiated_by_key_id,
         creates_share_account, share_ata_rent_funder, provider_data
       ) VALUES (?, ?, ?, ?, ?, 'vault_direct', 'withdrawal', ?, 'requested',
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb)
       ON CONFLICT (organization_id, request_id) WHERE execution_model = 'vault_direct'
       DO NOTHING
       RETURNING *`
    )
    .bind(
      generateEarnMovementId(),
      input.organizationId,
      input.projectId,
      input.environment,
      input.provider,
      input.positionId,
      input.shareMint,
      input.requestedShares,
      input.custodyWalletId,
      input.vaultAddress,
      // Money leaves the INSTRUMENT and returns to the org's own wallet — the
      // mirror image of a deposit's source/destination.
      input.vaultAddress,
      input.walletAddress,
      input.signature,
      input.signedTransaction,
      input.lastValidBlockHeight,
      input.requestId,
      input.idempotencyFingerprint,
      input.createdBy ?? null,
      input.initiatedByKeyId ?? null,
      ...shareAccountClaimBindings(input),
      JSON.stringify(providerData)
    )
    .first<Record<string, unknown>>();
  return row ? mapMovementRow(row) : null;
}

async function findVaultMovementByRequest(
  db: AppDb,
  organizationId: string,
  requestId: string
): Promise<EarnMovementRow | null> {
  const row = await db
    .prepare(
      `SELECT * FROM earn_movements
        WHERE organization_id = ? AND request_id = ? AND execution_model = 'vault_direct'`
    )
    .bind(organizationId, requestId)
    .first<Record<string, unknown>>();
  return row ? mapMovementRow(row) : null;
}

async function requireMovementPosition(
  db: AppDb,
  movement: EarnMovementRow
): Promise<EarnReadablePositionRow> {
  const position = await db
    .prepare(
      `SELECT ${POSITION_COLUMNS_SQL} FROM earn_positions WHERE id = ? AND organization_id = ? AND environment = ?`
    )
    .bind(movement.position_id, movement.organization_id, movement.environment)
    .first<EarnReadablePositionRow>();
  if (!position) {
    throw new Error(
      `Earn movement ${movement.id} references missing holding ${movement.position_id}`
    );
  }
  return position;
}

/**
 * Claim or refresh the vault holding, taking tenancy FROM the project row rather
 * than from the input, and validating the wallet's config-or-connection scope in
 * SQL. A mint-identity mismatch returns nothing and answers 409: the caller named a
 * holding whose asset identity is not the one being deposited.
 */
/**
 * The two claim columns every vault movement insert binds, in column order.
 *
 * A movement that did not create the share account records no funder, which the
 * 0067 CHECK also enforces: a refund destination for rent that was never charged
 * is not a weaker claim, it is a false one.
 */
function shareAccountClaimBindings(input: ShareAccountRentAttribution): [boolean, string | null] {
  const creates = input.createsShareAccount === true;
  return [creates, creates ? (input.shareAtaRentFunder ?? null) : null];
}

/**
 * Preserve legacy provider projections while refusing to promote Kamino's
 * build-time claims to refund authority. Concurrent idempotent creates can
 * both claim creation even though only one pays; external recreation can also
 * replace an account without any ledger movement.
 */
async function projectShareAccountRentFunder(
  db: AppDb,
  positionId: string,
  organizationId: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE earn_positions position
          SET share_ata_rent_funder = CASE WHEN position.provider = 'kamino' THEN NULL ELSE (
                SELECT movement.share_ata_rent_funder
                  FROM earn_movements movement
                 WHERE movement.position_id = position.id
                   AND movement.creates_share_account
                   AND movement.status <> 'failed'
                 ORDER BY movement.created_at DESC, movement.id DESC
                 LIMIT 1
              ) END,
              updated_at = sdp_iso_now()
        WHERE position.id = ? AND position.organization_id = ?`
    )
    .bind(positionId, organizationId)
    .run();
}

/**
 * Lock the built wallet transaction named by a submit, and resolve the
 * submit's idempotency outcome UNDER that lock (PRO-1722).
 *
 * The lock ordering is the safety argument: one built transaction can land on
 * chain at most once, and its signature is globally unique in the ledger, so
 * two submits racing the same build have to serialize BEFORE either inserts a
 * movement. The loser then observes either its own key's recorded movement (a
 * replay) or a row consumed under someone else's key (a clean conflict), never
 * a unique-violation on the signature index surfaced as a 500.
 *
 * Returns the movement to replay, or null when the caller should insert.
 */
async function resolveWalletTransactionConsumption(
  db: AppDb,
  input: {
    organizationId: string;
    projectId: string;
    requestId: string;
    idempotencyFingerprint: string;
    walletTransactionId: string;
  },
  direction: EarnMovementDirection
): Promise<{ movement: EarnMovementRow } | null> {
  const built = await db
    .prepare(
      `SELECT id, movement_id FROM earn_wallet_transactions
        WHERE id = ? AND organization_id = ?
        FOR UPDATE`
    )
    .bind(input.walletTransactionId, input.organizationId)
    .first<{ id: string; movement_id: string | null }>();
  if (!built) {
    // The service resolves the built row before it calls in, so a miss here is
    // a broken invariant, not caller error.
    throw new Error(
      `Earn wallet submit references missing built transaction ${input.walletTransactionId}`
    );
  }

  const prior = await findVaultMovementByRequest(db, input.organizationId, input.requestId);
  if (prior) {
    assertMovementIsOwnReplay(prior, input);
    if (prior.direction !== direction) {
      throw conflict("Idempotency key already used with different request payload");
    }
    return { movement: prior };
  }

  if (built.movement_id !== null) {
    // A DIFFERENT key already consumed this build. Answering it as a replay
    // would hand one caller intent another intent's movement; a second
    // movement would be the same transaction ledgered twice.
    throw conflict("This transaction was already submitted under a different idempotency key");
  }
  return null;
}

/** Mark the built transaction consumed by the movement the caller just inserted. */
async function consumeWalletTransaction(
  db: AppDb,
  walletTransactionId: string,
  movementId: string
): Promise<void> {
  const consumed = await db
    .prepare(
      `UPDATE earn_wallet_transactions
          SET movement_id = ?, consumed_at = sdp_iso_now(), updated_at = sdp_iso_now()
        WHERE id = ? AND movement_id IS NULL
        RETURNING id`
    )
    .bind(movementId, walletTransactionId)
    .first<{ id: string }>();
  if (!consumed) {
    // Unreachable while the FOR UPDATE lock above serializes consumers; failing
    // loudly rolls the movement back rather than double-ledgering the build.
    throw new Error(
      `Earn wallet built transaction ${walletTransactionId} was consumed concurrently`
    );
  }
}

/**
 * Claim or refresh the owner-address holding: one per (org, project,
 * environment, provider, vault, owner). Tenancy comes FROM the project row
 * rather than from the input, like the custody claim below; there is no wallet
 * scope to validate because SDP holds nothing here — the owner address IS the
 * holder. A mint-identity mismatch returns nothing and answers 409.
 */
type VaultPositionClaimInput = Pick<
  CreateSignedVaultDepositIntentInput,
  | "organizationId"
  | "projectId"
  | "environment"
  | "provider"
  | "vaultAddress"
  | "shareMint"
  | "tokenMint"
  | "label"
  | "createdBy"
  | "custodyWalletId"
>;
type WalletPositionClaimInput = Omit<VaultPositionClaimInput, "custodyWalletId"> & {
  ownerAddress: string;
};

/** Metadata already authorized and verified by the signed withdrawal submit. */
export interface ClaimDiscoveredStrategyPositionInput {
  organizationId: string;
  projectId: string;
  environment: SdpEnvironment;
  provider: string;
  strategyId: string;
  strategyReference: string;
  tokenMint: string;
  shareMint: string;
  label: string;
  source: { walletId: string } | { ownerAddress: string };
  createdBy?: string | null;
}

/**
 * Claim a live holding only after verifying its signed withdrawal. The caller
 * must use the transaction that persists that withdrawal's signed movement.
 * This writes no deposit, amount, cost basis, or synthetic movement history.
 * A selector can name a holding SDP already tracks: that claim resolves as
 * position detail does, keeping its known cost basis and acquisition history.
 */
export async function claimDiscoveredStrategyPosition(
  input: ClaimDiscoveredStrategyPositionInput,
  executor: DatabaseExecutor
): Promise<EarnPositionRow> {
  const db = asTransactionalClient(executor);
  const metadata = { ...input, vaultAddress: input.strategyReference };
  const tracked = await createPostgresEarnMovementsRepository(db).getReadablePositionByInstrument({
    organizationId: input.organizationId,
    projectId: input.projectId,
    environment: input.environment,
    provider: input.provider,
    providerReference: input.strategyReference,
    tokenMint: input.tokenMint,
    shareMint: input.shareMint,
    source: input.source,
  });
  const position =
    tracked ??
    ("walletId" in input.source
      ? await claimVaultPosition(db, { ...metadata, custodyWalletId: input.source.walletId })
      : await claimWalletVaultPosition(db, {
          ...metadata,
          ownerAddress: input.source.ownerAddress,
        }));
  // Only a holding SDP did not already track starts with an unknown cost basis.
  const imported = tracked === null;
  const row = await db
    .prepare(`UPDATE earn_positions
    SET strategy_id = ?,
        cost_basis_known = cost_basis_known AND NOT ?::boolean,
        closed_at = CASE WHEN ?::boolean THEN NULL ELSE closed_at END,
        updated_at = sdp_iso_now()
    WHERE id = ? AND (strategy_id IS NULL OR strategy_id = ?)
      AND EXISTS (
        SELECT 1 FROM earn_strategies strategy
        WHERE strategy.id = ? AND strategy.environment = earn_positions.environment
          AND strategy.provider = earn_positions.provider
          AND strategy.provider_reference = earn_positions.vault_address
          AND strategy.share_mint = earn_positions.share_mint
          AND strategy.deposit_mints @> jsonb_build_array(earn_positions.token_mint)
      )
    RETURNING *`)
    .bind(input.strategyId, imported, imported, position.id, input.strategyId, input.strategyId)
    .first<EarnPositionRow>();
  if (!row) throw conflict("Position strategy identity does not match the signed withdrawal");
  return row;
}

async function claimWalletVaultPosition(
  db: AppDb,
  input: WalletPositionClaimInput
): Promise<EarnPositionRow> {
  const row = await db
    .prepare(
      `INSERT INTO earn_positions (
         id, organization_id, project_id, environment, provider, kind,
         owner_address, vault_address, share_mint, token_mint, label,
         created_by, activated_at
       )
       SELECT
         ?, project.organization_id, project.id, project.environment,
         ?, 'vault_direct', ?, ?, ?, ?, ?, ?, sdp_iso_now()
       FROM projects project
       WHERE project.id = ?
         AND project.organization_id = ?
         AND project.environment = ?
       ON CONFLICT (organization_id, project_id, environment, provider, vault_address, owner_address)
         WHERE kind = 'vault_direct' AND owner_address IS NOT NULL
       DO UPDATE SET
         updated_at = sdp_iso_now(),
         label = EXCLUDED.label,
         activated_at = COALESCE(earn_positions.activated_at, sdp_iso_now())
       WHERE earn_positions.token_mint = EXCLUDED.token_mint
         AND earn_positions.share_mint = EXCLUDED.share_mint
       RETURNING *`
    )
    .bind(
      generateEarnPositionId(),
      input.provider,
      input.ownerAddress,
      input.vaultAddress,
      input.shareMint,
      input.tokenMint,
      input.label,
      input.createdBy ?? null,
      input.projectId,
      input.organizationId,
      input.environment
    )
    .first<EarnPositionRow>();
  if (!row) {
    throw conflict("Vault position does not match project scope or asset identity");
  }
  return row;
}

async function insertWalletDepositMovement(
  db: AppDb,
  input: CreateSignedWalletDepositIntentInput,
  positionId: string
): Promise<EarnMovementRow | null> {
  const row = await db
    .prepare(
      `INSERT INTO earn_movements (
         id, organization_id, project_id, environment, provider,
         execution_model, direction, position_id, status,
         denomination, amount_requested, min_shares_out,
         owner_address, vault_address, source_address, destination_address,
         signature, signed_transaction, last_valid_block_height,
         request_id, idempotency_fingerprint, created_by, initiated_by_key_id,
         creates_share_account, share_ata_rent_funder
       ) VALUES (?, ?, ?, ?, ?, 'vault_direct', 'deposit', ?, 'requested',
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, request_id) WHERE execution_model = 'vault_direct'
       DO NOTHING
       RETURNING *`
    )
    .bind(
      generateEarnMovementId(),
      input.organizationId,
      input.projectId,
      input.environment,
      input.provider,
      positionId,
      // Mint units, never USD — the denomination IS the deposit token.
      input.tokenMint,
      input.requestedAmount,
      input.acceptedMinSharesOut ?? null,
      input.ownerAddress,
      input.vaultAddress,
      // The wallet funds the deposit; the instrument receives it.
      input.ownerAddress,
      input.vaultAddress,
      input.signature,
      input.signedTransaction,
      input.lastValidBlockHeight,
      input.requestId,
      input.idempotencyFingerprint,
      input.createdBy ?? null,
      input.initiatedByKeyId ?? null,
      // Rent attribution recorded at build time (0066/0067 convention): NULL
      // means the owner paid its own rent and the exit's refund defaults back
      // to the owner; a partner fee payer that funded the share ATA is named
      // so the exit refunds the partner, never the owner.
      ...shareAccountClaimBindings({
        createsShareAccount: input.createsShareAccount,
        shareAtaRentFunder: input.shareAtaRentFunder ?? null,
      })
    )
    .first<Record<string, unknown>>();
  return row ? mapMovementRow(row) : null;
}

async function insertWalletWithdrawalMovement(
  db: AppDb,
  input: CreateSignedWalletWithdrawalIntentInput
): Promise<EarnMovementRow | null> {
  const row = await db
    .prepare(
      `INSERT INTO earn_movements (
         id, organization_id, project_id, environment, provider,
         execution_model, direction, position_id, status,
         denomination, amount_requested,
         owner_address, vault_address, source_address, destination_address,
         signature, signed_transaction, last_valid_block_height,
         request_id, idempotency_fingerprint, created_by, initiated_by_key_id,
         creates_share_account, share_ata_rent_funder
       ) VALUES (?, ?, ?, ?, ?, 'vault_direct', 'withdrawal', ?, 'requested',
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, request_id) WHERE execution_model = 'vault_direct'
       DO NOTHING
       RETURNING *`
    )
    .bind(
      generateEarnMovementId(),
      input.organizationId,
      input.projectId,
      input.environment,
      input.provider,
      input.positionId,
      input.shareMint,
      input.requestedShares,
      input.ownerAddress,
      input.vaultAddress,
      // Money leaves the INSTRUMENT and returns to the wallet.
      input.vaultAddress,
      input.ownerAddress,
      input.signature,
      input.signedTransaction,
      input.lastValidBlockHeight,
      input.requestId,
      input.idempotencyFingerprint,
      input.createdBy ?? null,
      input.initiatedByKeyId ?? null,
      // Same build-time rent attribution rule as the deposit insert above: an
      // exit consolidation that creates the account may be partner-funded.
      ...shareAccountClaimBindings({
        createsShareAccount: input.createsShareAccount,
        shareAtaRentFunder: input.shareAtaRentFunder ?? null,
      })
    )
    .first<Record<string, unknown>>();
  return row ? mapMovementRow(row) : null;
}

async function claimVaultPosition(
  db: AppDb,
  input: VaultPositionClaimInput
): Promise<EarnPositionRow> {
  const row = await db
    .prepare(
      `INSERT INTO earn_positions (
         id, organization_id, project_id, environment, provider, kind,
         custody_wallet_id, vault_address, share_mint, token_mint, label,
         created_by, activated_at
       )
       SELECT
         ?, project.organization_id, project.id, project.environment,
         ?, 'vault_direct', wallet.id, ?, ?, ?, ?, ?, sdp_iso_now()
       FROM projects project
       INNER JOIN custody_wallets wallet
         ON wallet.id = ?
       WHERE project.id = ?
         AND project.organization_id = ?
         AND project.environment = ?
         AND wallet.organization_id = project.organization_id
         AND wallet.project_id = project.id
       ON CONFLICT (organization_id, environment, provider, vault_address, custody_wallet_id)
         WHERE kind = 'vault_direct'
       DO UPDATE SET
         updated_at = sdp_iso_now(),
         label = EXCLUDED.label,
         activated_at = COALESCE(earn_positions.activated_at, sdp_iso_now())
       WHERE earn_positions.token_mint = EXCLUDED.token_mint
         AND earn_positions.share_mint = EXCLUDED.share_mint
       RETURNING *`
    )
    .bind(
      generateEarnPositionId(),
      input.provider,
      input.vaultAddress,
      input.shareMint,
      input.tokenMint,
      input.label,
      input.createdBy ?? null,
      input.custodyWalletId,
      input.projectId,
      input.organizationId,
      input.environment
    )
    .first<EarnPositionRow>();
  if (!row) {
    throw conflict("Vault position does not match project, wallet scope, or asset identity");
  }
  return row;
}

async function insertVaultMovement(
  db: AppDb,
  input: CreateSignedVaultDepositIntentInput,
  positionId: string
): Promise<EarnMovementRow | null> {
  const row = await db
    .prepare(
      `INSERT INTO earn_movements (
         id, organization_id, project_id, environment, provider,
         execution_model, direction, position_id, status,
         denomination, amount_requested, min_shares_out,
         custody_wallet_id, vault_address, source_address, destination_address,
         signature, signed_transaction, last_valid_block_height,
         request_id, idempotency_fingerprint, created_by, initiated_by_key_id,
         creates_share_account, share_ata_rent_funder
       ) VALUES (?, ?, ?, ?, ?, 'vault_direct', 'deposit', ?, 'requested',
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (organization_id, request_id) WHERE execution_model = 'vault_direct'
       DO NOTHING
       RETURNING *`
    )
    .bind(
      generateEarnMovementId(),
      input.organizationId,
      input.projectId,
      input.environment,
      input.provider,
      positionId,
      // Mint units, never USD — the denomination IS the deposit token.
      input.tokenMint,
      input.requestedAmount,
      input.acceptedMinSharesOut ?? null,
      input.custodyWalletId,
      input.vaultAddress,
      input.sourceAddress,
      // Funds go INTO the vault, so the instrument is also the destination.
      input.vaultAddress,
      input.signature,
      input.signedTransaction,
      input.lastValidBlockHeight,
      input.requestId,
      input.idempotencyFingerprint,
      input.createdBy ?? null,
      input.initiatedByKeyId ?? null,
      ...shareAccountClaimBindings(input)
    )
    .first<Record<string, unknown>>();
  return row ? mapMovementRow(row) : null;
}

function shouldActivateVaultPosition(direction: string, cancelled: boolean): boolean {
  return direction === "deposit" || cancelled;
}

function providerSettlementPredicate(evidence: AdvanceVaultMovementInput["providerSettlement"]): {
  sql: string;
  bindings: string[];
} {
  if (evidence === undefined) return { sql: "", bindings: [] };
  return {
    sql: `AND provider_data -> 'providerSettlementHold' IS NULL
    AND signature = ? AND vault_address = ?
    AND (CASE WHEN direction = 'deposit' THEN source_address ELSE destination_address END) = ?
    AND (SELECT CASE WHEN ? = 'cancelled' OR earn_movements.direction = 'deposit' THEN p.share_mint ELSE p.token_mint END FROM earn_positions p WHERE p.id = earn_movements.position_id) = ?`,
    bindings: [
      evidence.sourceSignature,
      evidence.providerReference,
      evidence.ownerAddress,
      evidence.outcome,
      evidence.tokenMint,
    ],
  };
}

function appendProviderSettlementMetadata(
  input: AdvanceVaultMovementInput,
  assignments: string[],
  values: unknown[]
): void {
  if (input.sharesBefore !== undefined || input.receiptSlot !== undefined) {
    if (
      input.toStatus !== "finalized" ||
      (input.sharesBefore !== undefined && !isDecimalString(input.sharesBefore)) ||
      (input.receiptSlot !== undefined && !/^\d+$/.test(input.receiptSlot)) ||
      input.providerSettlement
    )
      throw new Error("Expected a finalized direct share observation");
    assignments.push(
      "provider_data = provider_data || jsonb_strip_nulls(jsonb_build_object('sharesBefore', ?::text, 'receiptSlot', ?::text))"
    );
    values.push(input.sharesBefore ?? null, input.receiptSlot ?? null);
  }
  if (input.providerSettlement !== undefined) {
    const evidence = earnProviderSettlementSchema.parse(input.providerSettlement);
    if (input.toStatus !== "finalized")
      throw new Error("Provider completion requires finalization");
    assignments.push("provider_data = jsonb_set(provider_data, '{providerSettlement}', ?::jsonb)");
    values.push(JSON.stringify(evidence));
  }
}
