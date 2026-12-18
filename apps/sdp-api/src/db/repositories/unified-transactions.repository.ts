import type { RampProviderId } from "@sdp/types/provider-access";
import type {
  PaymentTransactionKind,
  UnifiedTransaction,
  UnifiedTransactionModule,
  UnifiedTransactionStatus,
  UnifiedTransactionsTokenTotal,
} from "@sdp/types/unified-transactions";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import type { DatabaseClient as RepositoryDbClient } from "@/db/client";

/** Which rows of the ledger a read covers: what the caller may see, narrowed by its filters. */
export interface UnifiedTransactionsFilterInput {
  organizationId: string;
  projectId: string | null;
  modules: readonly UnifiedTransactionModule[];
  /**
   * The kinds of Payments row listed when `modules` includes payments; never
   * empty then (the caller drops payments instead).
   */
  paymentKinds: readonly PaymentTransactionKind[];
  /** Ramp providers the release channel leaves out: their Payments rows are not listed. */
  excludedRampProviders: readonly RampProviderId[];
  module?: UnifiedTransactionModule;
  kind?: string;
  status?: UnifiedTransactionStatus;
  custodyWalletId?: string;
  counterpartyId?: string;
  token?: string;
  createdAtFrom?: string;
  createdAtTo?: string;
}

export interface ListUnifiedTransactionsInput extends UnifiedTransactionsFilterInput {
  search?: string;
  cursor?: string;
  limit: number;
}

export interface SummarizeUnifiedTransactionsInput extends UnifiedTransactionsFilterInput {
  createdAtFrom: string;
  /** The deployment's cluster: a well-known token stored by name counts under its mint here. */
  cluster: SolanaCluster;
}

interface UnifiedTransactionsSummary {
  totals: UnifiedTransactionsTokenTotal[];
  transactionCount: number;
  withoutAmountCount: number;
}

interface ListUnifiedTransactionsResult {
  rows: UnifiedTransaction[];
  nextCursor: string | null;
}

export interface UnifiedTransactionsRepository {
  list(input: ListUnifiedTransactionsInput): Promise<ListUnifiedTransactionsResult>;
  /** Totals per token over the rows the filters cover, summed exactly in the database. */
  summarize(input: SummarizeUnifiedTransactionsInput): Promise<UnifiedTransactionsSummary>;
}

export type UnifiedTransactionsRepositoryDb = RepositoryDbClient;
