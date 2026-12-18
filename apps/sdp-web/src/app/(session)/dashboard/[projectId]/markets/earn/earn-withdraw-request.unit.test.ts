import type { EarnVaultPosition } from "@sdp/types/earn";
import type { Operation } from "@sdp/types/operations";
import { describe, expect, it } from "vitest";
import { testEarnOperation } from "@/test/earn-operations";
import { EARN_SLIPPAGE_RANGE_BPS, type EarnSlippageChoice, earnSlippageBps } from "./earn-slippage";
import {
  defaultWithdrawalSlippageBps,
  type EarnWithdrawLimit,
  type EarnWithdrawRequestInput,
  earnPositionOutgoing,
  earnWithdrawalRecoveryRequest,
  earnWithdrawalRequest,
  earnWithdrawLimit,
  earnWithdrawMax,
  exceedsFree,
} from "./earn-withdraw-request";

const TOKEN = "usdc-mint";
const INTERMEDIATE = "wylds-mint";

type LimitPosition = Parameters<typeof earnWithdrawLimit>[0];
type RequestPosition = Parameters<typeof earnWithdrawalRecoveryRequest>[1];

const PAR_INTERMEDIATE = {
  mint: INTERMEDIATE,
  amount: "5",
  withdrawableAmount: "4",
  tokenValue: "5",
} as const satisfies EarnVaultPosition["parIntermediate"];

const POSITION: RequestPosition = {
  id: "position-1",
  provider: "veda",
  custodyWalletId: "wallet-1",
  tokenMint: TOKEN,
};

describe("earnWithdrawLimit", () => {
  it.each<{ name: string; position: LimitPosition; expected: EarnWithdrawLimit }>([
    {
      name: "a Redeem takes the intermediate that is free",
      position: { tokenMint: TOKEN, shares: "0", parIntermediate: PAR_INTERMEDIATE },
      expected: {
        unit: "intermediate",
        mint: INTERMEDIATE,
        free: "4",
        freeIsAll: false,
        freeShares: undefined,
      },
    },
    {
      name: "a Redeem with no intermediate held frees nothing",
      position: { tokenMint: TOKEN, shares: "3" },
      expected: {
        unit: "intermediate",
        mint: undefined,
        free: undefined,
        freeIsAll: false,
        freeShares: undefined,
      },
    },
    {
      name: "with no token value it counts in shares, only the free ones",
      position: { tokenMint: TOKEN, shares: "3", withdrawableShares: "1" },
      expected: { unit: "shares", mint: undefined, free: "1", freeIsAll: false, freeShares: "1" },
    },
    {
      name: "with no token value and every share free, Max is the whole position",
      position: { tokenMint: TOKEN, shares: "3", withdrawableShares: "3" },
      expected: { unit: "shares", mint: undefined, free: "3", freeIsAll: true, freeShares: "3" },
    },
    {
      name: "with every share free it takes the whole token value",
      position: { tokenMint: TOKEN, shares: "3", withdrawableShares: "3", tokenValue: "10.00" },
      expected: { unit: "token", mint: TOKEN, free: "10.00", freeIsAll: true, freeShares: "3" },
    },
    {
      name: "partly locked, it takes the free shares' value, floored at the value's scale",
      position: { tokenMint: TOKEN, shares: "3", withdrawableShares: "1", tokenValue: "10.00" },
      expected: { unit: "token", mint: TOKEN, free: "3.33", freeIsAll: false, freeShares: "1" },
    },
    {
      // 10 × 1.5 / 2.25 is 6.6666666…: floored, never rounded up past what is free.
      name: "partly locked, it floors across share and value scales",
      position: {
        tokenMint: TOKEN,
        shares: "2.25",
        withdrawableShares: "1.5",
        tokenValue: "10.000000",
      },
      expected: {
        unit: "token",
        mint: TOKEN,
        free: "6.666666",
        freeIsAll: false,
        freeShares: "1.5",
      },
    },
    {
      name: "unread free shares free nothing",
      position: { tokenMint: TOKEN, shares: "3", tokenValue: "10.00" },
      expected: {
        unit: "token",
        mint: TOKEN,
        free: undefined,
        freeIsAll: false,
        freeShares: undefined,
      },
    },
    {
      name: "unread shares free nothing",
      position: { tokenMint: TOKEN, withdrawableShares: "1", tokenValue: "10.00" },
      expected: { unit: "token", mint: TOKEN, free: undefined, freeIsAll: false, freeShares: "1" },
    },
    {
      name: "a figure that isn't a decimal frees nothing",
      position: { tokenMint: TOKEN, shares: "three", withdrawableShares: "1", tokenValue: "10.00" },
      expected: { unit: "token", mint: TOKEN, free: undefined, freeIsAll: false, freeShares: "1" },
    },
  ])("$name", ({ position, expected }) => {
    const source = expected.unit === "intermediate" ? "intermediate" : "shares";
    expect(earnWithdrawLimit(position, source)).toStrictEqual(expected);
  });
});

