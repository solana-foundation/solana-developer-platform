import { runInClusterScope } from "@sdp/rpc/scope";
import type { SignatureInfo } from "@sdp/rpc/solana";
import { formatDecimalAmount } from "@sdp/solana/amount";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { extension, TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { resetTransferFeeScheduleCache } from "@/services/payments/transfer-fee";
import { clearEpochScheduleCacheForTests } from "@/services/payments/transfer-fees";
import {
  installClusterRpcResponder,
  installClusterRpcStub,
  type JsonRpcResult,
} from "@/test/helpers/cluster-rpc";
import {
  parsedSystemTransfer,
  parsedTokenBalance,
  parsedTransactionResult,
  parsedTransferChecked,
  signatureHistoryEntry,
  syntheticAddress,
} from "@/test/helpers/parsed-transactions";
import { associatedTokenAddress, mintAccountInfoResult } from "@/test/helpers/token-mints";
import {
  buildObservedTransfersForSignatures,
  readInboundAmountAt,
  readObservedMovements,
} from "./observed-transfers";

const PAYER = syntheticAddress(1);
const WALLET_ADDRESS = syntheticAddress(2);
const SOURCE_TOKEN_ACCOUNT = syntheticAddress(3);
const USDC_MINT = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
/** The wallet's associated token account for USDC: SDP counts deposits there and nowhere else. */
const DESTINATION_TOKEN_ACCOUNT = await associatedTokenAddress(
  WALLET_ADDRESS,
  address(USDC_MINT),
  TOKEN_PROGRAM_ADDRESS
);

const PYUSD_MINT = WELL_KNOWN_TOKENS.PYUSD.mints.devnet.address;
/** The wallet's associated token account for PYUSD, a Token-2022 mint. */
const PYUSD_DESTINATION_TOKEN_ACCOUNT = await associatedTokenAddress(
  WALLET_ADDRESS,
  address(PYUSD_MINT),
  TOKEN_2022_PROGRAM_ADDRESS
);

const context = {
  organizationId: "org_fanout_test",
  projectId: "prj_fanout_test",
  walletIdsByAddress: new Map([[WALLET_ADDRESS, "wal_fanout_test"]]),
};

function tokenBalance(accountIndex: number, owner: string, amount: string) {
  return parsedTokenBalance({
    accountIndex,
    mint: USDC_MINT,
    owner,
    tokenAmount: { amount, decimals: 6, uiAmountString: formatDecimalAmount(BigInt(amount), 6) },
  });
}

/** A PYUSD amount as the RPC's `jsonParsed` encoding serves it. */
function pyusdAmount(amount: string): JsonRpcResult {
  const uiAmountString = formatDecimalAmount(BigInt(amount), 6);
  return { amount, decimals: 6, uiAmount: Number(uiAmountString), uiAmountString };
}

function pyusdBalance(accountIndex: number, owner: string, amount: string): JsonRpcResult {
  return {
    accountIndex,
    mint: PYUSD_MINT,
    owner,
    programId: TOKEN_2022_PROGRAM_ADDRESS,
    uiTokenAmount: pyusdAmount(amount),
  };
}

/** A 1 PYUSD Token-2022 transfer into the wallet's ATA whose recipient ends up with `received`. */
function pyusdDepositResult(params: {
  signature: string;
  type: "transferChecked" | "transferCheckedWithFee";
  /** Info fields beyond the transfer's own, such as a stated `feeAmount`. */
  extraInfo: { readonly [field: string]: JsonRpcResult };
  received: string;
}): JsonRpcResult {
  return parsedTransactionResult({
    signature: params.signature,
    slot: 45,
    blockTime: 1700000000,
    accountKeys: [PAYER, WALLET_ADDRESS, SOURCE_TOKEN_ACCOUNT, PYUSD_DESTINATION_TOKEN_ACCOUNT],
    instructions: [
      {
        program: "spl-token",
        programId: TOKEN_2022_PROGRAM_ADDRESS,
        parsed: {
          type: params.type,
          info: {
            source: SOURCE_TOKEN_ACCOUNT,
            destination: PYUSD_DESTINATION_TOKEN_ACCOUNT,
            mint: PYUSD_MINT,
            authority: PAYER,
            tokenAmount: pyusdAmount("1000000"),
            ...params.extraInfo,
          },
        },
        stackHeight: 1,
      },
    ],
    innerInstructions: [],
    preTokenBalances: [pyusdBalance(2, PAYER, "1000000"), pyusdBalance(3, WALLET_ADDRESS, "0")],
    postTokenBalances: [
      pyusdBalance(2, PAYER, "0"),
      pyusdBalance(3, WALLET_ADDRESS, params.received),
    ],
  });
}

function buildOnSandbox(signatures: SignatureInfo[]) {
  return runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
    buildObservedTransfersForSignatures(signatures, context)
  );
}

