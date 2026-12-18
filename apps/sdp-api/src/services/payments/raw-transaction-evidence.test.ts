/**
 * Parity: a finalized raw body, normalized, yields the same ledger rows and the same payment
 * attribution as the jsonParsed body of the same transaction, so settlement (which reads raw) and
 * the deposit sync (which reads parsed) record one row whichever comes first. Each jsonParsed body
 * here is written as Agave's parser returns it, beside the raw transaction Kit compiles.
 */
import { formatDecimalAmount } from "@sdp/solana/amount";
import {
  AccountRole,
  type Address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  type Instruction,
  lamports,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  stringifiedBigInt,
  stringifiedNumber,
  unixTimestamp,
} from "@solana/kit";
import {
  getTransferSolInstruction,
  getTransferSolWithSeedInstruction,
  SYSTEM_PROGRAM_ADDRESS,
} from "@solana-program/system";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getApproveInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  getTransferCheckedInstruction as getToken2022TransferCheckedInstruction,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  observedMovementsIn,
  readInboundAmountIn,
  type TransactionEvidence,
} from "@/routes/payments/transfers/observed-transfers";
import { syntheticAddress, syntheticSignature } from "@/test/helpers/parsed-transactions";
import type { TransactionResponse } from "./payment-request-transfer";
import { transactionEvidenceFromRaw } from "./raw-transaction-evidence";
import * as transferFees from "./transfer-fees";

type RawMeta = NonNullable<NonNullable<TransactionResponse>["meta"]>;
type RawTokenBalance = NonNullable<RawMeta["preTokenBalances"]>[number];
type RawInnerInstructions = NonNullable<RawMeta["innerInstructions"]>;
type RawInnerData = RawInnerInstructions[number]["instructions"][number]["data"];

beforeEach(() => {
  // A fee mint's schedule: 1%, whichever body asks.
  vi.spyOn(transferFees, "readTransferFees").mockImplementation(
    async (mints) => new Map(mints.map((mint) => [mint, (gross: bigint) => gross / 100n]))
  );
});

const OWNER = syntheticAddress(900);
const SENDER = createNoopSigner(syntheticAddress(901));
const SPONSOR = createNoopSigner(syntheticAddress(902));
const REFERENCE = syntheticAddress(903);
const SENDER_TOKENS = syntheticAddress(904);
const MINT = syntheticAddress(905);
const LOOKUP_TABLE = syntheticAddress(906);
const SIGNATURE = syntheticSignature(907);
const BLOCK_TIME = unixTimestamp(1_700_000_000n);
const WALLET_ID = "wal_parity";

/** A raw transaction and its jsonParsed body, as the RPC serves the same transaction. */
interface Case {
  raw: NonNullable<TransactionResponse>;
  parsed: TransactionEvidence;
  /** The paying (outer) instruction. */
  paying: number;
}

function withReference<T extends Instruction>(instruction: T): T {
  return {
    ...instruction,
    accounts: [...(instruction.accounts ?? []), { address: REFERENCE, role: AccountRole.READONLY }],
  };
}

function compile(
  feePayer: Address,
  instructions: readonly Instruction[],
  lookupTable: readonly Address[] | null = null
) {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash(getBase58Decoder().decode(new Uint8Array(32).fill(7))),
          lastValidBlockHeight: 1n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  const transaction = compileTransaction(
    lookupTable === null
      ? message
      : compressTransactionMessageUsingAddressLookupTables(message, {
          [LOOKUP_TABLE]: [...lookupTable],
        })
  );
  const staticKeys = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  ).staticAccounts;
  const loaded = lookupTable ?? [];
  return {
    wire: getBase64EncodedWireTransaction(transaction),
    keys: [...staticKeys, ...loaded],
    loaded,
  };
}

function tokenBalance(
  keys: readonly Address[],
  account: Address,
  owner: Address,
  amount: bigint,
  programId: Address = TOKEN_PROGRAM_ADDRESS,
  mint: Address = MINT
) {
  return {
    accountIndex: keys.indexOf(account),
    mint,
    owner,
    programId,
    uiTokenAmount: {
      amount: stringifiedBigInt(amount.toString()),
      decimals: 6,
      uiAmount: null,
      uiAmountString: stringifiedNumber(formatDecimalAmount(amount, 6)),
    },
  };
}