describe("earnWithdrawMax", () => {
  const limit = (changes: Partial<EarnWithdrawLimit>): EarnWithdrawLimit => ({
    unit: "token",
    mint: TOKEN,
    free: "10.00",
    freeIsAll: true,
    freeShares: "3",
    ...changes,
  });

  it("asks for the whole position while every share is free", () => {
    expect(earnWithdrawMax(limit({}))).toStrictEqual({
      amount: "10.00",
      max: { kind: "all", shares: "3" },
    });
  });

  it("asks for exactly the free shares while some are locked", () => {
    expect(
      earnWithdrawMax(limit({ free: "3.33", freeIsAll: false, freeShares: "1" }))
    ).toStrictEqual({ amount: "3.33", max: { kind: "shares", shares: "1" } });
  });

  it("offers no Max for a token amount whose free shares didn't read", () => {
    expect(
      earnWithdrawMax(limit({ free: "3.33", freeIsAll: false, freeShares: undefined }))
    ).toBeUndefined();
  });

  it("sends a Redeem's amount as shown", () => {
    expect(
      earnWithdrawMax(
        limit({ unit: "intermediate", mint: INTERMEDIATE, free: "4", freeIsAll: false })
      )
    ).toStrictEqual({ amount: "4", max: undefined });
  });

  it("sends free shares as shown, and the whole position once every share is free", () => {
    const shares = limit({ unit: "shares", mint: undefined, free: "1", freeShares: "1" });
    expect(earnWithdrawMax({ ...shares, freeIsAll: false })).toStrictEqual({
      amount: "1",
      max: { kind: "shares", shares: "1" },
    });
    expect(earnWithdrawMax(shares)).toStrictEqual({
      amount: "1",
      max: { kind: "all", shares: "1" },
    });
  });

  it("offers no Max while what is free is unread, zero or not a decimal", () => {
    expect(earnWithdrawMax(limit({ free: undefined }))).toBeUndefined();
    expect(earnWithdrawMax(limit({ free: "0" }))).toBeUndefined();
    expect(earnWithdrawMax(limit({ free: "0.00" }))).toBeUndefined();
    expect(earnWithdrawMax(limit({ free: "ten" }))).toBeUndefined();
  });
});

describe("exceedsFree", () => {
  it.each<[amount: string, free: string | undefined, exceeds: boolean]>([
    ["3.34", "3.33", true],
    ["5", "3.33", true],
    ["3.33", "3.33", false],
    ["3.330", "3.33", false],
    ["1", "3.33", false],
    ["1", undefined, false],
    ["", "3.33", false],
    ["0", "3.33", false],
    ["abc", "3.33", false],
    ["5", "unread", false],
  ])("%s against %s free is %s", (amount, free, exceeds) => {
    expect(exceedsFree(amount, free)).toBe(exceeds);
  });
});