// Parsed bodies are cached per module, so each test reads its own signatures.
describe("buildObservedTransfersForSignatures", () => {
  const rpc = installClusterRpcStub();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads at most five transactions at once, however long the signature history", async () => {
    rpc.answer("getTransaction", null);
    const stubbedFetch = globalThis.fetch;
    let inFlight = 0;
    let peak = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      try {
        return await stubbedFetch(input, init);
      } finally {
        inFlight -= 1;
      }
    });

    const rows = await buildOnSandbox(
      Array.from({ length: 25 }, (_, index) => signatureHistoryEntry(index, "confirmed"))
    );

    expect(rows).toEqual([]);
    expect(rpc.calls.filter((call) => call.method === "getTransaction")).toHaveLength(25);
    expect(peak).toBe(5);
  });

  it("does not attribute the transfer to a later owner of a newly initialized source", async () => {
    const observed = signatureHistoryEntry(702, "finalized");
    const nextOwner = syntheticAddress(788);
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 702,
        blockTime: 1700000000,
        accountKeys: [
          PAYER,
          WALLET_ADDRESS,
          SOURCE_TOKEN_ACCOUNT,
          DESTINATION_TOKEN_ACCOUNT,
          USDC_MINT,
          TOKEN_PROGRAM_ADDRESS,
          syntheticAddress(99),
        ],
        instructions: [
          {
            program: "spl-token",
            programId: TOKEN_PROGRAM_ADDRESS,
            parsed: {
              type: "initializeAccount3",
              info: { account: SOURCE_TOKEN_ACCOUNT, mint: USDC_MINT, owner: PAYER },
            },
            stackHeight: 1,
          },
          parsedTransferChecked({
            source: syntheticAddress(99),
            destination: SOURCE_TOKEN_ACCOUNT,
            mint: USDC_MINT,
            authority: PAYER,
            tokenAmount: { amount: "2500000", decimals: 6, uiAmountString: "2.5" },
          }),
          parsedTransferChecked({
            source: SOURCE_TOKEN_ACCOUNT,
            destination: DESTINATION_TOKEN_ACCOUNT,
            mint: USDC_MINT,
            authority: PAYER,
            tokenAmount: { amount: "2500000", decimals: 6, uiAmountString: "2.5" },
          }),
          {
            program: "spl-token",
            programId: TOKEN_PROGRAM_ADDRESS,
            parsed: {
              type: "setAuthority",
              info: {
                account: SOURCE_TOKEN_ACCOUNT,
                authority: PAYER,
                authorityType: "accountOwner",
                newAuthority: nextOwner,
              },
            },
            stackHeight: 1,
          },
        ],
        innerInstructions: [],
        preTokenBalances: [tokenBalance(6, PAYER, "2500000"), tokenBalance(3, WALLET_ADDRESS, "0")],
        postTokenBalances: [
          tokenBalance(2, nextOwner, "0"),
          tokenBalance(6, PAYER, "0"),
          tokenBalance(3, WALLET_ADDRESS, "2500000"),
        ],
      })
    );
    const rows = await buildOnSandbox([observed]);
    expect(rows).toHaveLength(1);
    expect(rows[0].source_address).not.toBe(nextOwner);
  });

  it("does not attribute the transfer to a later owner of the source account", async () => {
    const observed = signatureHistoryEntry(701, "finalized");
    const nextOwner = syntheticAddress(788);
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 701,
        blockTime: 1700000000,
        accountKeys: [
          PAYER,
          WALLET_ADDRESS,
          SOURCE_TOKEN_ACCOUNT,
          DESTINATION_TOKEN_ACCOUNT,
          USDC_MINT,
          TOKEN_PROGRAM_ADDRESS,
        ],
        instructions: [
          parsedTransferChecked({
            source: SOURCE_TOKEN_ACCOUNT,
            destination: DESTINATION_TOKEN_ACCOUNT,
            mint: USDC_MINT,
            authority: PAYER,
            tokenAmount: { amount: "2500000", decimals: 6, uiAmountString: "2.5" },
          }),
          {
            program: "spl-token",
            programId: TOKEN_PROGRAM_ADDRESS,
            parsed: {
              type: "setAuthority",
              info: {
                account: SOURCE_TOKEN_ACCOUNT,
                authority: PAYER,
                authorityType: "accountOwner",
                newAuthority: nextOwner,
              },
            },
            stackHeight: 1,
          },
        ],
        innerInstructions: [],
        preTokenBalances: [tokenBalance(2, PAYER, "2500000"), tokenBalance(3, WALLET_ADDRESS, "0")],
        postTokenBalances: [
          tokenBalance(2, nextOwner, "0"),
          tokenBalance(3, WALLET_ADDRESS, "2500000"),
        ],
      })
    );
    const rows = await buildOnSandbox([observed]);
    expect(rows).toHaveLength(1);
    expect(rows[0].source_address).not.toBe(nextOwner);
  });

  it("reads the integer lamports and transferChecked decimals kit parses to bigint", async () => {
    const observed = signatureHistoryEntry(100, "confirmed");
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 42,
        blockTime: 1700000000,
        accountKeys: [PAYER, WALLET_ADDRESS, SOURCE_TOKEN_ACCOUNT, DESTINATION_TOKEN_ACCOUNT],
        instructions: [
          parsedSystemTransfer({ source: PAYER, destination: WALLET_ADDRESS, lamports: 1_500_000 }),
          parsedTransferChecked({
            source: SOURCE_TOKEN_ACCOUNT,
            destination: DESTINATION_TOKEN_ACCOUNT,
            mint: USDC_MINT,
            authority: PAYER,
            tokenAmount: { amount: "2500000", decimals: 6, uiAmountString: "2.5" },
          }),
        ],
        innerInstructions: [],
        preTokenBalances: [tokenBalance(2, PAYER, "2500000"), tokenBalance(3, WALLET_ADDRESS, "0")],
        postTokenBalances: [
          tokenBalance(2, PAYER, "0"),
          tokenBalance(3, WALLET_ADDRESS, "2500000"),
        ],
      })
    );

    const rows = await buildOnSandbox([observed]);

    expect(
      rows.map((row) => ({
        token: row.token,
        amount: row.amount,
        direction: row.direction,
        source: row.source_address,
        destination: row.destination_address,
        fee: row.fee,
      }))
    ).toEqual([
      {
        token: SOL_MINT,
        amount: "0.0015",
        direction: "inbound",
        source: PAYER,
        destination: WALLET_ADDRESS,
        fee: 5000,
      },
      {
        token: USDC_MINT,
        amount: "2.5",
        direction: "inbound",
        source: PAYER,
        destination: WALLET_ADDRESS,
        fee: 5000,
      },
    ]);
  });

  it("records no fee for a source whose transaction a sponsor paid for", async () => {
    // A sponsored send: the sponsor is the fee payer (first key), the wallet only signs its
    // transfer, so the wallet's row says it paid nothing (HOO-2614).
    const sponsor = syntheticAddress(9);
    const recipient = syntheticAddress(8);
    const observed = signatureHistoryEntry(101, "confirmed");
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 43,
        blockTime: 1700000001,
        accountKeys: [sponsor, WALLET_ADDRESS, recipient],
        instructions: [
          parsedSystemTransfer({
            source: WALLET_ADDRESS,
            destination: recipient,
            lamports: 10_000,
          }),
        ],
        innerInstructions: [],
        preTokenBalances: [],
        postTokenBalances: [],
      })
    );

    const rows = await buildOnSandbox([observed]);

    expect(rows.map((row) => ({ direction: row.direction, fee: row.fee }))).toEqual([
      { direction: "outbound", fee: 0 },
    ]);
  });

  it("includes an inbound v1 transfer in the observed list", async () => {
    const observed = signatureHistoryEntry(102, "finalized");
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 42,
        blockTime: 1700000000,
        version: 1,
        accountKeys: [PAYER, WALLET_ADDRESS],
        instructions: [
          parsedSystemTransfer({ source: PAYER, destination: WALLET_ADDRESS, lamports: 1_000_000 }),
        ],
        innerInstructions: [],
        preTokenBalances: [],
        postTokenBalances: [],
      })
    );

    const rows = await buildOnSandbox([observed]);

    expect(rows).toMatchObject([
      { direction: "inbound", destination_address: WALLET_ADDRESS, signature: observed.signature },
    ]);
  });

  it("keeps two equal SOL transfers in one transaction as one row each", async () => {
    const observed = signatureHistoryEntry(103, "confirmed");
    const deposit = parsedSystemTransfer({
      source: PAYER,
      destination: WALLET_ADDRESS,
      lamports: 1_000_000,
    });
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 42,
        blockTime: 1700000000,
        accountKeys: [PAYER, WALLET_ADDRESS],
        instructions: [deposit, deposit],
        innerInstructions: [],
        preTokenBalances: [],
        postTokenBalances: [],
      })
    );

    const rows = await buildOnSandbox([observed]);

    expect(rows.map((row) => ({ id: row.id, amount: row.amount }))).toEqual([
      {
        id: `xfr_observed_wal_fanout_test_${observed.signature}_0_inbound`,
        amount: "0.001",
      },
      {
        id: `xfr_observed_wal_fanout_test_${observed.signature}_1_inbound`,
        amount: "0.001",
      },
    ]);
  });

  it("keeps an inner token transfer apart from an equal outer one", async () => {
    const observed = signatureHistoryEntry(104, "confirmed");
    const cpiProgram = syntheticAddress(5);
    const deposit = parsedTransferChecked({
      source: SOURCE_TOKEN_ACCOUNT,
      destination: DESTINATION_TOKEN_ACCOUNT,
      mint: USDC_MINT,
      authority: PAYER,
      tokenAmount: { amount: "2500000", decimals: 6, uiAmountString: "2.5" },
    });
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 42,
        blockTime: 1700000000,
        accountKeys: [
          PAYER,
          WALLET_ADDRESS,
          SOURCE_TOKEN_ACCOUNT,
          DESTINATION_TOKEN_ACCOUNT,
          cpiProgram,
        ],
        instructions: [deposit, { programId: cpiProgram, accounts: [], data: "", stackHeight: 1 }],
        innerInstructions: [{ index: 1, instructions: [deposit] }],
        preTokenBalances: [tokenBalance(2, PAYER, "5000000"), tokenBalance(3, WALLET_ADDRESS, "0")],
        postTokenBalances: [
          tokenBalance(2, PAYER, "0"),
          tokenBalance(3, WALLET_ADDRESS, "5000000"),
        ],
      })
    );

    const rows = await buildOnSandbox([observed]);

    expect(rows.map((row) => ({ id: row.id, amount: row.amount }))).toEqual([
      { id: `xfr_observed_wal_fanout_test_${observed.signature}_0_inbound`, amount: "2.5" },
      { id: `xfr_observed_wal_fanout_test_${observed.signature}_1.0_inbound`, amount: "2.5" },
    ]);
  });
  it("leaves out a deposit into a token account that is not the wallet's ATA", async () => {
    const observed = signatureHistoryEntry(105, "confirmed");
    const otherTokenAccount = syntheticAddress(6);
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 42,
        blockTime: 1700000000,
        accountKeys: [PAYER, WALLET_ADDRESS, SOURCE_TOKEN_ACCOUNT, otherTokenAccount],
        instructions: [
          parsedTransferChecked({
            source: SOURCE_TOKEN_ACCOUNT,
            destination: otherTokenAccount,
            mint: USDC_MINT,
            authority: PAYER,
            tokenAmount: { amount: "2500000", decimals: 6, uiAmountString: "2.5" },
          }),
        ],
        innerInstructions: [],
        preTokenBalances: [tokenBalance(2, PAYER, "2500000"), tokenBalance(3, WALLET_ADDRESS, "0")],
        postTokenBalances: [
          tokenBalance(2, PAYER, "0"),
          tokenBalance(3, WALLET_ADDRESS, "2500000"),
        ],
      })
    );

    await expect(buildOnSandbox([observed])).resolves.toEqual([]);
  });

  it("keeps a deposit whose balances name no token program (the field is optional)", async () => {
    const observed = signatureHistoryEntry(107, "confirmed");
    const withoutProgram = (balance: JsonRpcResult) =>
      Object.fromEntries(Object.entries(balance ?? {}).filter(([key]) => key !== "programId"));
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 44,
        blockTime: 1700000000,
        accountKeys: [PAYER, WALLET_ADDRESS, SOURCE_TOKEN_ACCOUNT, DESTINATION_TOKEN_ACCOUNT],
        instructions: [
          parsedTransferChecked({
            source: SOURCE_TOKEN_ACCOUNT,
            destination: DESTINATION_TOKEN_ACCOUNT,
            mint: USDC_MINT,
            authority: PAYER,
            tokenAmount: { amount: "2500000", decimals: 6, uiAmountString: "2.5" },
          }),
        ],
        innerInstructions: [],
        preTokenBalances: [
          withoutProgram(tokenBalance(2, PAYER, "2500000")),
          withoutProgram(tokenBalance(3, WALLET_ADDRESS, "0")),
        ],
        postTokenBalances: [
          withoutProgram(tokenBalance(2, PAYER, "0")),
          withoutProgram(tokenBalance(3, WALLET_ADDRESS, "2500000")),
        ],
      })
    );

    await expect(buildOnSandbox([observed])).resolves.toMatchObject([
      { id: `xfr_observed_wal_fanout_test_${observed.signature}_0_inbound`, amount: "2.5" },
    ]);
  });

  it("leaves out a legacy account that becomes the wallet's in the same transaction", async () => {
    // The payer's USDC ATA, handed to the wallet with SetAuthority: it is an ATA for its
    // pre-balance owner, but not for the wallet it ends up with, so it is not the wallet's.
    const observed = signatureHistoryEntry(106, "confirmed");
    const sender = syntheticAddress(7);
    const reassignedAccount = await associatedTokenAddress(
      PAYER,
      address(USDC_MINT),
      TOKEN_PROGRAM_ADDRESS
    );
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature: observed.signature,
        slot: 43,
        blockTime: 1700000000,
        accountKeys: [PAYER, WALLET_ADDRESS, SOURCE_TOKEN_ACCOUNT, reassignedAccount],
        instructions: [
          parsedTransferChecked({
            source: SOURCE_TOKEN_ACCOUNT,
            destination: reassignedAccount,
            mint: USDC_MINT,
            authority: sender,
            tokenAmount: { amount: "2500000", decimals: 6, uiAmountString: "2.5" },
          }),
        ],
        innerInstructions: [],
        preTokenBalances: [tokenBalance(2, sender, "2500000"), tokenBalance(3, PAYER, "0")],
        postTokenBalances: [
          tokenBalance(2, sender, "0"),
          tokenBalance(3, WALLET_ADDRESS, "2500000"),
        ],
      })
    );

    await expect(buildOnSandbox([observed])).resolves.toEqual([]);
  });

  it("records what a Token-2022 recipient can spend after a stated transfer fee", async () => {
    // transferCheckedWithFee used to be skipped, and the gross amount would overstate the deposit.
    const observed = signatureHistoryEntry(108, "confirmed");
    rpc.answer(
      "getTransaction",
      pyusdDepositResult({
        signature: observed.signature,
        type: "transferCheckedWithFee",
        extraInfo: { feeAmount: pyusdAmount("10000") },
        received: "1000000",
      })
    );

    await expect(buildOnSandbox([observed])).resolves.toMatchObject([
      { token: PYUSD_MINT, amount: "0.99", direction: "inbound" },
    ]);
  });

  // A send into another wallet of the project is recorded as that wallet's row, at what it can
  // spend: the sender's read carries that amount beside what left.
  it("carries what another project wallet receives on a send into its associated account", async () => {
    // At the body's slot: a durable read never steps past a body the history disagrees with.
    const observed = { ...signatureHistoryEntry(110, "finalized"), slot: 45n };
    rpc.answer(
      "getTransaction",
      pyusdDepositResult({
        signature: observed.signature,
        type: "transferCheckedWithFee",
        extraInfo: { feeAmount: pyusdAmount("10000") },
        received: "990000",
      })
    );

    const movements = await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      readObservedMovements(observed, {
        ...context,
        walletIdsByAddress: new Map([[SOURCE_TOKEN_ACCOUNT, "wal_sender"]]),
        receivingAddresses: new Set([WALLET_ADDRESS]),
      })
    );

    expect(movements).toMatchObject([
      {
        toWalletAddress: true,
        receivedAmount: "0.99",
        row: { direction: "outbound", amount: "1", destination_address: WALLET_ADDRESS },
      },
    ]);
  });

  it("records a Token-2022 transferChecked deposit as the recipient's balance gain", async () => {
    // A fee-bearing mint withholds the fee from the recipient, so the instruction's gross overstates it.
    const observed = signatureHistoryEntry(109, "confirmed");
    rpc.answer(
      "getTransaction",
      pyusdDepositResult({
        signature: observed.signature,
        type: "transferChecked",
        extraInfo: {},
        received: "990000",
      })
    );

    await expect(buildOnSandbox([observed])).resolves.toMatchObject([
      { token: PYUSD_MINT, amount: "0.99", direction: "inbound" },
    ]);
  });
});

