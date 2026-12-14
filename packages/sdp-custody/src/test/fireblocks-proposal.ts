import assert from "node:assert/strict";
import type { SolanaCluster } from "@sdp/types/well-known-tokens";
import {
  AccountRole,
  type AddressesByLookupTableAddress,
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionWithinSizeLimit,
  blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionSize,
  getTransactionSizeLimit,
  type Instruction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type TransactionPartialSigner,
} from "@solana/kit";
import { z } from "zod";
import { asyncTransactionAdditionalBytes, createCustodyClient } from "#/client";
import { AsyncCreateNotSentError, ProviderCallError, UnattributedCallError } from "#/outcome";
import { inClusterScope } from "#/test/cluster-scope";
import { TEST_PROVIDER_ORIGIN, wireSender } from "#/test/wire-sender";

const VAULT_ACCOUNT_ID = "42";
const EXTERNAL_ID = "sdp-proposal-1";
const proposalSchema = z
  .object({
    operation: z.literal("PROGRAM_CALL"),
    assetId: z.enum(["SOL", "SOL_TEST"]),
    source: z.object({ type: z.literal("VAULT_ACCOUNT"), id: z.literal(VAULT_ACCOUNT_ID) }),
    extraParameters: z
      .object({
        programCallData: z.string(),
        signOnly: z.literal(false),
        useDurableNonce: z.literal(true),
      })
      .strict(),
    externalTxId: z.literal(EXTERNAL_ID),
  })
  .strict();
/** The native asset a Fireblocks proposal on each cluster must use. */
const FIREBLOCKS_ASSET_BY_CLUSTER = {
  devnet: "SOL_TEST",
  "mainnet-beta": "SOL",
} as const satisfies Record<SolanaCluster, string>;

/** Both the native Kit plans and the provider-neutral Earn wire plans. */
interface ProposalPlan {
  cluster: SolanaCluster;
  instructions: readonly {
    programAddress: string;
    accounts?: readonly { address: string; role: number }[];
    data?: Instruction["data"] | string;
  }[];
}

/**
 * Send an actual provider build through SDP's Fireblocks provider with HTTP stubbed.
 * Recorded chain fixtures have no private keys: replace only their owner account
 * with a local test key before compiling. Every program, instruction payload,
 * other account and signer role is retained. This proves proposal compatibility,
 * not on-chain execution or a live workspace's approval policy.
 */
export async function assertFireblocksProposal(
  plan: ProposalPlan,
  owner: string,
  lookupTables: AddressesByLookupTableAddress = {}
): Promise<void> {
  const { wallet, transaction } = await compileFireblocksFixture(plan, owner, lookupTables);
  assertIsTransactionWithinSizeLimit(transaction);
  await assertFireblocksTransaction(transaction, wallet, plan.cluster);
}

/** A plan may fit its original packet while leaving insufficient room for provider nonce additions. */
export async function assertFireblocksPacketRefusal(
  plan: ProposalPlan,
  owner: string
): Promise<void> {
  const { wallet, transaction } = await compileFireblocksFixture(plan, owner, {});
  assertIsTransactionWithinSizeLimit(transaction);
  assert(
    getTransactionSize(transaction) + asyncTransactionAdditionalBytes("fireblocks") >
      getTransactionSizeLimit(transaction),
    "Expected the provider's nonce allowance to exceed the final packet limit"
  );
  let requests = 0;
  const { asyncTransaction } = createCustodyClient(
    "fireblocks",
    async () => {
      requests++;
      throw new Error("An oversized request must not reach the provider");
    },
    { admit: async () => {}, onCall: () => {} }
  );
  assert(asyncTransaction);
  await inClusterScope(plan.cluster, () =>
    assert.rejects(
      () =>
        asyncTransaction.create({
          wallet: { walletId: `fb_${VAULT_ACCOUNT_ID}`, address: wallet.address },
          transaction,
          externalId: EXTERNAL_ID,
          approvalDeadline: new Date(Date.now() + 60_000),
        }),
      (error) =>
        error instanceof AsyncCreateNotSentError &&
        error.cause instanceof UnattributedCallError &&
        error.cause.kind === "rejected"
    )
  );
  assert.equal(requests, 0, "Oversized requests must fail before provider preflight or POST");
}

