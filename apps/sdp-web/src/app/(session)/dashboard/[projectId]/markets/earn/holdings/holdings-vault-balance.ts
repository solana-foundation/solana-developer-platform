import type { EarnVaultPosition } from "@sdp/types/earn";
import type { EarnPendingExit } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-pending-exit";
import {
  earnVaultHoldingValue,
  earnVaultWalletValue,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-vault-holding";

type VaultMovementKind = "deposit" | "withdrawal";

export interface VaultPositionsRead {
  startedAt: number;
  landedAt: number;
  afterMovementIds?: readonly string[];
  positions: readonly (Pick<
    EarnVaultPosition,
    "id" | "shares" | "tokenValue" | "parIntermediate"
  > & { pendingExit?: EarnPendingExit | null })[];
}

export interface VaultMovementBalanceState {
  observedOrder: number;
  submittedAt?: number;
  /** Retained from the intent even before a newly created position is listed. */
  custodyWalletId?: string;
  committedObservedAt?: number;
}

export type TrackedVaultMovement = VaultMovementBalanceState & {
  movementId: string;
  positionId: string;
  status: string;
};

export interface VaultActivity<Movement extends TrackedVaultMovement = TrackedVaultMovement> {
  kind: VaultMovementKind;
  movement: Movement;
}

export function isCommittedVaultMovement(movement: Pick<TrackedVaultMovement, "status">): boolean {
  return movement.status === "confirmed" || movement.status === "finalized";
}

export function hasUnconfirmedVaultMovement(
  activities: readonly VaultActivity[],
  positionId?: string
): boolean {
  return activities.some(
    ({ movement }) =>
      (positionId === undefined || movement.positionId === positionId) &&
      ["pending", "requested", "submitted"].includes(movement.status)
  );
}

export function observeVaultMovementCommit<Movement extends TrackedVaultMovement>(
  movement: Movement,
  now = Date.now()
): Movement {
  if (movement.committedObservedAt !== undefined || !isCommittedVaultMovement(movement))
    return movement;
  return { ...movement, committedObservedAt: now };
}

/** Read again after confirmation, including recovery and provider-order activity. */
export function pendingVaultBalanceReads<Activity extends VaultActivity>(
  activities: readonly Activity[],
  read: VaultPositionsRead | undefined,
  positionId?: string
): Activity[] {
  const acknowledgedMovements = new Set(read?.afterMovementIds);
  const unreadablePositions = new Set(
    read?.positions
      .filter((position) => earnVaultWalletValue(position) === undefined)
      .map(({ id }) => id)
  );
  return activities.filter(
    ({ movement }) =>
      (positionId === undefined || movement.positionId === positionId) &&
      isCommittedVaultMovement(movement) &&
      movement.committedObservedAt !== undefined &&
      (!acknowledgedMovements.has(movement.movementId) ||
        unreadablePositions.has(movement.positionId))
  );
}

/**
 * What one position's row shows: its whole value, or what its wallet still has while a pending
 * withdrawal's amount is unknown, which the row's status says. Undefined only when unread.
 */
function rowValue(position: VaultPositionsRead["positions"][number]): string | undefined {
  return earnVaultHoldingValue(position) ?? earnVaultWalletValue(position);
}

/**
 * Status can finish at confirmation. Amounts always come from a live provider
 * read whose RPC contexts meet the confirmed movements' slots. Request timing
 * and a changed share count are not freshness proofs. The provider's observed
 * value is displayed without requested-amount arithmetic. Unaffected holdings
 * retain a clearly labelled last verified value through a failed refresh.
 */
export function displayedVaultBalance(
  reads: readonly VaultPositionsRead[],
  positionId: string,
  activities: readonly VaultActivity[],
  readError?: unknown
): { value: string | undefined; syncing: boolean; lastVerifiedAt?: number } {
  if (hasUnconfirmedVaultMovement(activities, positionId))
    return { value: undefined, syncing: true };
  const latest = reads[reads.length - 1];
  const syncing = pendingVaultBalanceReads(activities, latest, positionId).length > 0;
  if (latest === undefined) return { value: undefined, syncing };
  const position = latest.positions.find((candidate) => candidate.id === positionId);
  const value = position ? rowValue(position) : "0";
  if (value !== undefined && !readError && !syncing) return { value, syncing: false };
  for (let index = reads.length - 1; index >= 0; index -= 1) {
    const read = reads[index];
    const previous = read?.positions.find((candidate) => candidate.id === positionId);
    const previousValue = previous ? rowValue(previous) : undefined;
    if (
      previousValue !== undefined &&
      pendingVaultBalanceReads(activities, read, positionId).length === 0
    ) {
      return { value: previousValue, syncing: false, lastVerifiedAt: read?.landedAt };
    }
  }
  return { value: undefined, syncing };
}