// Two fee transfers into one account: the balance holds both fees, so each is priced from the
// mint's terms (100 bps, capped at 0.05), never left at its gross amount.
describe("buildObservedTransfersForSignatures: Token-2022 fees on a shared account", () => {
  const rpc = installClusterRpcStub();

  /** A Token-2022 transfer into the wallet; a plain `transfer` names neither mint nor decimals. */
  function transferInto(amount: string, type: "transfer" | "transferChecked"): JsonRpcResult {
    const info: Record<string, JsonRpcResult> =
      type === "transferChecked"
        ? { mint: PYUSD_MINT, tokenAmount: pyusdAmount(amount) }
        : { amount };
    return {
      program: "spl-token",
      programId: TOKEN_2022_PROGRAM_ADDRESS,
      parsed: {
        type,
        info: {
          source: SOURCE_TOKEN_ACCOUNT,
          destination: PYUSD_DESTINATION_TOKEN_ACCOUNT,
          authority: PAYER,
          ...info,
        },
      },
      stackHeight: 1,
    };
  }

  afterEach(() => {
    resetTransferFeeScheduleCache();
    clearEpochScheduleCacheForTests();
  });

  /** The two transfers into one account at slot 45 (epoch 0), and the mint's saved schedules. */
  function answerSharedAccountFees(
    signature: string,
    schedules: { older: { epoch: number; bps: number }; newer: { epoch: number; bps: number } },
    type: "transfer" | "transferChecked" = "transferChecked"
  ) {
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature,
        slot: 45,
        blockTime: 1700000000,
        accountKeys: [PAYER, WALLET_ADDRESS, SOURCE_TOKEN_ACCOUNT, PYUSD_DESTINATION_TOKEN_ACCOUNT],
        instructions: [transferInto("1000000", type), transferInto("10000000", type)],
        innerInstructions: [],
        preTokenBalances: [
          pyusdBalance(2, PAYER, "11000000"),
          pyusdBalance(3, WALLET_ADDRESS, "0"),
        ],
        // Under 1% capped at 0.05: 1 PYUSD pays 0.01 and 10 PYUSD pays 0.05.
        postTokenBalances: [
          pyusdBalance(2, PAYER, "0"),
          pyusdBalance(3, WALLET_ADDRESS, "10940000"),
        ],
      })
    );
    const terms = ({ epoch, bps }: { epoch: number; bps: number }) => ({
      epoch: BigInt(epoch),
      maximumFee: 50_000n,
      transferFeeBasisPoints: bps,
    });
    rpc.answer(
      "getAccountInfo",
      mintAccountInfoResult({
        decimals: 6,
        extensions: [
          extension("TransferFeeConfig", {
            transferFeeConfigAuthority: PAYER,
            withdrawWithheldAuthority: PAYER,
            withheldAmount: 0n,
            olderTransferFee: terms(schedules.older),
            newerTransferFee: terms(schedules.newer),
          }),
        ],
      })
    );
    rpc.answer("getEpochSchedule", {
      slotsPerEpoch: 432000,
      leaderScheduleSlotOffset: 432000,
      warmup: false,
      firstNormalEpoch: 0,
      firstNormalSlot: 0,
    });
  }

  it("records each transfer net of the fee the mint's terms charge", async () => {
    const observed = signatureHistoryEntry(112, "confirmed");
    answerSharedAccountFees(observed.signature, {
      older: { epoch: 0, bps: 100 },
      newer: { epoch: 0, bps: 100 },
    });

    const rows = await buildOnSandbox([observed]);

    expect(rows.map((row) => row.amount)).toEqual(["0.99", "9.95"]);
  });

  // The same transaction once the mint keeps only later schedules: its fees cannot be known, so
  // the movements are listed without amounts, never at fees that did not apply.
  it("leaves each amount unknown when the mint no longer keeps the transaction's schedule", async () => {
    const observed = signatureHistoryEntry(113, "confirmed");
    answerSharedAccountFees(observed.signature, {
      older: { epoch: 10, bps: 200 },
      newer: { epoch: 12, bps: 300 },
    });

    const rows = await buildOnSandbox([observed]);

    expect(rows.map((row) => row.amount)).toEqual([null, null]);
  });

  it("prices a plain Token-2022 transfer like a transferChecked", async () => {
    const observed = signatureHistoryEntry(115, "confirmed");
    answerSharedAccountFees(
      observed.signature,
      { older: { epoch: 0, bps: 100 }, newer: { epoch: 0, bps: 100 } },
      "transfer"
    );

    const rows = await buildOnSandbox([observed]);

    expect(rows.map((row) => row.amount)).toEqual(["0.99", "9.95"]);
  });

  // A mint closed since (or an address that holds none) cannot price its transfers: they are
  // listed without amounts, and the read does not fail, so a scan never stalls on them.
  it("leaves each amount unknown when no mint can be read at the address", async () => {
    const observed = signatureHistoryEntry(116, "confirmed");
    answerSharedAccountFees(observed.signature, {
      older: { epoch: 0, bps: 100 },
      newer: { epoch: 0, bps: 100 },
    });
    rpc.answer("getAccountInfo", { context: { slot: 50 }, value: null });

    const rows = await buildOnSandbox([observed]);

    expect(rows.map((row) => row.amount)).toEqual([null, null]);
  });

  // Settlement's floor for the 10 PYUSD transfer at instruction 1: the account gained 10.94, and
  // the other credit is at most its full 1, so this one left at least 9.94.
  it("bounds an unknown amount by the balance and the other credits at full value", async () => {
    const observed = signatureHistoryEntry(114, "finalized");
    answerSharedAccountFees(observed.signature, {
      older: { epoch: 10, bps: 200 },
      newer: { epoch: 12, bps: 300 },
    });

    const read = await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      readInboundAmountAt(observed.signature, 1, WALLET_ADDRESS)
    );

    expect(read).toEqual({
      kind: "moved",
      amount: null,
      atLeast: "9.94",
      movement: {
        sourceAddress: PAYER,
        slot: 45,
        fee: expect.any(Number),
        occurredAt: new Date(1700000000 * 1_000).toISOString(),
      },
    });
  });
});