function rawResponse(
  compiled: ReturnType<typeof compile>,
  meta: {
    pre: readonly RawTokenBalance[];
    post: readonly RawTokenBalance[];
    inner?: RawInnerInstructions;
  }
): NonNullable<TransactionResponse> {
  return {
    slot: 1n,
    blockTime: BLOCK_TIME,
    version: 0,
    meta: {
      err: null,
      fee: lamports(5_000n),
      logMessages: [],
      preBalances: compiled.keys.map(() => lamports(0n)),
      postBalances: compiled.keys.map(() => lamports(0n)),
      preTokenBalances: meta.pre,
      postTokenBalances: meta.post,
      innerInstructions: meta.inner ?? [],
      rewards: [],
      status: { Ok: null },
      loadedAddresses: { readonly: [], writable: [...compiled.loaded] },
    },
    transaction: [compiled.wire, "base64"],
  };
}

function parsedBody(
  compiled: ReturnType<typeof compile>,
  instructions: TransactionEvidence["transaction"] extends infer T
    ? T extends { message?: { instructions?: infer I } }
      ? I
      : never
    : never,
  meta: {
    pre: readonly unknown[];
    post: readonly unknown[];
    inner?: NonNullable<NonNullable<TransactionEvidence["meta"]>["innerInstructions"]>;
  }
): TransactionEvidence {
  return {
    slot: 1n,
    blockTime: BLOCK_TIME,
    meta: {
      err: null,
      fee: 5_000n,
      preTokenBalances: meta.pre,
      postTokenBalances: meta.post,
      innerInstructions: meta.inner ?? [],
    },
    transaction: {
      message: { accountKeys: compiled.keys.map((pubkey) => ({ pubkey })), instructions },
    },
  };
}

function solPayment(feePayer: Address): Case {
  const compiled = compile(feePayer, [
    withReference(
      getTransferSolInstruction({ source: SENDER, destination: OWNER, amount: 1_500_000_000n })
    ),
  ]);
  const transfer = {
    program: "system",
    programId: SYSTEM_PROGRAM_ADDRESS,
    parsed: {
      type: "transfer",
      info: { source: SENDER.address, destination: OWNER, lamports: 1_500_000_000n },
    },
  };
  return {
    raw: rawResponse(compiled, { pre: [], post: [] }),
    parsed: parsedBody(compiled, [transfer], { pre: [], post: [] }),
    paying: 0,
  };
}

/** SOL from a seed-derived account the sender controls, as `transferWithSeed`. */
function seededSolPayment(): Case {
  const seededSource = syntheticAddress(908);
  const compiled = compile(SENDER.address, [
    getTransferSolWithSeedInstruction({
      source: seededSource,
      baseAccount: SENDER,
      destination: OWNER,
      amount: 2_000_000_000n,
      fromSeed: "seed",
      fromOwner: SYSTEM_PROGRAM_ADDRESS,
    }),
  ]);
  const transfer = {
    program: "system",
    programId: SYSTEM_PROGRAM_ADDRESS,
    parsed: {
      type: "transferWithSeed",
      info: { source: seededSource, destination: OWNER, lamports: 2_000_000_000n },
    },
  };
  return {
    raw: rawResponse(compiled, { pre: [], post: [] }),
    parsed: parsedBody(compiled, [transfer], { pre: [], post: [] }),
    paying: 0,
  };
}

function transferCheckedInfo(destination: Address, amount: bigint) {
  return {
    source: SENDER_TOKENS,
    mint: MINT,
    destination,
    authority: SENDER.address,
    tokenAmount: {
      amount: amount.toString(),
      decimals: 6,
      uiAmount: Number(amount) / 1e6,
      uiAmountString: formatDecimalAmount(amount, 6),
    },
  };
}

async function ownerTokens(program: Address = TOKEN_PROGRAM_ADDRESS): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner: OWNER, mint: MINT, tokenProgram: program });
  return ata;
}

