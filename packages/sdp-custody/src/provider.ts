import type {
  CustodyConnectionCheckStatus,
  CustodyProvider,
  ProviderPolicyCheck,
} from "@sdp/types/custody";
import {
  type Address,
  isAddress,
  type Transaction,
  type TransactionMessage,
  type TransactionMessageWithFeePayer,
  type TransactionMessageWithLifetime,
} from "@solana/kit";
import { z } from "zod";
import type {
  AsyncTransaction,
  CustodySignOnlyPhase,
  ProposalAnswer,
  SignResult,
  Transfer,
} from "#/outcome";

/** One request in a provider's own vocabulary. It carries no auth and no host: the sender adds both. */
export interface ProviderRequest {
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
  idempotencyKey?: string;
  /** The largest answer this request may read; unset keeps the sender's 256 KiB cap. */
  maxResponseBytes?: number;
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
  privyOwnerId?: string;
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
}

/** What a transfer was created for: an answer about any other request is not a verdict. */
export interface TransferExpectation {
  destinationAddress?: string;
  amount?: string;
  providerId?: string;
  wallet: WalletRef;
  assetId: string;
}

/** A Custody Proposal as the provider names it, with SDP's phase for it and never a signature. */
export interface ProposalStatus {
  providerId: string;
  phase: CustodySignOnlyPhase;
  providerStatus: string;
}

/** The provider's asset for a token, and the decimals its amounts are written in. */
export interface TransferAsset {
  assetId: string;
  decimals: number;
}

/**
 * The provider account a proposing wallet acts from, as SDP binds it when a proposal is prepared.
 * The application stores it without reading it; only the provider's definition parses and
 * compares it.
 */
export interface ProviderAccount<Account> {
  schema: z.ZodType<Account>;
  /** The account behind a wallet id as SDP stores it, or null for an id that names none. */
  fromWallet(walletId: string): Account | null;
  /** Whether the live account is exactly the one a proposal was bound to. */
  matches(bound: Account, live: Account): boolean;
}

/** Whether the provider would already accept a destination for an asset. */
export type DestinationState = "approved" | "pending" | "not_whitelisted";

export interface ProposalRef {
  by: "provider_id" | "external_id";
  id: string;
}

export interface AsyncTransactionRef extends ProposalRef {
  providerId?: string | null;
  unsignedTransaction?: string;
}

export interface CreateWalletRequest {
  privyOwnerId?: string;
  organizationId: string;
  projectId: string;
  /** Sent as the provider's idempotency key where it takes one. */
  idempotencyKey: string | null;
  /** Lets a retry find the wallet a lost answer created (Privy external_id). */
  externalId: string | null;
  /** The name the provider shows for the account it creates (Fireblocks vault name). */
  displayName: string;
  /** The caller's label for the wallet, for providers that name each wallet (DFNS, IBM Digital Asset Haven, Utila). */
  label: string | null;
}

/** Whether the provider accepted a credential, refused it, or gave no verdict. */
export type CredentialCheck = Exclude<CustodyConnectionCheckStatus, "running">;

export interface CustodyVault {
  id: string;
  name: string;
  hasSolanaWallet: boolean;
}

const feePayerSchema: z.ZodType<Address, string> = z.string().refine(isAddress);

/** Only a match permits automatic accounting. A review can acknowledge differences
 * in how the provider submitted the same instructions, never a change of authority. */
export const asyncExecutionComparisonSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("matched") }),
  z
    .strictObject({
      kind: z.literal("envelope_mismatch"),
      feePayer: feePayerSchema.nullable(),
      lifetime: z.literal("blockhash").nullable(),
    })
    .refine(({ feePayer, lifetime }) => feePayer !== null || lifetime !== null, {
      message: "An envelope mismatch must identify a changed fee payer or lifetime.",
    }),
  z.strictObject({
    kind: z.literal("instruction_mismatch"),
    hasRequestedInstruction: z.boolean(),
  }),
]);

export type AsyncExecutionComparison = z.infer<typeof asyncExecutionComparisonSchema>;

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
  /** The account a proposing provider binds each proposal to. */
  account?: ProviderAccount<unknown>;
  /** Direct Signing. */
  sign?(send: Send, request: SignRequest): Promise<SignResult>;
  /** Custody Proposal, sign-only. */
  proposal?: {
    create(send: Send, request: CreateProposalRequest): Promise<ProposalAnswer>;
    /**
     * Null when the provider holds no proposal under that reference. `wallet` is the wallet the
     * proposal was created for: an answer about any other request throws.
     */
    read(send: Send, ref: ProposalRef, wallet: WalletRef): Promise<ProposalAnswer | null>;
    /** Whether the provider took the cancellation request. That is not proof the proposal is cancelled. */
    cancel(send: Send, providerId: string): Promise<boolean>;
  };
  /** An unsigned program call the provider finalizes, signs and broadcasts itself. */
  asyncTransaction?: {
    /** Bytes reserved for provider-added instructions, accounts and signatures before signing. */
    additionalTransactionBytes: number;
    /** Checks the provider's permitted message transformations against the finalized chain receipt. */
    verifyExecution(
      requested: TransactionMessage &
        TransactionMessageWithFeePayer &
        TransactionMessageWithLifetime,
      executed: TransactionMessage & TransactionMessageWithFeePayer & TransactionMessageWithLifetime
    ): AsyncExecutionComparison;
    create(send: Send, request: CreateProposalRequest): Promise<AsyncTransaction>;
    read(send: Send, ref: AsyncTransactionRef, wallet: WalletRef): Promise<AsyncTransaction | null>;
    cancel(send: Send, providerId: string): Promise<boolean>;
  };
  /** A transfer the provider builds, signs and broadcasts itself. */
  transfer?: {
    create(send: Send, request: CreateTransferRequest): Promise<Transfer>;
    /** Null when the provider holds no transfer under that reference. */
    read(send: Send, ref: ProposalRef, expected: TransferExpectation): Promise<Transfer | null>;
    /** Whether the provider took the cancellation request. That is not proof the transfer is cancelled. */
    cancel(send: Send, providerId: string): Promise<boolean>;
    /**
     * The provider's asset for a mint on the current cluster (`null` is the native token), or
     * null when the provider supports no asset, or more than one, under that mint.
     */
    asset(send: Send, token: { mint: Address | null }): Promise<TransferAsset | null>;
    /** Whether the provider would already accept this destination for this asset. Moves nothing. */
    destination(
      send: Send,
      destination: { assetId: string; address: string }
    ): Promise<DestinationState>;
  };
  /** A new wallet under the provider account. The wallet id is the provider's own. */
  createWallet?(
    send: Send,
    request: CreateWalletRequest
  ): Promise<CreatedWallet & { address: Address }>;
  /** Vault accounts, each holding one wallet per asset. */
  vaults?: {
    /** Throws when the answer is about another vault. */
    read(send: Send, vaultId: string, nativeAsset: string): Promise<CustodyVault>;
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

/** A wallet the provider created, under the id SDP stores for it. */
export interface CreatedWallet {
  /** Policy attachment reported in the creation answer, never a signing authorization. */
  providerPolicy?: ProviderPolicyCheck;
  walletId: string;
  address: string;
}