describe("earnPositionOutgoing", () => {
  type WithdrawAmount = Extract<Operation["intent"], { kind: "earn.withdraw" }>["amount"];

  function withdrawal(
    id: string,
    amount: WithdrawAmount,
    changes: Partial<Operation> = {},
    positionId = "position-1"
  ): Operation {
    return testEarnOperation({
      id,
      kind: "earn.withdraw",
      status: "submitted",
      intent: { kind: "earn.withdraw", positionId, amount },
      ...changes,
    });
  }

  const token = (value: string, mint = TOKEN): WithdrawAmount => ({ kind: "token", mint, value });

  it("adds up the position's withdrawals on their way out in the mint", () => {
    const operations = [
      withdrawal("queued", token("2"), { status: "queued" }),
      withdrawal("signing", token("0.25"), { status: "awaiting_signature" }),
      withdrawal("settling", token("1.5"), { status: "settling" }),
      // Named by its recorded position: SDP read a discovered holding as position-1.
      withdrawal(
        "recorded",
        token("1"),
        {
          result: {
            positionId: "position-1",
            signature: null,
            source: { walletId: "wallet-1" },
            settledAmount: null,
            settlementOutcome: null,
          },
        },
        "discovered-1"
      ),
    ];
    expect(earnPositionOutgoing(operations, "position-1", TOKEN)).toBe("4.75");
  });

  it("ignores ended withdrawals, preparations, deposits and other positions", () => {
    const operations = [
      withdrawal("moving", token("2")),
      withdrawal("done", token("100"), { status: "completed" }),
      withdrawal("failed", token("100"), { status: "failed" }),
      withdrawal("cancelled", token("100"), { status: "cancelled" }),
      withdrawal("prepared", token("100"), { status: "prepared" }),
      withdrawal("elsewhere", token("100"), {}, "position-2"),
      // No amount in the mint, but on another position, so the sum still holds.
      withdrawal("elsewhere-all", { kind: "all" }, {}, "position-2"),
      testEarnOperation({ status: "submitted" }),
    ];
    expect(earnPositionOutgoing(operations, "position-1", TOKEN)).toBe("2");
  });

  it("states no sum when one on its way out names no amount in the mint", () => {
    const moving = withdrawal("moving", token("2"));
    expect(
      earnPositionOutgoing([moving, withdrawal("all", { kind: "all" })], "position-1", TOKEN)
    ).toBeUndefined();
    expect(
      earnPositionOutgoing(
        [moving, withdrawal("shares", { kind: "shares", value: "1" })],
        "position-1",
        TOKEN
      )
    ).toBeUndefined();
    expect(
      earnPositionOutgoing(
        [moving, withdrawal("other-mint", token("1", "other-mint"))],
        "position-1",
        TOKEN
      )
    ).toBeUndefined();
  });

  it("states no sum when none is on its way out or the mint is unknown", () => {
    const done = withdrawal("done", token("2"), { status: "completed" });
    expect(earnPositionOutgoing([done], "position-1", TOKEN)).toBeUndefined();
    expect(earnPositionOutgoing([], "position-1", TOKEN)).toBeUndefined();
    expect(earnPositionOutgoing(undefined, "position-1", TOKEN)).toBeUndefined();
    expect(
      earnPositionOutgoing([withdrawal("moving", token("2"))], "position-1", undefined)
    ).toBeUndefined();
  });
});

describe("defaultWithdrawalSlippageBps", () => {
  it("uses the provider policy only when the strategy is missing from discovery", () => {
    expect(defaultWithdrawalSlippageBps("kamino", undefined)).toBeUndefined();
    expect(defaultWithdrawalSlippageBps("ondo", undefined)).toBe(50);
    expect(defaultWithdrawalSlippageBps("hastra", null)).toBeUndefined();
  });

  it("presets no tolerance for a vault exit, which applies no minimum by default", () => {
    expect(defaultWithdrawalSlippageBps("veda", undefined)).toBeUndefined();
    expect(defaultWithdrawalSlippageBps("jupiter_lend", undefined)).toBeUndefined();
    expect(
      defaultWithdrawalSlippageBps("veda", { quoteRequired: true, defaultToleranceBps: null })
    ).toBeUndefined();
    expect(
      defaultWithdrawalSlippageBps("ondo", { quoteRequired: true, defaultToleranceBps: 50 })
    ).toBe(50);
  });
});

