import type { CustomerLedger } from "@sdp/types/earn-core";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import type { EarnCustomerMembership } from "@/db/repositories/earn-customer-page.repository";
import { earnCustomerTotals } from "./customer-totals";

const USDC = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
const USDG = WELL_KNOWN_TOKENS.USDG.mints.devnet.address;

const membership: EarnCustomerMembership = {
  wallets: [
    { ownerAddress: "live", status: "active" },
    { ownerAddress: "pending", status: "active" },
    { ownerAddress: "watched", status: "active" },
    { ownerAddress: "closed", status: "closed" },
    { ownerAddress: "untracked", status: "closed" },
  ],
  strategies: { active: [], closed: [], all: [] },
};

function record(overrides: Partial<CustomerLedger> & Pick<CustomerLedger, "id">): CustomerLedger {
  return {
    tracked: true,
    ownerAddress: "closed",
    provider: "veda",
    providerReference: "vault",
    label: "Vault",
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

const live = { id: "live", ownerAddress: "live", tokenMint: USDC };
const watched = { id: "watched", ownerAddress: "watched", tokenMint: USDG };

describe("earnCustomerTotals", () => {
  it("sums each view over its member wallets, mint by mint", () => {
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
        record({ id: "exit-b", deposits: null, withdrawals: "3", earned: "-0.25" }),
        record({
          id: "exit-c",
          tokenMint: USDG,
          deposits: "7",
          withdrawals: "7.5",
          earned: "0.5",
        }),
        record({
          id: "untracked",
          ownerAddress: "untracked",
          tokenMint: USDG,
          tracked: false,
          deposits: null,
          withdrawals: null,
          earned: null,
        }),
        record({
          id: "unlisted",
          ownerAddress: "unlisted",
          deposits: "100",
          withdrawals: "100",
          earned: "100",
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
      membership
    );
    expect(totals).toEqual({
      active: {
        walletCount: 3,
        deposits: [{ tokenMint: USDC, value: "14" }],
        withdrawals: [{ tokenMint: USDC, value: "2" }],
        earned: [
          { tokenMint: USDG, value: null },
          { tokenMint: USDC, value: null },
        ],
        strategies: [],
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
        strategies: [],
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
        strategies: [],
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
      record({ id: "other", tokenMint: USDG, earned: "2" }),
    ];
    const totals = earnCustomerTotals([...settled, ...records], holdings, new Map(), membership);
    expect(totals.all.earned).toEqual([
      { tokenMint: USDG, value: "2" },
      { tokenMint: USDC, value: null },
    ]);
  });
});
