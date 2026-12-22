import type { CustomerLedger } from "@sdp/types/earn-core";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { earnCustomerTotals } from "./customer-totals";

const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const USDG = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;

function record(overrides: Partial<CustomerLedger> & Pick<CustomerLedger, "id">): CustomerLedger {
  return {
    tracked: true,
    ownerAddress: "closed",
    provider: "veda",
    providerReference: "vault-a",
    label: "Vault A",
    tokenMint: USDC,
    deposits: "0",
    withdrawals: "0",
    earned: "0",
    pending: false,
    firstActivity: null,
    lastActivity: null,
    ...overrides,
  };
}

const vaultB = { providerReference: "vault-b", label: "Vault B" };
const vaultC = { providerReference: "vault-c", label: "Vault C", tokenMint: USDG };

function strategyTotal(providerReference: string, label: string, tokenMint: string) {
  const counts = { walletCount: 1, positionCount: 1 };
  const token = { tokenMint, unavailablePositionCount: 0, costBasis: null, earned: null };
  return {
    provider: "veda",
    providerReference,
    label,
    ...counts,
    totalsByToken: [{ ...token, ...counts }],
  };
}

const live = {
  id: "live",
  ownerAddress: "live",
  provider: "veda",
  providerReference: "vault-a",
  tokenMint: USDC,
};
const watched = {
  id: "watched",
  ownerAddress: "watched",
  provider: "veda",
  providerReference: "vault-c",
  tokenMint: USDG,
};

describe("earnCustomerTotals", () => {
  it("totals each view over its own wallets, mint by mint", () => {
    const totals = earnCustomerTotals(
      [
        record({ id: "live", ownerAddress: "live", deposits: "10", withdrawals: "2", earned: "1" }),
        record({
          id: "pending",
          ownerAddress: "pending",
          deposits: "4",
          earned: "9",
          pending: true,
        }),
        record({ id: "exit-a", deposits: "5", withdrawals: "6", earned: "1" }),
        record({ id: "exit-b", ...vaultB, deposits: null, withdrawals: "3", earned: "-0.25" }),
        record({ id: "exit-c", ...vaultC, deposits: "7", withdrawals: "7.5", earned: "0.5" }),
        record({
          id: "untracked",
          ...vaultC,
          ownerAddress: "untracked",
          tracked: false,
          deposits: null,
          withdrawals: null,
          earned: null,
        }),
      ],
      [live, watched],
      new Map([
        ["live", { shares: "8", withdrawableShares: "8", tokenValue: "9" }],
        [
          "watched",
          {
            shares: "0",
            withdrawableShares: "0",
            tokenValue: "0",
            parIntermediate: { mint: USDC, amount: "3", withdrawableAmount: "3", tokenValue: "3" },
          },
        ],
      ]),
      [strategyTotal("vault-a", "Vault A", USDC), strategyTotal("vault-c", "Vault C", USDG)]
    );
    const strategy = (name: "A" | "B" | "C", tokenMint: string, walletCount: number) => ({
      provider: "veda",
      providerReference: `vault-${name.toLowerCase()}`,
      label: `Vault ${name}`,
      tokenMint,
      walletCount,
    });
    expect(totals).toEqual({
      active: {
        walletCount: 3,
        deposits: [{ tokenMint: USDC, value: "14" }],
        withdrawals: [{ tokenMint: USDC, value: "2" }],
        earned: [
          { tokenMint: USDG, value: null },
          { tokenMint: USDC, value: null },
        ],
        strategies: [strategy("A", USDC, 2), strategy("C", USDG, 1)],
        parIntermediatePositionCount: 1,
      },
      closed: {
        walletCount: 2,
        deposits: [
          { tokenMint: USDG, value: "7" },
          { tokenMint: USDC, value: null },
        ],
        withdrawals: [
          { tokenMint: USDG, value: "7.5" },
          { tokenMint: USDC, value: "9" },
        ],
        earned: [
          { tokenMint: USDG, value: null },
          { tokenMint: USDC, value: "0.75" },
        ],
        strategies: [strategy("A", USDC, 1), strategy("B", USDC, 1), strategy("C", USDG, 2)],
        parIntermediatePositionCount: 0,
      },
      all: {
        walletCount: 5,
        deposits: [
          { tokenMint: USDG, value: "7" },
          { tokenMint: USDC, value: null },
        ],
        withdrawals: [
          { tokenMint: USDG, value: "7.5" },
          { tokenMint: USDC, value: "11" },
        ],
        earned: [
          { tokenMint: USDG, value: null },
          { tokenMint: USDC, value: null },
        ],
        strategies: [strategy("A", USDC, 3), strategy("C", USDG, 3), strategy("B", USDC, 1)],
        parIntermediatePositionCount: 1,
      },
    });
  });

  it.each([
    { reason: "a pending record", records: [record({ id: "x", pending: true })], holdings: [] },
    { reason: "an untracked record", records: [record({ id: "x", tracked: false })], holdings: [] },
    {
      reason: "a record without earnings",
      records: [record({ id: "x", earned: null })],
      holdings: [],
    },
    { reason: "an open holding with no record", records: [], holdings: [live] },
  ])("withholds earnings in the mint of $reason only", ({ records, holdings }) => {
    const settled = [
      record({ id: "settled", earned: "1" }),
      record({ id: "other", ...vaultC, earned: "2" }),
    ];
    const totals = earnCustomerTotals([...settled, ...records], holdings, new Map(), []);
    expect(totals.all.earned).toEqual([
      { tokenMint: USDG, value: "2" },
      { tokenMint: USDC, value: null },
    ]);
  });
});