async function splPayment(lookupTable: boolean): Promise<Case> {
  const ata = await ownerTokens();
  const compiled = compile(
    SENDER.address,
    [
      withReference(
        getTransferCheckedInstruction({
          source: SENDER_TOKENS,
          mint: MINT,
          destination: ata,
          authority: SENDER,
          amount: 2_000_000n,
          decimals: 6,
        })
      ),
    ],
    lookupTable ? [ata] : null
  );
  const balances = {
    pre: [
      tokenBalance(compiled.keys, ata, OWNER, 0n),
      tokenBalance(compiled.keys, SENDER_TOKENS, SENDER.address, 5_000_000n),
    ],
    post: [
      tokenBalance(compiled.keys, ata, OWNER, 2_000_000n),
      tokenBalance(compiled.keys, SENDER_TOKENS, SENDER.address, 3_000_000n),
    ],
  };
  const transfer = {
    program: "spl-token",
    programId: TOKEN_PROGRAM_ADDRESS,
    parsed: {
      type: "transferChecked",
      // The reference reads as a multisig signer: jsonParsed keeps the keys the builder reads.
      info: {
        ...transferCheckedInfo(ata, 2_000_000n),
        authority: undefined,
        multisigAuthority: SENDER.address,
        signers: [REFERENCE],
      },
    },
  };
  return {
    raw: rawResponse(compiled, balances),
    parsed: parsedBody(compiled, [transfer], balances),
    paying: 0,
  };
}

/** A payment into an account it creates: the ATA program's inner instructions, as each encoding lists them. */
async function freshAccountPayment(): Promise<Case> {
  const ata = await ownerTokens();
  const create = getCreateAssociatedTokenIdempotentInstruction({
    payer: SENDER,
    ata,
    owner: OWNER,
    mint: MINT,
  });
  const compiled = compile(SENDER.address, [
    create,
    withReference(
      getTransferCheckedInstruction({
        source: SENDER_TOKENS,
        mint: MINT,
        destination: ata,
        authority: SENDER,
        amount: 1_500_000n,
        decimals: 6,
      })
    ),
  ]);
  const index = (account: Address) => compiled.keys.indexOf(account);
  const base58 = getBase58Decoder();
  // SAFETY: the base58 decoder's output is base58 text; Kit brands it only through RPC responses.
  const bytes = (...parts: (number[] | Uint8Array)[]) =>
    base58.decode(Uint8Array.from(parts.flatMap((part) => [...part]))) as RawInnerData;
  const u64 = (value: bigint) => {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, value, true);
    return out;
  };
  const ownerBytes = Uint8Array.from(Array(32).fill(1));
  const pre = [tokenBalance(compiled.keys, SENDER_TOKENS, SENDER.address, 5_000_000n)];
  const post = [
    tokenBalance(compiled.keys, ata, OWNER, 1_500_000n),
    tokenBalance(compiled.keys, SENDER_TOKENS, SENDER.address, 3_500_000n),
  ];
  const raw = rawResponse(compiled, {
    pre,
    post,
    inner: [
      {
        index: 0,
        instructions: [
          {
            programIdIndex: index(TOKEN_PROGRAM_ADDRESS),
            accounts: [index(MINT)],
            data: bytes([21]),
          },
          {
            programIdIndex: index(SYSTEM_PROGRAM_ADDRESS),
            accounts: [index(SENDER.address), index(ata)],
            data: bytes([0, 0, 0, 0], u64(2_039_280n), u64(165n), ownerBytes),
          },
          {
            programIdIndex: index(TOKEN_PROGRAM_ADDRESS),
            accounts: [index(ata)],
            data: bytes([22]),
          },
          {
            programIdIndex: index(TOKEN_PROGRAM_ADDRESS),
            accounts: [index(ata), index(MINT)],
            data: bytes([18], ownerBytes),
          },
        ],
      },
    ],
  });
  const parsed = parsedBody(
    compiled,
    [
      {
        program: "spl-associated-token-account",
        programId: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
        parsed: {
          type: "createIdempotent",
          info: {
            source: SENDER.address,
            account: ata,
            wallet: OWNER,
            mint: MINT,
            systemProgram: SYSTEM_PROGRAM_ADDRESS,
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
          },
        },
      },
      {
        program: "spl-token",
        programId: TOKEN_PROGRAM_ADDRESS,
        parsed: { type: "transferChecked", info: transferCheckedInfo(ata, 1_500_000n) },
      },
    ],
    {
      pre,
      post,
      inner: [
        {
          index: 0,
          instructions: [
            {
              program: "spl-token",
              programId: TOKEN_PROGRAM_ADDRESS,
              parsed: { type: "getAccountDataSize", info: { mint: MINT } },
            },
            {
              program: "system",
              programId: SYSTEM_PROGRAM_ADDRESS,
              parsed: {
                type: "createAccount",
                info: {
                  source: SENDER.address,
                  newAccount: ata,
                  lamports: 2_039_280n,
                  space: 165n,
                },
              },
            },
            {
              program: "spl-token",
              programId: TOKEN_PROGRAM_ADDRESS,
              parsed: { type: "initializeImmutableOwner", info: { account: ata } },
            },
            {
              program: "spl-token",
              programId: TOKEN_PROGRAM_ADDRESS,
              parsed: {
                type: "initializeAccount3",
                info: { account: ata, mint: MINT, owner: OWNER },
              },
            },
          ],
        },
      ],
    }
  );
  return { raw, parsed, paying: 1 };
}