// A transaction neither the history nor the body dates must never be stamped with the read time.
describe("readObservedMovements: unknown block time", () => {
  const rpc = installClusterRpcResponder();

  function answerUndatedDeposit(signature: string) {
    rpc.answer(
      "getTransaction",
      parsedTransactionResult({
        signature,
        slot: 46,
        blockTime: null,
        accountKeys: [PAYER, WALLET_ADDRESS],
        instructions: [
          parsedSystemTransfer({ source: PAYER, destination: WALLET_ADDRESS, lamports: 1_000_000 }),
        ],
        innerInstructions: [],
        preTokenBalances: [],
        postTokenBalances: [],
      })
    );
  }

  /** The finalized history entry `index`, dated by neither the history nor the body. */
  function undatedDeposit(index: number) {
    const entry = { ...signatureHistoryEntry(index, "finalized"), slot: 46n, blockTime: null };
    answerUndatedDeposit(entry.signature);
    return runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      readObservedMovements(entry, context)
    );
  }

  it("dates the movement with its block's time", async () => {
    rpc.respond("getBlockTime", () => ({ result: 1800000000 }));

    const movements = await undatedDeposit(110);

    const blockTime = new Date(1800000000 * 1_000).toISOString();
    expect(movements?.map(({ row }) => [row.created_at, row.block_time])).toEqual([
      [blockTime, blockTime],
    ]);
    expect(rpc.requests.find((request) => request.method === "getBlockTime")?.params).toEqual([46]);
  });

  it("fails the read when the block has no time yet", async () => {
    rpc.respond("getBlockTime", () => ({ result: null }));

    await expect(undatedDeposit(111)).rejects.toThrow("The transaction's block has no time yet");
  });
});

