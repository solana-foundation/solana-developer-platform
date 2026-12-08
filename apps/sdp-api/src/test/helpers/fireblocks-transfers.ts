import type { CustodyProposalState } from "@sdp/types/custody-proposals";
import type { PaymentTransferStatus } from "@sdp/types/payments";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import type { Address } from "@solana/kit";
import type { DatabaseExecutor } from "@/db/client";
import { STATE_COLUMNS, stateValues } from "@/db/repositories/custody-proposal-lifecycle";
import type { CustodyProposalRow } from "@/db/repositories/custody-proposals.repository";
import { createPostgresCustodyProposalsRepository } from "@/db/repositories/custody-proposals.repository.postgres";
import type { PaymentTransferRow } from "@/db/repositories/payments.repository";
import { createPostgresPaymentsRepository } from "@/db/repositories/payments.repository.postgres";
import type { MoneyPrincipal } from "@/lib/money-principal";
import { createTenantScope } from "@/lib/tenant-scope";
import type {
  ProposalAccess,
  TransferProposalIntent,
} from "@/services/custody/signing/admitted-transfer-proposer";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { seedUnreadByokWallet, type TestByokAccount } from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { required } from "@/test/helpers/required";

/** The Fireblocks account a seeded transfer names in its intent. */
export const TEST_FIREBLOCKS_INTENT = {
  connectionId: "cconn_test_fireblocks",
  accountFingerprint: "sha256:test_fireblocks",
  vaultAccountId: "0",
  assetId: "SOL_TEST",
} as const satisfies TransferProposalIntent;

/** The account a seeded Fireblocks Connection is bound to: the intent's vault. */
const TEST_FIREBLOCKS_ACCOUNT = {
  provider: "fireblocks",
  vaultAccountId: TEST_FIREBLOCKS_INTENT.vaultAccountId,
  credentialFingerprint: "sha256:test_fireblocks_api_user",
} as const satisfies TestByokAccount;

/** The binding a seeded transfer's custody proposal carries. */
export const TEST_FIREBLOCKS_BINDING = {
  ...TEST_FIREBLOCKS_INTENT,
  version: 1,
  provider: "fireblocks",
} as const;

/** What a Connection's live Fireblocks access names; unnamed fields match `TEST_FIREBLOCKS_INTENT`. */
export interface FireblocksProposalAccessSeed {
  publicKey: Address;
  vaultAccountId?: string;
  connectionId?: string;
  accountFingerprint?: string;
  /** The secret version the Connection's requests name to Safe Proxy. */
  credentialRef?: string;
  credentialVersion?: number;
}

/** A Connection's live access to one Fireblocks vault wallet, as the custody runtime resolves it. */
export function fireblocksProposalAccess(seed: FireblocksProposalAccessSeed): ProposalAccess {
  const access = {
    connectionId: TEST_FIREBLOCKS_INTENT.connectionId,
    accountFingerprint: TEST_FIREBLOCKS_INTENT.accountFingerprint,
    vaultAccountId: TEST_FIREBLOCKS_INTENT.vaultAccountId,
    credentialRef: "projects/sdp-test/secrets/pcred_test_fireblocks/versions/1",
    credentialVersion: 1,
    ...seed,
  };
  return {
    route: {
      env,
      provider: "fireblocks",
      credential: { mode: "byok", ref: access.credentialRef },
    },
    providerCredentialId: "pcred_test_fireblocks",
    credentialVersion: access.credentialVersion,
    wallet: { walletId: `fb_${access.vaultAccountId}`, address: access.publicKey },
    account: { vaultAccountId: access.vaultAccountId },
    publicKey: access.publicKey,
    connectionId: access.connectionId,
    accountFingerprint: access.accountFingerprint,
  };
}

export interface FireblocksTransferSeed {
  id: string;
  organizationId: string;
  projectId: string;
  /** An existing wallet of the project. */
  custodyWalletId: string;
  principal?: MoneyPrincipal | null;
  /** The audit identity, which is never the transfer's authority. */
  initiatedByKeyId?: string | null;
  status?: PaymentTransferStatus;
  providerData?: Record<string, unknown>;
  /** Omitted, the proposal keeps the state it was created in. */
  state?: CustodyProposalState;
  /** Backdates the transfer and its proposal together. */
  createdAt?: string;
}

