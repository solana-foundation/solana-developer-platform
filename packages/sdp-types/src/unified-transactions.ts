import { z } from "zod";
import { DVP_TRADE_STATUSES } from "./dvp";
import { EARN_MOVEMENT_STATUSES } from "./earn";
import { PAYMENT_TRANSFER_STATUSES } from "./payments";
import type { SdpModule } from "./release-channels";
import { TOKEN_TRANSACTION_STATUSES, TOKEN_TRANSACTION_TYPES } from "./tokens";

/** Whose assets move. Dashboard defaults to organization, ledger API to all. */
export const ACTIVITY_SCOPES = ["organization", "customers", "all"] as const;
export type ActivityScope = (typeof ACTIVITY_SCOPES)[number];

export const UNIFIED_TRANSACTION_MODULES = ["payments", "earn", "dvp", "issuance"] as const;
export type UnifiedTransactionModule = (typeof UNIFIED_TRANSACTION_MODULES)[number];

/** The product module that owns each transaction module, for release-channel checks. */
export const UNIFIED_TRANSACTION_SDP_MODULES = {
  payments: "payments",
  earn: "earn",
  dvp: "dvp",
  issuance: "issuance",
} as const satisfies Record<UnifiedTransactionModule, SdpModule>;

export const UNIFIED_TRANSACTION_STATUSES = ["pending", "succeeded", "failed", "canceled"] as const;
export type UnifiedTransactionStatus = (typeof UNIFIED_TRANSACTION_STATUSES)[number];

export interface UnifiedTransactionModuleContract {
  kinds: readonly string[];
  moduleStatuses: readonly string[];
  status: Record<string, UnifiedTransactionStatus>;
}

export const EARN_TRANSACTION_MODULE_STATUSES = [
  ...new Set([...EARN_MOVEMENT_STATUSES.custodial, ...EARN_MOVEMENT_STATUSES.vault_direct]),
];

export const UNIFIED_TRANSACTION_MODULE_CONTRACTS = {
  payments: {
    kinds: [
      "pay",
      "confidential_pay",
      "batch_pay",
      "recurring_pay",
      "deposit",
      "request_deposit",
      "external_send",
      "internal_transfer",
      "onramp",
      "offramp",
    ],
    moduleStatuses: PAYMENT_TRANSFER_STATUSES,
    status: {
      pending: "pending",
      processing: "pending",
      awaiting_payment: "pending",
      settling: "pending",
      confirmed: "succeeded",
      finalized: "succeeded",
      completed: "succeeded",
      failed: "failed",
      canceled: "canceled",
      expired: "canceled",
    } as const satisfies Record<
      (typeof PAYMENT_TRANSFER_STATUSES)[number],
      UnifiedTransactionStatus
    >,
  },
  earn: {
    kinds: ["deposit", "withdraw"],
    moduleStatuses: EARN_TRANSACTION_MODULE_STATUSES,
    status: {
      requested: "pending",
      processing: "pending",
      pending_approval: "pending",
      submitted: "pending",
      confirmed: "succeeded",
      finalized: "succeeded",
      completed: "succeeded",
      partially_completed: "succeeded",
      failed: "failed",
      cancelled: "canceled",
    } as const satisfies Record<
      (typeof EARN_TRANSACTION_MODULE_STATUSES)[number],
      UnifiedTransactionStatus
    >,
  },
  dvp: {
    kinds: ["fund", "close"],
    moduleStatuses: DVP_TRADE_STATUSES,
    status: {
      creating: "pending",
      created: "pending",
      partially_funded: "pending",
      funded: "pending",
      closed_unknown: "pending",
      settled: "succeeded",
      create_failed: "failed",
      cancelled: "canceled",
      rejected: "canceled",
      expired: "canceled",
    } as const satisfies Record<(typeof DVP_TRADE_STATUSES)[number], UnifiedTransactionStatus>,
  },
  issuance: {
    kinds: TOKEN_TRANSACTION_TYPES,
    moduleStatuses: TOKEN_TRANSACTION_STATUSES,
    status: {
      pending: "pending",
      processing: "pending",
      confirmed: "succeeded",
      finalized: "succeeded",
      failed: "failed",
    } as const satisfies Record<
      (typeof TOKEN_TRANSACTION_STATUSES)[number],
      UnifiedTransactionStatus
    >,
  },
} as const satisfies {
  [M in UnifiedTransactionModule]: UnifiedTransactionModuleContract;
};

type UnifiedTransactionContracts = typeof UNIFIED_TRANSACTION_MODULE_CONTRACTS;

export const PAYMENT_TRANSACTION_KINDS = UNIFIED_TRANSACTION_MODULE_CONTRACTS.payments.kinds;
export type PaymentTransactionKind = (typeof PAYMENT_TRANSACTION_KINDS)[number];

/** The payment kinds a deposit is listed as: money that reached a project wallet (ADR 0015). */
export const PAYMENT_DEPOSIT_KINDS = [
  "deposit",
  "request_deposit",
] as const satisfies readonly PaymentTransactionKind[];

/**
 * The payment kinds the deposit sync records from chain history, signed outside SDP: deposits,
 * sends to addresses outside the project, and moves between the project's own wallets (ADR 0015).
 * A request deposit is settled by the request's own scan.
 */
export const PAYMENT_SYNCED_KINDS = [
  "deposit",
  "external_send",
  "internal_transfer",
] as const satisfies readonly PaymentTransactionKind[];