describe("earnWithdrawalRequest", () => {
  const input = (changes: Partial<EarnWithdrawRequestInput>): EarnWithdrawRequestInput => ({
    source: "shares",
    amount: "5",
    max: undefined,
    unit: "token",
    slippageBps: 50,
    route: undefined,
    ...changes,
  });

  function bps(choice: EarnSlippageChoice): number {
    const value = earnSlippageBps(choice, EARN_SLIPPAGE_RANGE_BPS);
    if (value === undefined) throw new Error("Not a tolerance the API accepts");
    return value;
  }

  it("asks for a token amount, keyed by every input that shapes it", () => {
    const { intent, fingerprint } = earnWithdrawalRequest("project-1", POSITION, input({}));
    expect(intent).toStrictEqual({
      kind: "earn.withdraw",
      positionId: "position-1",
      amount: { kind: "token", mint: TOKEN, value: "5" },
      slippageBps: 50,
    });
    expect(fingerprint).toBe(
      '["project-1","prepare","withdraw","position-1","wallet-1","usdc-mint",false,"5",false,"token","50",null]'
    );
  });

  it("pays out in another stablecoin, keyed by it, and keeps every other key as it was", () => {
    const { intent, fingerprint } = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ payoutMint: "usdt-mint" })
    );
    expect(intent.payoutMint).toBe("usdt-mint");
    expect(fingerprint).toBe(
      '["project-1","prepare","withdraw","position-1","wallet-1","usdc-mint",false,"5",false,"token","50",null,"usdt-mint"]'
    );
    const same = earnWithdrawalRequest("project-1", POSITION, input({ payoutMint: TOKEN }));
    expect(same.intent).not.toHaveProperty("payoutMint");
    expect(same.fingerprint).toBe(
      earnWithdrawalRequest("project-1", POSITION, input({})).fingerprint
    );
  });

  it("asks for a shares amount when the value didn't read", () => {
    const { intent, fingerprint } = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ amount: "1.5", unit: "shares" })
    );
    expect(intent.amount).toStrictEqual({ kind: "shares", value: "1.5" });
    expect(fingerprint).toBe(
      '["project-1","prepare","withdraw","position-1","wallet-1","usdc-mint",false,"1.5",false,"shares","50",null]'
    );
  });

  it("asks for the whole position for Max while every share is free", () => {
    const { intent, fingerprint } = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ amount: "10.00", max: { kind: "all" } })
    );
    expect(intent.amount).toStrictEqual({ kind: "all" });
    expect(fingerprint).toBe(
      '["project-1","prepare","withdraw","position-1","wallet-1","usdc-mint",false,null,true,"token","50",null]'
    );
  });

  it("asks for exactly the free shares for Max while some are locked", () => {
    const { intent, fingerprint } = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ amount: "3.33", max: { kind: "shares", shares: "1" } })
    );
    expect(intent.amount).toStrictEqual({ kind: "shares", value: "1" });
    expect(fingerprint).toBe(
      '["project-1","prepare","withdraw","position-1","wallet-1","usdc-mint",false,"1",false,"shares","50",null]'
    );
  });

  it("redeems the intermediate held, keyed by its mint", () => {
    const { intent, fingerprint } = earnWithdrawalRequest(
      "project-1",
      { ...POSITION, parIntermediate: PAR_INTERMEDIATE },
      input({ source: "intermediate", amount: "4", unit: "intermediate", slippageBps: undefined })
    );
    expect(intent.amount).toStrictEqual({ kind: "intermediate", mint: INTERMEDIATE, value: "4" });
    expect(fingerprint).toBe(
      '["project-1","prepare","withdraw","position-1","wallet-1","wylds-mint",true,"4",false,"token",null,null]'
    );
  });

  it("refuses a Redeem from a position that holds no intermediate", () => {
    expect(() =>
      earnWithdrawalRequest(
        "project-1",
        POSITION,
        input({ source: "intermediate", amount: "4", unit: "intermediate" })
      )
    ).toThrow("This position holds nothing to redeem.");
  });

  it("names a route only when one is taken, and keys it", () => {
    const unnamed = earnWithdrawalRequest("project-1", POSITION, input({}));
    const named = earnWithdrawalRequest("project-1", POSITION, input({ route: "provider_order" }));
    expect(unnamed.intent).not.toHaveProperty("route");
    expect(named.intent).toStrictEqual({ ...unnamed.intent, route: "provider_order" });
    expect(named.fingerprint).toBe(
      '["project-1","prepare","withdraw","position-1","wallet-1","usdc-mint",false,"5",false,"token","50","provider_order"]'
    );
    expect(named.fingerprint).not.toBe(unnamed.fingerprint);
  });

  it("keys the tolerance sent, so the 0.5% preset and a typed 0.5 are one request", () => {
    const preset = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ slippageBps: bps({ kind: "preset", bps: 50 }) })
    );
    const typed = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ slippageBps: bps({ kind: "custom", text: "0.5" }) })
    );
    const padded = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ slippageBps: bps({ kind: "custom", text: "0.50%" }) })
    );
    const other = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ slippageBps: bps({ kind: "custom", text: "0.51" }) })
    );
    expect(typed.fingerprint).toBe(preset.fingerprint);
    expect(padded.fingerprint).toBe(preset.fingerprint);
    expect(typed.intent).toStrictEqual(preset.intent);
    expect(other.fingerprint).not.toBe(preset.fingerprint);
  });

  it("keys Max's free shares as the same shares typed, so they are one request", () => {
    const max = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ amount: "3.33", max: { kind: "shares", shares: "1" } })
    );
    const typed = earnWithdrawalRequest(
      "project-1",
      POSITION,
      input({ amount: "1", unit: "shares" })
    );
    expect(typed.fingerprint).toBe(max.fingerprint);
    expect(typed.intent).toStrictEqual(max.intent);
  });

  it("claims a new key for any other change", () => {
    const base = earnWithdrawalRequest("project-1", POSITION, input({})).fingerprint;
    const changed = [
      earnWithdrawalRequest("project-2", POSITION, input({})),
      earnWithdrawalRequest(undefined, POSITION, input({})),
      earnWithdrawalRequest("project-1", { ...POSITION, id: "position-2" }, input({})),
      earnWithdrawalRequest("project-1", { ...POSITION, custodyWalletId: "wallet-2" }, input({})),
      earnWithdrawalRequest("project-1", { ...POSITION, tokenMint: "other-mint" }, input({})),
      earnWithdrawalRequest("project-1", POSITION, input({ amount: "6" })),
      earnWithdrawalRequest("project-1", POSITION, input({ unit: "shares" })),
      earnWithdrawalRequest("project-1", POSITION, input({ max: { kind: "all" } })),
      earnWithdrawalRequest("project-1", POSITION, input({ slippageBps: 100 })),
      earnWithdrawalRequest("project-1", POSITION, input({ route: "solver_queue" })),
    ].map((request) => request.fingerprint);
    expect(new Set([base, ...changed]).size).toBe(changed.length + 1);
  });
});