/**
 * Seed a Fireblocks transfer the way the transfer route writes one: the transfer and its custody
 * proposal in one statement, then the proposal moved to `seed.state`. The transfer's provider
 * reference is the state's provider transaction id, as the proposal ledger projects it.
 * @param db - Executor the writes run on.
 * @param seed - The transfer's tenant, wallet, and the columns the suite names.
 * @returns The transfer and its proposal, read back.
 */
export async function seedFireblocksTransfer(
  db: DatabaseExecutor,
  seed: FireblocksTransferSeed
): Promise<{ transfer: PaymentTransferRow; proposal: CustodyProposalRow }> {
  const payments = createPostgresPaymentsRepository(
    db,
    createTenantScope({ organizationId: seed.organizationId, projectId: seed.projectId })
  );
  required(
    await payments.createTransfer({
      id: seed.id,
      organizationId: seed.organizationId,
      projectId: seed.projectId,
      custodyWalletId: seed.custodyWalletId,
      walletId: `fb_${TEST_FIREBLOCKS_INTENT.vaultAccountId}`,
      counterpartyId: null,
      sourceAddress: TEST_SOLANA_ADDRESSES.wallet1,
      destinationAddress: TEST_SOLANA_ADDRESSES.wallet2,
      token: WELL_KNOWN_TOKENS.SOL.symbol,
      amount: "1",
      memo: null,
      type: "transfer",
      direction: "outbound",
      status: seed.status ?? "processing",
      provider: null,
      providerReference: seed.state?.providerTransactionId ?? null,
      deliveryMode: null,
      fiatCurrency: null,
      fiatAmount: null,
      providerData: seed.providerData ?? {},
      serializedTx: null,
      signature: null,
      slot: null,
      initiatedByKeyId: seed.initiatedByKeyId ?? null,
      initiatedByPrincipal: seed.principal ?? null,
      custodyProposal: { provider: "fireblocks", binding: TEST_FIREBLOCKS_BINDING },
    })
  );
  if (seed.createdAt !== undefined) {
    await db.execute("UPDATE payment_transfers SET created_at = ?, updated_at = ? WHERE id = ?", [
      seed.createdAt,
      seed.createdAt,
      seed.id,
    ]);
    await db.execute(
      `UPDATE custody_proposals SET created_at = ?, updated_at = ?, next_check_at = ?
        WHERE payment_transfer_id = ?`,
      [seed.createdAt, seed.createdAt, seed.createdAt, seed.id]
    );
  }
  if (seed.state !== undefined) {
    await db.execute(
      `UPDATE custody_proposals SET ${STATE_COLUMNS.map((column) => `${column} = ?`).join(", ")}
        WHERE payment_transfer_id = ?`,
      [...stateValues(seed.state), seed.id]
    );
  }
  const identity = {
    transferId: seed.id,
    organizationId: seed.organizationId,
    projectId: seed.projectId,
  };
  return {
    transfer: required(await payments.getTransferById(identity)),
    proposal: required(await createPostgresCustodyProposalsRepository(db).getForTransfer(identity)),
  };
}

/**
 * Seed an active Fireblocks wallet in any project, owned by a connection over a stored
 * credential nothing reads. A Production project allows only such a wallet.
 * @param db - Executor the writes run on.
 * @param wallet - The project's owner and the wallet's id.
 * @param wallet.organizationId - The organization that owns the project.
 * @param wallet.projectId - The project the connection belongs to.
 * @param wallet.createdBy - The user recorded as the connection's creator.
 * @param wallet.custodyWalletId - The SDP custody wallet id.
 * @returns Resolves once the connection is active with its wallet.
 */
export function seedFireblocksWallet(
  db: DatabaseExecutor,
  wallet: { organizationId: string; projectId: string; createdBy: string; custodyWalletId: string }
): Promise<void> {
  return seedUnreadByokWallet(db, TEST_FIREBLOCKS_ACCOUNT, {
    ...wallet,
    walletId: `fb_${TEST_FIREBLOCKS_INTENT.vaultAccountId}`,
    publicKey: TEST_SOLANA_ADDRESSES.wallet1,
  });
}