/**
 * The payment kinds a summary leaves out unless its `kind` filter names one: a send signed
 * outside SDP is not SDP activity, and a move between the project's own wallets is not volume.
 */
export const PAYMENT_UNCOUNTED_KINDS = [
  "external_send",
  "internal_transfer",
] as const satisfies readonly PaymentTransactionKind[];

export type UnifiedTransactionKind<Module extends UnifiedTransactionModule> =
  UnifiedTransactionContracts[Module]["kinds"][number];

export type UnifiedTransactionModuleStatus<Module extends UnifiedTransactionModule> =
  UnifiedTransactionContracts[Module]["moduleStatuses"][number];

/** Scoped dashboard display data. It never changes custody identity or grants. */
export const activityWalletSchema = z.object({
  address: z.string().min(1),
  externalId: z.string().optional(),
});
export type ActivityWallet = z.infer<typeof activityWalletSchema>;

interface UnifiedTransactionCommon {
  activityWallet?: ActivityWallet;
  /** Retained Earn position title on the dashboard's Customers activity list. */
  strategyName?: string;
  id: string;
  moduleId: string;
  status: UnifiedTransactionStatus;
  organizationId: string;
  projectId: string | null;
  custodyWalletId: string | null;
  /** The custody wallet's user-set label; null when the wallet is unlabeled or the row has no wallet. */
  custodyWalletLabel: string | null;
  /** For an Earn withdrawal this is the deposit-token mint once the payout was observed at settlement, else the share mint. */
  token: string | null;
  /** Exact decimal string in token units, or null when the source cannot resolve token decimals. */
  amount: string | null;
  counterpartyId: string | null;
  signature: string | null;
  createdAt: string;
}

export type UnifiedTransaction = {
  [Module in UnifiedTransactionModule]: UnifiedTransactionCommon & {
    module: Module;
    kind: UnifiedTransactionKind<Module>;
    moduleStatus: UnifiedTransactionModuleStatus<Module>;
  };
}[UnifiedTransactionModule];

/**
 * How fresh the deposits in a transactions list are. `updating`: a listed wallet has not been read
 * for deposits in the last two minutes, or is part way through a read, so a deposit can still
 * appear; read the first page again later.
 */
export const DEPOSIT_SYNC_STATUSES = ["current", "updating"] as const;
export type DepositSyncStatus = (typeof DEPOSIT_SYNC_STATUSES)[number];

/** Whether a read's deposits are still being recorded: a deposit can still appear in it. */
export function isDepositSyncUpdating(
  depositSync: { status: DepositSyncStatus } | null | undefined
): boolean {
  return depositSync?.status === "updating";
}

/**
 * Where an address's deposit sync stands (ADR 0015): `unread` until its first full read finishes
 * (however many passes it takes), `reading` while a later interval is part read, `read` once the
 * last sync read every interval through.
 */
export const WALLET_DEPOSIT_SYNC_STATUSES = ["unread", "reading", "read"] as const;
export type WalletDepositSyncStatus = (typeof WALLET_DEPOSIT_SYNC_STATUSES)[number];

/**
 * Each status and the statuses it is entered from. A row starts `unread` and stays so through a
 * first read stopped part way; a chain change reopens a `read` address as `reading`.
 */
export const WALLET_DEPOSIT_SYNC_TRANSITIONS = {
  unread: ["unread"],
  reading: ["reading", "read"],
  read: ["unread", "reading", "read"],
} as const satisfies Record<WalletDepositSyncStatus, readonly WalletDepositSyncStatus[]>;

/** A wallet in these statuses still has history to read, so its deposits are not current. */
export const WALLET_DEPOSIT_SYNC_UNFINISHED_STATUSES = [
  "unread",
  "reading",
] as const satisfies readonly WalletDepositSyncStatus[];

/**
 * Whether a token account a deposit scan follows is among its owner's open accounts. A `closed`
 * one is still read until a read finishes a minute after it closed, then dropped.
 */
export const DEPOSIT_SCAN_ACCOUNT_STATUSES = ["open", "closed"] as const;
export type DepositScanAccountStatus = (typeof DEPOSIT_SCAN_ACCOUNT_STATUSES)[number];

export interface UnifiedTransactionsDepositSync {
  status: DepositSyncStatus;
  /** When the least recently read wallet was last read; null until every wallet has been. */
  syncedAt: string | null;
}

export interface UnifiedTransactionsListResponse {
  transactions: UnifiedTransaction[];
  nextCursor: string | null;
  /** Present when the list can include deposits: a project caller who may read them, with no filter leaving them out. */
  depositSync?: UnifiedTransactionsDepositSync;
}

/** What the transactions a summary counts moved in one token, summed exactly. */
export interface UnifiedTransactionsTokenTotal {
  token: string;
  /** A decimal string in the token's units. */
  amount: string;
  transactionCount: number;
}

export interface UnifiedTransactionsSummaryResponse {
  /** Per token, the transactions with a disclosed amount; tokens never add to each other. */
  totals: UnifiedTransactionsTokenTotal[];
  /** Every transaction counted, with or without a disclosed amount. */
  transactionCount: number;
  /** Counted transactions with no amount to add, such as a confidential payment. */
  withoutAmountCount: number;
  depositSync?: UnifiedTransactionsDepositSync;
}
