import { SPL_TOKEN_PROGRAMS, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { ASSOCIATED_TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda } from "@solana-program/token";
import { describe, expect, it } from "vitest";
import {
  failedBalanceCheck,
  LIGHTHOUSE_PROGRAM_ADDRESS,
  payoutSwapBalanceCheck,
} from "./payout-balance-check";

const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const PAYER = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const USDC = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;
const TOKEN_PROGRAM = SPL_TOKEN_PROGRAMS["spl-token"];
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

const bytes = (instruction: { data: string }) => [...Buffer.from(instruction.data, "base64")];

describe("payoutSwapBalanceCheck", () => {
  it("snapshots the owner's balance before the exit and checks the change after the swap", async () => {
    const check = await payoutSwapBalanceCheck({
      owner: OWNER,
      payer: PAYER,
      tokenMint: USDC,
      tokenProgram: TOKEN_PROGRAM,
      memoryId: 7,
    });
    const [tokenAccount] = await findAssociatedTokenPda({
      owner: address(OWNER),
      mint: address(USDC),
      tokenProgram: address(TOKEN_PROGRAM),
    });
    const [memory, bump] = await getProgramDerivedAddress({
      programAddress: address(LIGHTHOUSE_PROGRAM_ADDRESS),
      seeds: ["memory", getAddressEncoder().encode(address(PAYER)), new Uint8Array([7])],
    });

    const [createAccount, write] = check.before;
    const [assertDelta, close] = check.after;
    expect(check.before).toHaveLength(2);
    expect(check.after).toHaveLength(2);

    // CreateIdempotent for the owner's deposit-token account, paid by the payer.
    expect(createAccount?.programAddress).toBe(ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
    expect(createAccount?.accounts).toEqual([
      { address: PAYER, role: 3 },
      { address: tokenAccount, role: 1 },
      { address: OWNER, role: 0 },
      { address: USDC, role: 0 },
      { address: SYSTEM_PROGRAM, role: 0 },
      { address: TOKEN_PROGRAM, role: 0 },
    ]);
    expect(createAccount && bytes(createAccount)).toEqual([1]);

    // MemoryWrite { id 7, bump, offset 0, AccountData { offset 64, length 8 } }.
    expect(write?.programAddress).toBe(LIGHTHOUSE_PROGRAM_ADDRESS);
    expect(write?.accounts).toEqual([
      { address: LIGHTHOUSE_PROGRAM_ADDRESS, role: 0 },
      { address: SYSTEM_PROGRAM, role: 0 },
      { address: PAYER, role: 3 },
      { address: memory, role: 1 },
      { address: tokenAccount, role: 0 },
    ]);
    expect(write && bytes(write)).toEqual([0, 7, bump, 0, 0, 64, 0, 8, 0]);

    // AssertAccountDelta, Data { a 0, b 64, U64 { value: 0i128, >= } }: the balance didn't fall.
    expect(assertDelta?.accounts).toEqual([
      { address: memory, role: 0 },
      { address: tokenAccount, role: 0 },
    ]);
    expect(assertDelta && bytes(assertDelta)).toEqual([
      4,
      4,
      1,
      0,
      64,
      6,
      ...new Array(16).fill(0),
      4,
    ]);

    // MemoryClose { id 7, bump }: the rent goes back to the payer.
    expect(close?.accounts).toEqual([
      { address: LIGHTHOUSE_PROGRAM_ADDRESS, role: 0 },
      { address: PAYER, role: 3 },
      { address: memory, role: 1 },
    ]);
    expect(close && bytes(close)).toEqual([1, 7, bump]);
  });

  it("gives each memory id its own account, so concurrent withdrawals don't share one", async () => {
    const memoryOf = async (memoryId: number) =>
      (
        await payoutSwapBalanceCheck({
          owner: OWNER,
          payer: PAYER,
          tokenMint: USDC,
          tokenProgram: TOKEN_PROGRAM,
          memoryId,
        })
      ).before[1]?.accounts[3]?.address;
    expect(await memoryOf(1)).not.toBe(await memoryOf(2));
  });
});

describe("failedBalanceCheck", () => {
  const invoke = `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} invoke [1]`;
  const success = `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} success`;
  const failed = `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed: custom program error: 0x1900`;

  it("matches a failure of the delta assertion, Lighthouse's second invocation", () => {
    expect(failedBalanceCheck([invoke, success, invoke, failed])).toBe(true);
  });

  it("ignores a failure of the memory write, such as its rent running short", () => {
    expect(
      failedBalanceCheck([
        invoke,
        `Program ${LIGHTHOUSE_PROGRAM_ADDRESS} failed: custom program error: 0x1`,
      ])
    ).toBe(false);
    expect(failedBalanceCheck([invoke, success, invoke, success, invoke, failed])).toBe(false);
  });

  it("is false when Lighthouse never failed", () => {
    expect(failedBalanceCheck([invoke, success])).toBe(false);
  });
});