describe("earnWithdrawalRecoveryRequest", () => {
  it("asks for All at the default tolerance, under the key the withdraw form's All claims", () => {
    const policy = { quoteRequired: true, defaultToleranceBps: 50 } as const;
    const recovery = earnWithdrawalRecoveryRequest("project-1", POSITION, undefined, policy);
    expect(recovery.intent).toStrictEqual({
      kind: "earn.withdraw",
      positionId: "position-1",
      amount: { kind: "all" },
      slippageBps: 50,
    });
    expect(recovery.fingerprint).toBe(
      '["project-1","prepare","withdraw","position-1","wallet-1","usdc-mint",false,null,true,"token","50",null]'
    );
    const all = earnWithdrawalRequest("project-1", POSITION, {
      source: "shares",
      amount: "10.00",
      max: { kind: "all" },
      unit: "token",
      slippageBps: 50,
      route: undefined,
    });
    expect(all).toStrictEqual(recovery);
  });

  it("asks for All with no tolerance for a vault exit that applies no minimum", () => {
    const recovery = earnWithdrawalRecoveryRequest("project-1", POSITION);
    expect(recovery.intent).toStrictEqual({
      kind: "earn.withdraw",
      positionId: "position-1",
      amount: { kind: "all" },
    });
  });

  it("names the exit taken after SDP refused the one it tried", () => {
    const { intent, fingerprint } = earnWithdrawalRecoveryRequest(
      "project-1",
      POSITION,
      "solver_queue"
    );
    expect(intent.route).toBe("solver_queue");
    expect(JSON.parse(fingerprint)).toStrictEqual([
      "project-1",
      "prepare",
      "withdraw",
      "position-1",
      "wallet-1",
      "usdc-mint",
      false,
      null,
      true,
      "token",
      null,
      "solver_queue",
    ]);
  });
});