/** Two Token-2022 credits into one account on a fee mint: the balance cannot tell their fees apart. */
async function feeMintTwoCredits(): Promise<Case> {
  const ata = await ownerTokens(TOKEN_2022_PROGRAM_ADDRESS);
  const credit = (amount: bigint) =>
    getToken2022TransferCheckedInstruction({
      source: SENDER_TOKENS,
      mint: MINT,
      destination: ata,
      authority: SENDER,
      amount,
      decimals: 6,
    });
  const compiled = compile(SENDER.address, [
    credit(1_000_000n),
    withReference(credit(10_000_000n)),
  ]);
  const balances = {
    pre: [tokenBalance(compiled.keys, ata, OWNER, 0n, TOKEN_2022_PROGRAM_ADDRESS)],
    post: [tokenBalance(compiled.keys, ata, OWNER, 10_890_000n, TOKEN_2022_PROGRAM_ADDRESS)],
  };
  const parsedCredit = (amount: bigint) => ({
    program: "spl-token",
    programId: TOKEN_2022_PROGRAM_ADDRESS,
    parsed: { type: "transferChecked", info: transferCheckedInfo(ata, amount) },
  });
  return {
    raw: rawResponse(compiled, balances),
    parsed: parsedBody(compiled, [parsedCredit(1_000_000n), parsedCredit(10_000_000n)], balances),
    paying: 1,
  };
}

const context = {
  organizationId: "org_parity",
  projectId: "prj_parity",
  walletIdsByAddress: new Map([[String(OWNER), WALLET_ID]]),
};

const history = {
  signature: SIGNATURE,
  slot: 1n,
  err: null,
  confirmationStatus: "finalized" as const,
  blockTime: BLOCK_TIME,
};

