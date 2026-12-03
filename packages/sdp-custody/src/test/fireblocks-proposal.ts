import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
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
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  type Instruction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type TransactionPartialSigner,
} from "@solana/kit";
import { z } from "zod";
import { createCustodyClient } from "#/client";
import { fireblocksProvider } from "#/providers/fireblocks/definition";
import { createFireblocksSender } from "#/providers/fireblocks/sender";
import { inClusterScope } from "#/test/cluster-scope";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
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
        signOnly: z.literal(true),
        useDurableNonce: z.literal(false),
      })
      .strict(),
    externalTxId: z.literal(EXTERNAL_ID),
  })
  .strict();
/** The host and native asset a Fireblocks proposal on each cluster must use. */
const FIREBLOCKS_BY_CLUSTER = {
  devnet: { host: "https://sandbox-api.fireblocks.io", assetId: "SOL_TEST" },
  "mainnet-beta": { host: "https://api.fireblocks.io", assetId: "SOL" },
} as const satisfies Record<SolanaCluster, { host: string; assetId: string }>;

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
  assertIsTransactionWithinSizeLimit(transaction);
  await assertFireblocksTransaction(transaction, wallet, plan.cluster);
}

/**
 * Proposes `transaction` for sign-only signing on a Fireblocks vault and reads it back signed.
 * Also exercises immutable provider transactions with existing protocol signatures.
 */
export async function assertFireblocksTransaction(
  transaction: Parameters<TransactionPartialSigner["signTransactions"]>[0][number],
  wallet: TransactionPartialSigner,
  cluster: SolanaCluster
): Promise<void> {
  const { host, assetId } = FIREBLOCKS_BY_CLUSTER[cluster];
  const [expected] = await wallet.signTransactions([transaction]);
  const expectedSignature = expected[wallet.address];
  const answers = [
    Response.json({ id: "proposal", status: "PENDING_AUTHORIZATION" }),
    Response.json({
      id: "proposal",
      status: "SIGNED",
      externalTxId: EXTERNAL_ID,
      operation: "PROGRAM_CALL",
      assetId,
      source: { type: "VAULT_ACCOUNT", id: VAULT_ACCOUNT_ID },
      signedMessages: [{ signature: { fullSig: Buffer.from(expectedSignature).toString("hex") } }],
    }),
  ];
  // Swapped by hand and put back as found: a caller's suite may hold its own fetch stub.
  const previousFetch = globalThis.fetch;
  const requests: Request[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const answer = answers[requests.length - 1];
      assert(answer, `Unexpected Fireblocks request: ${request.method} ${request.url}`);
      return answer;
    };
    const { proposal } = createCustodyClient(
      fireblocksProvider,
      await createFireblocksSender({
        apiKey: "tenant-key",
        apiSecretPem: rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      }),
      { admit: async () => {}, onCall: () => {} }
    );
    assert(proposal, "Fireblocks signs through Custody Proposals");
    const signed = {
      wallet: { walletId: `fb_${VAULT_ACCOUNT_ID}`, address: wallet.address },
      transaction,
    };
    const read = await inClusterScope(cluster, async () => {
      const created = await proposal.create({ ...signed, externalId: EXTERNAL_ID });
      return proposal.read({ by: "provider_id", id: created.providerId }, signed);
    });
    assert(read?.phase === "signed", "Expected the proposal to read back signed");
    assert.deepEqual(Buffer.from(read.signature), Buffer.from(expectedSignature));
    assert.deepEqual(
      requests.map(({ method, url }) => `${method} ${url}`),
      [`POST ${host}/v1/transactions`, `GET ${host}/v1/transactions/proposal`],
      "One sign-only proposal and one read; no broadcast"
    );
    for (const request of requests) assert.equal(request.headers.get("X-API-Key"), "tenant-key");
    const [create] = requests;
    assert(create);
    const body = proposalSchema.parse(await create.json());
    assert.equal(body.assetId, assetId);
    assert.equal(
      body.extraParameters.programCallData,
      getBase64EncodedWireTransaction(transaction)
    );
    const decoded = getTransactionDecoder().decode(
      getBase64Encoder().encode(body.extraParameters.programCallData)
    );
    assert.deepEqual(Buffer.from(decoded.messageBytes), Buffer.from(transaction.messageBytes));
  } finally {
    globalThis.fetch = previousFetch;
  }
}