/** A captured `getTransaction` request's options: always sent, naming a commitment only below finalized. */
const transactionReadOptionsSchema = z.object({ commitment: z.string().optional() });

// The durable scan records what the history saw land, and SOL moved by either System transfer.
describe("readObservedMovements: finalized bodies", () => {
  const rpc = installClusterRpcResponder();

  function deposit(signature: string, slot: number, instruction: JsonRpcResult) {
    return parsedTransactionResult({
      signature,
      slot,
      blockTime: 1700000000,
      accountKeys: [PAYER, WALLET_ADDRESS],
      instructions: [instruction],
      innerInstructions: [],
      preTokenBalances: [],
      postTokenBalances: [],
    });
  }

  function read(entry: SignatureInfo) {
    return runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      readObservedMovements(entry, context)
    );
  }

  const transfer = parsedSystemTransfer({
    source: PAYER,
    destination: WALLET_ADDRESS,
    lamports: 1_000_000_000,
  });

  it("reads at finalized commitment and never records or caches a body that landed elsewhere", async () => {
    const entry = signatureHistoryEntry(120, "finalized");
    const bodies = [deposit(entry.signature, 119, transfer)];
    bodies.push(deposit(entry.signature, 120, transfer));
    rpc.respond("getTransaction", () => ({ result: bodies.shift() ?? null }));

    expect(await read(entry)).toBeNull();
    const movements = await read(entry);

    expect(movements?.map(({ row }) => row.amount)).toEqual(["1"]);
    const reads = rpc.requests.filter((request) => request.method === "getTransaction");
    expect(reads).toHaveLength(2);
    // Kit sends no commitment for finalized, the RPC's default; a confirmed read would name it.
    expect(
      reads.map((request) => transactionReadOptionsSchema.parse(request.params[1]).commitment)
    ).toEqual([undefined, undefined]);
  });

  it("evicts a cached body the history disagrees with, so the retry reaches the RPC", async () => {
    const entry = signatureHistoryEntry(122, "finalized");
    const bodies = [
      deposit(entry.signature, 121, transfer),
      deposit(entry.signature, 122, transfer),
    ];
    rpc.respond("getTransaction", () => ({ result: bodies.shift() ?? null }));

    // A read with no landing to check caches the slot-121 body.
    await runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
      readInboundAmountAt(entry.signature, 0, WALLET_ADDRESS)
    );
    const movements = await read(entry);

    expect(movements?.map(({ row }) => [row.slot, row.amount])).toEqual([[122, "1"]]);
    expect(rpc.requests.filter((request) => request.method === "getTransaction")).toHaveLength(2);
  });

  it("reads a payment's body at the slot its caller saw it land", async () => {
    const entry = signatureHistoryEntry(123, "finalized");
    const bodies = [
      deposit(entry.signature, 122, transfer),
      deposit(entry.signature, 123, transfer),
    ];
    rpc.respond("getTransaction", () => ({ result: bodies.shift() ?? null }));
    const readAt = () =>
      runInClusterScope({ projectId: null, environment: "sandbox" }, () =>
        readInboundAmountAt(entry.signature, 0, WALLET_ADDRESS, { slot: 123n })
      );

    expect(await readAt()).toEqual({ kind: "unread" });
    expect(await readAt()).toMatchObject({ kind: "moved", movement: { slot: 123 } });
  });

  it("records SOL moved by transferWithSeed", async () => {
    const entry = signatureHistoryEntry(121, "finalized");
    const seeded: JsonRpcResult = {
      program: "system",
      programId: "11111111111111111111111111111111",
      parsed: {
        type: "transferWithSeed",
        info: {
          source: PAYER,
          sourceBase: syntheticAddress(9),
          destination: WALLET_ADDRESS,
          lamports: 2_000_000_000,
          sourceSeed: "seed",
          sourceOwner: syntheticAddress(10),
        },
      },
    };
    rpc.answer("getTransaction", deposit(entry.signature, 121, seeded));

    const movements = await read(entry);

    expect(movements?.map(({ row }) => [row.direction, row.token, row.amount])).toEqual([
      ["inbound", SOL_MINT, "2"],
    ]);
  });
});
