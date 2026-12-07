import type { AnchorageWithdrawalIntent } from "@sdp/types/anchorage";
import type {
  CustodyConnectionCheckStatus,
  CustodyProvider,
  ProviderPolicyCheck,
} from "@sdp/types/custody";
import type { Address, Transaction } from "@solana/kit";
import type { Proposal, SignResult, Transfer } from "#/outcome";

/** One request in a provider's own vocabulary. It carries no auth and no host: the sender adds both. */
export interface ProviderRequest {
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
  idempotencyKey?: string;
}

/** Any HTTP answer, whatever its status. The handler that sent the request reads it. */
export interface ProviderResponse {
  status: number;
  body: unknown;
}

/**
 * Carries a request to a provider and returns its answer. Supplied by the application, which
 * owns auth and transport. A sender stops when `signal` aborts and throws when no answer arrived.
 */
export type Sender = (request: ProviderRequest, signal: AbortSignal) => Promise<ProviderResponse>;

/** What a handler sends through: the sender, already bound to the call's deadline. */
export type Send = (request: ProviderRequest) => Promise<ProviderResponse>;

/** The wallet as SDP recorded it: the provider's id for it and the address on the wallet row. */
export interface WalletRef {
  walletId: string;
  address: Address;
}

export interface SignRequest {
  wallet: WalletRef;
  transaction: Transaction;
}

export interface CreateProposalRequest extends SignRequest {
  /** SDP's own id for the proposal, sent so an unanswered create can be found again. */
  externalId: string;
}

export interface CreateTransferRequest {
  /** SDP's own id for the transfer, sent so an unanswered create can be found again. */
  externalId: string;
  wallet: WalletRef;
  /** The provider's id for the asset to move. */
  assetId: string;
  destinationAddress: string;
  /** A decimal amount of the asset. */
  amount: string;
  note: string;
  anchorage?: AnchorageWithdrawalIntent;
}

/** What a transfer was created for: an answer about any other request is not a verdict. */
export interface TransferExpectation {
  wallet: WalletRef;
  assetId: string;
  anchorage?: AnchorageWithdrawalIntent;
}

/** A Custody Proposal as the provider names it, with no verdict and never a signature. */
export interface ProposalStatus {
  providerId: string;
  providerStatus: string;
}

export interface ProposalRef {
  by: "provider_id" | "external_id";
  id: string;
}

export interface CreateWalletRequest {
  /** SDP's own id for the wallet, sent so an unanswered create can be found again. */
  externalId?: string;
  idempotencyKey?: string;
}

/**
 * A wallet as the provider answered for it, before SDP checks it is the wallet it asked for. A
 * field the answer left out is absent.
 */
export interface WalletRecord {
  walletId?: string;
  address?: string;
  externalId?: string;
  chain?: string;
  archived: boolean;
}

/** Whether the provider accepted a credential, refused it, or gave no verdict. */
export type CredentialCheck = Exclude<CustodyConnectionCheckStatus, "running">;

export interface CreateVaultRequest {
  name: string;
  customerRefId: string;
  idempotencyKey?: string;
}

export interface AddVaultAssetRequest {
  vaultId: string;
  assetId: string;
  idempotencyKey?: string;
}

/**
 * The addresses a vault lists for one asset: none yet, or the first one listed, null when that
 * entry is not a Solana address.
 */
export type VaultAddresses = { listed: false } | { listed: true; first: Address | null };

export interface CustodyVault {
  id: string;
  name: string;
  hasSolanaWallet: boolean;
}

/**
 * One custody provider: stateless functions that build requests and read answers in that
 * provider's vocabulary. A provider that cannot do something has no handler for it.
 */
export interface CustodyProviderDefinition {
  id: CustodyProvider;
  /**
   * The prefix SDP stores before the provider's own wallet id, or null for none. Handlers receive
   * the provider's id with it removed.
   */
  walletIdPrefix: string | null;
  getWallet(send: Send, walletId: string): Promise<{ address: Address }>;
  /** Direct Signing. */
  sign?(send: Send, request: SignRequest): Promise<SignResult>;
  /** Custody Proposal, sign-only. */
  proposal?: {
    create(send: Send, request: CreateProposalRequest): Promise<Proposal>;
    /**
     * Null when the provider holds no proposal under that reference. `wallet` is the wallet the
     * proposal was created for: an answer about any other request is not a verdict.
     */
    read(send: Send, ref: ProposalRef, wallet: WalletRef): Promise<Proposal | null>;
    /**
     * The proposal's id and status in the provider's own words, for a caller that only records
     * them. Null when the provider holds none; an answer about another request throws.
     */
    status(send: Send, ref: ProposalRef, wallet: WalletRef): Promise<ProposalStatus | null>;
    /** Whether the provider took the cancellation request. That is not proof the proposal is cancelled. */
    cancel(send: Send, providerId: string): Promise<boolean>;
  };
  /** A transfer the provider builds, signs and broadcasts itself. */
  transfer?: {
    create(send: Send, request: CreateTransferRequest): Promise<Transfer>;
    /** Null when the provider holds no transfer under that reference. */
    read(send: Send, ref: ProposalRef, expected: TransferExpectation): Promise<Transfer | null>;
    /** Whether the provider took the cancellation request. That is not proof the transfer is cancelled. */
    cancel(send: Send, providerId: string): Promise<boolean>;
  };
  /** Wallets SDP creates under the provider account and finds again. */
  wallets?: {
    create(send: Send, request: CreateWalletRequest): Promise<WalletRecord>;
    /** Null when the provider holds no wallet under that external id. */
    find(send: Send, externalId: string): Promise<WalletRecord | null>;
  };
  /** Vault accounts, each holding one wallet per asset. */
  vaults?: {
    /** The new vault's id. An answer that names none throws: the vault may still exist. */
    create(send: Send, request: CreateVaultRequest): Promise<string>;
    /** A vault that already holds the asset's wallet is not an error. */
    addAsset(send: Send, request: AddVaultAssetRequest): Promise<void>;
    addresses(send: Send, vaultId: string, assetId: string): Promise<VaultAddresses>;
    /** Throws when the answer is about another vault. */
    read(send: Send, vaultId: string, assetId: string): Promise<CustodyVault>;
  };
  /** Checks the credential the sender authenticates with, with one read that moves nothing. */
  credential?: {
    check(send: Send): Promise<CredentialCheck>;
  };
  /** Whether the provider holds a policy over the wallet. */
  policy?: {
    read(send: Send, walletId: string): Promise<Pick<ProviderPolicyCheck, "status" | "reason">>;
  };
}