async function compileFireblocksFixture(
  plan: ProposalPlan,
  owner: string,
  lookupTables: AddressesByLookupTableAddress
) {
  const wallet = await generateKeyPairSigner();
  const publicKey = wallet.address;
  assert(plan.instructions.length > 0, "Expected a provider-built transaction");
  const instructions: Instruction[] = plan.instructions.map((instruction) => ({
    programAddress: address(instruction.programAddress),
    accounts: instruction.accounts?.map((account) => ({
      address: account.address === owner ? publicKey : address(account.address),
      role: z.enum(AccountRole).parse(account.role),
    })),
    data:
      typeof instruction.data === "string"
        ? getBase64Encoder().encode(instruction.data)
        : instruction.data,
  }));
  const transaction = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) => setTransactionMessageFeePayer(publicKey, message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: blockhash("11111111111111111111111111111111"),
            lastValidBlockHeight: 100n,
          },
          message
        ),
      (message) => appendTransactionMessageInstructions(instructions, message),
      (message) => compressTransactionMessageUsingAddressLookupTables(message, lookupTables)
    )
  );
  return { wallet, transaction };
}

/** Exercises provider-owned execution, including refusal of transactions requiring another signer. */
export async function assertFireblocksTransaction(
  transaction: Parameters<TransactionPartialSigner["signTransactions"]>[0][number],
  wallet: TransactionPartialSigner,
  cluster: SolanaCluster
): Promise<void> {
  const assetId = FIREBLOCKS_ASSET_BY_CLUSTER[cluster];
  const txHash = getBase58Decoder().decode(new Uint8Array(64).fill(7));
  const previousFetch = globalThis.fetch;
  const requests: Request[] = [];
  const answers = [
    Response.json({ addresses: [{ address: wallet.address }] }),
    Response.json({ id: "proposal", status: "PENDING_AUTHORIZATION" }),
    Response.json({
      id: "proposal",
      status: "COMPLETED",
      txHash,
      externalTxId: EXTERNAL_ID,
      operation: "PROGRAM_CALL",
      assetId,
      source: { type: "VAULT_ACCOUNT", id: VAULT_ACCOUNT_ID },
    }),
  ];
  try {
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const answer = answers[requests.length - 1];
      assert(answer, `Unexpected Fireblocks request: ${request.method} ${request.url}`);
      return answer;
    };
    const { asyncTransaction } = createCustodyClient("fireblocks", wireSender("fireblocks"), {
      admit: async () => {},
      onCall: () => {},
    });
    assert(asyncTransaction);
    const request = {
      wallet: { walletId: `fb_${VAULT_ACCOUNT_ID}`, address: wallet.address },
      transaction,
      externalId: EXTERNAL_ID,
      approvalDeadline: new Date(Date.now() + 60_000),
    };
    await inClusterScope(cluster, async () => {
      if (
        Object.keys(transaction.signatures).length !== 1 ||
        transaction.signatures[wallet.address] !== null
      ) {
        await assert.rejects(
          () => asyncTransaction.create(request),
          (error) =>
            (error instanceof ProviderCallError && error.kind === "rejected") ||
            // The client classifies every pre-POST refusal as one that provably
            // sent nothing, wrapping the adapter's rejected verdict.
            (error instanceof AsyncCreateNotSentError &&
              error.cause instanceof UnattributedCallError &&
              error.cause.kind === "rejected")
        );
        assert.equal(
          requests.length,
          0,
          "Durable-nonce replacement must not invalidate another signature"
        );
        return;
      }
      const created = await asyncTransaction.create(request);
      const read = await asyncTransaction.read(
        { by: "provider_id", id: created.providerId },
        request.wallet
      );
      assert(read?.phase === "completed");
      assert.equal(read.signature, txHash);
      assert.deepEqual(
        requests.map(({ method, url }) => `${method} ${url}`),
        [
          `GET ${TEST_PROVIDER_ORIGIN}/v1/vault/accounts/${VAULT_ACCOUNT_ID}/${assetId}/addresses_paginated`,
          `POST ${TEST_PROVIDER_ORIGIN}/v1/transactions`,
          `GET ${TEST_PROVIDER_ORIGIN}/v1/transactions/proposal`,
        ]
      );
      const create = requests[1];
      assert(create);
      const body = proposalSchema.parse(await create.json());
      assert.equal(body.assetId, assetId);
      const decoded = getTransactionDecoder().decode(
        getBase64Encoder().encode(body.extraParameters.programCallData)
      );
      assert.deepEqual(Buffer.from(decoded.messageBytes), Buffer.from(transaction.messageBytes));
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
}