describe("raw transaction evidence", () => {
  it.each([
    { label: "a SOL payment", build: async () => solPayment(SENDER.address) },
    { label: "a sponsored SOL payment", build: async () => solPayment(SPONSOR.address) },
    { label: "an SPL payment", build: () => splPayment(false) },
    { label: "an SPL payment through a lookup table", build: () => splPayment(true) },
    { label: "an SPL payment into the account it creates", build: freshAccountPayment },
    { label: "two Token-2022 credits on a fee mint", build: feeMintTwoCredits },
  ])("records $label as the parsed body does", async ({ build }) => {
    const { raw, parsed, paying } = await build();
    const evidence = transactionEvidenceFromRaw(raw);
    expect(evidence).not.toBeNull();
    if (evidence === null) return;

    const fromRaw = await observedMovementsIn(evidence, history, context);
    const fromParsed = await observedMovementsIn(parsed, history, context);
    expect(fromRaw.length).toBeGreaterThan(0);
    expect(fromRaw).toEqual(fromParsed);

    const paidRaw = await readInboundAmountIn(evidence, SIGNATURE, paying, String(OWNER));
    const paidParsed = await readInboundAmountIn(parsed, SIGNATURE, paying, String(OWNER));
    expect(paidRaw.kind).toBe("moved");
    expect(paidRaw).toEqual(paidParsed);
  });

  it("records SOL moved by transferWithSeed as the parsed body does", async () => {
    const { raw, parsed } = seededSolPayment();
    const evidence = transactionEvidenceFromRaw(raw);
    if (evidence === null) throw new Error("evidence expected");

    const fromRaw = await observedMovementsIn(evidence, history, context);
    expect(fromRaw.map(({ row }) => [row.direction, row.amount])).toEqual([["inbound", "2"]]);
    expect(fromRaw).toEqual(await observedMovementsIn(parsed, history, context));
  });

  // Setting up an account that already exists moves no balance, so the recipient's gain still
  // proves what a Token-2022 credit left it when the mint's fee schedule is gone.
  it("proves a fee-mint credit from the balance past a no-op account setup", async () => {
    vi.mocked(transferFees.readTransferFees).mockImplementation(async () => new Map());
    const ata = await ownerTokens(TOKEN_2022_PROGRAM_ADDRESS);
    const compiled = compile(SENDER.address, [
      getCreateAssociatedTokenIdempotentInstruction({
        payer: SENDER,
        ata,
        owner: OWNER,
        mint: MINT,
        tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
      }),
      withReference(
        getToken2022TransferCheckedInstruction({
          source: SENDER_TOKENS,
          mint: MINT,
          destination: ata,
          authority: SENDER,
          amount: 1_000_000n,
          decimals: 6,
        })
      ),
    ]);
    const balances = {
      pre: [tokenBalance(compiled.keys, ata, OWNER, 1_000_000n, TOKEN_2022_PROGRAM_ADDRESS)],
      post: [tokenBalance(compiled.keys, ata, OWNER, 1_990_000n, TOKEN_2022_PROGRAM_ADDRESS)],
    };
    const parsed = parsedBody(
      compiled,
      [
        {
          program: "spl-associated-token-account",
          programId: ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
          parsed: {
            type: "createIdempotent",
            info: {
              source: SENDER.address,
              account: ata,
              wallet: OWNER,
              mint: MINT,
              systemProgram: SYSTEM_PROGRAM_ADDRESS,
              tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
            },
          },
        },
        {
          program: "spl-token",
          programId: TOKEN_2022_PROGRAM_ADDRESS,
          parsed: { type: "transferChecked", info: transferCheckedInfo(ata, 1_000_000n) },
        },
      ],
      balances
    );

    expect(await readInboundAmountIn(parsed, SIGNATURE, 1, String(OWNER))).toMatchObject({
      kind: "moved",
      amount: "0.99",
    });
  });

  it("names the sender's fee only when the sender paid it", async () => {
    const own = transactionEvidenceFromRaw(solPayment(SENDER.address).raw);
    const sponsored = transactionEvidenceFromRaw(solPayment(SPONSOR.address).raw);
    if (own === null || sponsored === null) throw new Error("evidence expected");

    expect((await readInboundAmountIn(own, SIGNATURE, 0, String(OWNER))).kind).toBe("moved");
    expect(await readInboundAmountIn(own, SIGNATURE, 0, String(OWNER))).toMatchObject({
      movement: { fee: 5_000 },
    });
    expect(await readInboundAmountIn(sponsored, SIGNATURE, 0, String(OWNER))).toMatchObject({
      movement: { fee: 0 },
    });
  });

  // An instruction the normalizer does not decode would make the evidence differ from the parsed
  // body, so there is none: the caller reads the parsed body instead.
  it("returns none for a token instruction it does not decode", async () => {
    const ata = await ownerTokens();
    const compiled = compile(SENDER.address, [
      getApproveInstruction({ source: SENDER_TOKENS, delegate: OWNER, owner: SENDER, amount: 1n }),
      withReference(
        getTransferCheckedInstruction({
          source: SENDER_TOKENS,
          mint: MINT,
          destination: ata,
          authority: SENDER,
          amount: 1n,
          decimals: 6,
        })
      ),
    ]);

    expect(transactionEvidenceFromRaw(rawResponse(compiled, { pre: [], post: [] }))).toBeNull();
  });

  it("keeps an address a lookup table loads at the index the balances name", async () => {
    const { raw } = await splPayment(true);
    const evidence = transactionEvidenceFromRaw(raw);
    const keys = evidence?.transaction?.message?.accountKeys ?? [];

    expect(keys.at(-1)).toBe(String(await ownerTokens()));
  });
});
