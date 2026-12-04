import { runInClusterScope } from "@sdp/rpc/scope";
import type { SignatureInfo } from "@sdp/rpc/solana";
import { formatDecimalAmount } from "@sdp/solana/amount";
import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { address } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installClusterRpcStub, type JsonRpcResult } from "@/test/helpers/cluster-rpc";
import {
  parsedSystemTransfer,
  parsedTokenBalance,
  parsedTransactionResult,
  parsedTransferChecked,
  signatureHistoryEntry,
  syntheticAddress,
} from "@/test/helpers/parsed-transactions";
import { associatedTokenAddress } from "@/test/helpers/token-mints";
import { buildObservedTransfersForSignatures } from "./observed-transfers";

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
});
