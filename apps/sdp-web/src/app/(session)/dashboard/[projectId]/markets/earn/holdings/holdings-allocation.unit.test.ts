import type { EarnCoreTokenTotal } from "@sdp/types/earn-core";
import { SOL_MINT, type WellKnownTokenSymbol, wellKnownMint } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import {
  estimatedHoldingsApy,
  type HoldingsAllocationBalance,
  type HoldingsAllocationPosition,
  type HoldingsAllocationWallet,
  heldVaultShareMints,
  holdingsEarnedUsd,
  isOpenVaultPosition,
  summarizeHoldingsAllocation,
  type VaultShareMintVocabulary,
} from "./holdings-allocation";

function requiredMint(symbol: WellKnownTokenSymbol): string {
  const mint = wellKnownMint(symbol, "mainnet-beta");
  if (!mint) throw new Error(`Missing mainnet mint for ${symbol}`);
  return mint;
}

const USDC_MINT = requiredMint("USDC");
const USDG_MINT = requiredMint("USDG");
const UNKNOWN_MINT = "Unknown11111111111111111111111111111111111";
const ISSUED_MINT = "Issued11111111111111111111111111111111111111";
const SHARE_MINT = "Share1111111111111111111111111111111111111";
const UNRECORDED_SHARE_MINT = "ShareUnrecorded11111111111111111111111111111";

describe("holdingsEarnedUsd", () => {
  function token(tokenMint: string, earned: string | null): EarnCoreTokenTotal {
    return {
      tokenMint,
      earned,
      costBasis: earned === null ? null : "0.5",
      walletCount: 1,
      positionCount: 1,
      unavailablePositionCount: 0,
    };
  }

  it("uses the API net figures without summing individual position balances", () => {
    expect(
      holdingsEarnedUsd({
        costBasisCoverage: "complete",
        totalsByToken: [token(USDC_MINT, "-0.000002"), token(USDG_MINT, "0.000001")],
      })
    ).toBe("-0.000001");
    expect(holdingsEarnedUsd({ costBasisCoverage: "complete", totalsByToken: [] })).toBe("0");
  });

  it("withholds the amount when cost basis, earnings, or dollar value is unknown", () => {
    expect(holdingsEarnedUsd(undefined)).toBeUndefined();
    expect(holdingsEarnedUsd({ costBasisCoverage: "unknown", totalsByToken: [] })).toBeUndefined();
    for (const total of [token(USDC_MINT, null), token(UNKNOWN_MINT, "1")]) {
      expect(
        holdingsEarnedUsd({ costBasisCoverage: "complete", totalsByToken: [total] })
      ).toBeUndefined();
    }
  });
});

function wallet(
  balances: HoldingsAllocationBalance[] | undefined,
  id = "wallet-a",
  publicKey = `pk-${id}`
): HoldingsAllocationWallet {
  return { id, publicKey, balances };
}

function openPosition(overrides: Partial<HoldingsAllocationPosition>): HoldingsAllocationPosition {
  return {
    closedAt: null,
    custodyWalletId: "wallet-a",
    shareMint: SHARE_MINT,
    shares: "10",
    tokenMint: USDC_MINT,
    tokenValue: "1",
    ...overrides,
  };
}

/** Catalogue known and whole, which is the default precondition. */
function vocabulary(...known: string[]): VaultShareMintVocabulary {
  return { known: new Set(known), complete: true };
}

function summarize({
  positions,
  shareMints = vocabulary(SHARE_MINT),
  wallets,
}: {
  positions: HoldingsAllocationPosition[] | undefined;
  shareMints?: VaultShareMintVocabulary;
  wallets: HoldingsAllocationWallet[] | undefined;
}) {
  return summarizeHoldingsAllocation({ positions, shareMints, wallets });
}

describe("summarizeHoldingsAllocation figures", () => {
  it("totals multi-wallet cash and multi-position value", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "1200.50" },
          // A SOL gas balance is not treasury cash.
          { mint: SOL_MINT, uiAmount: "3.5" },
        ]),
        wallet(
          [
            { mint: USDG_MINT, uiAmount: "800" },
            // Nor is a token nothing can price at a dollar.
            { mint: UNKNOWN_MINT, uiAmount: "42" },
          ],
          "wallet-b"
        ),
      ],
      positions: [
        openPosition({ tokenValue: "999.5" }),
        openPosition({ custodyWalletId: "wallet-b", tokenMint: USDG_MINT, tokenValue: "3000" }),
        // Zero shares and closed positions are not part of the rendered set.
        openPosition({ shares: "0", tokenValue: "77" }),
        openPosition({ closedAt: "2026-08-20T00:00:00.000Z", tokenValue: "88" }),
      ],
    });

    expect(summary.availableCash).toBe("2000.5");
    expect(summary.deployedValue).toBe("3999.5");
  });

  it("counts an SDP-issued stablecoin the static catalogue cannot know", () => {
    // The API prices everything it treats as USD-stable at exactly 1, issued
    // tokens included. Dropping those silently understated the float, and a
    // wallet holding only them read a real $0 as an empty treasury.
    const summary = summarize({
      wallets: [
        wallet([
          { mint: ISSUED_MINT, uiAmount: "1000000", usdPrice: 1 },
          { mint: USDC_MINT, uiAmount: "100" },
          // Priced, but not at a dollar: not cash.
          { mint: UNKNOWN_MINT, uiAmount: "5", usdPrice: 173.42 },
        ]),
      ],
      positions: [],
    });

    expect(summary.availableCash).toBe("1000100");
  });

  it("does not count one on-chain wallet twice when it has several custody rows", () => {
    // Org-level and project-level configs both describe one address, and the
    // balance read keys off the address, so both rows carry the same balances.
    const balances: HoldingsAllocationBalance[] = [
      { mint: USDC_MINT, uiAmount: "500" },
      { mint: SHARE_MINT, uiAmount: "60" },
    ];
    const summary = summarize({
      wallets: [
        wallet(balances, "wallet-org", "pk-shared"),
        wallet(balances, "wallet-project", "pk-shared"),
      ],
      // Recorded against ONE row id, as positions always are.
      positions: [openPosition({ custodyWalletId: "wallet-org", tokenValue: "100" })],
    });

    expect(summary.availableCash).toBe("500");
    // And the sibling row's shares are not read as an unrecorded holding.
    expect(summary.deployedValue).toBe("100");
    expect(summary.unrecordedShareMints?.size).toBe(0);
  });

  it("makes both figures unavailable when any wallet balance cannot be read", () => {
    // An unread wallet may hold a receipt token with no recorded position, so
    // the recorded sum cannot be certified as the total. Unreadable is not empty.
    const summary = summarize({
      wallets: [wallet([{ mint: USDC_MINT, uiAmount: "500" }]), wallet(undefined, "wallet-b")],
      positions: [openPosition({ tokenValue: "125.25" })],
    });

    expect(summary.availableCash).toBeUndefined();
    expect(summary.deployedValue).toBeUndefined();
    expect(summary.unrecordedShareMints).toBeUndefined();
  });

  it("certifies nothing with no wallet inventory at all", () => {
    const summary = summarize({
      wallets: undefined,
      positions: [openPosition({ tokenValue: "125.25" })],
    });

    expect(summary.availableCash).toBeUndefined();
    expect(summary.deployedValue).toBeUndefined();
    expect(summary.unrecordedShareMints).toBeUndefined();
  });

  it("makes cash unavailable when a stable balance is malformed", () => {
    const summary = summarize({
      wallets: [wallet([{ mint: USDC_MINT, uiAmount: "12,5" }])],
      positions: [],
    });

    expect(summary.availableCash).toBeUndefined();
  });

  it("makes deployed unavailable when an open position cannot be hydrated", () => {
    const summary = summarize({
      wallets: [wallet([{ mint: USDC_MINT, uiAmount: "500" }])],
      positions: [openPosition({ tokenValue: undefined }), openPosition({ tokenValue: "40" })],
    });

    expect(summary.availableCash).toBe("500");
    expect(summary.deployedValue).toBeUndefined();
  });

  it("makes deployed unavailable when an open position value is malformed", () => {
    const summary = summarize({
      wallets: [wallet([{ mint: USDC_MINT, uiAmount: "500" }])],
      positions: [openPosition({ tokenValue: "12,5" })],
    });

    expect(summary.deployedValue).toBeUndefined();
  });

  it("makes deployed unavailable rather than pricing a non-USD-stable position at $1", () => {
    const summary = summarize({
      wallets: [wallet([])],
      positions: [openPosition({ tokenMint: SOL_MINT, tokenValue: "10" })],
    });

    expect(summary.deployedValue).toBeUndefined();
  });

  it("makes deployed unavailable when a wallet holds shares no open position records", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "500" },
          { mint: UNRECORDED_SHARE_MINT, uiAmount: "60" },
        ]),
      ],
      positions: [openPosition({ tokenValue: "100" })],
      shareMints: vocabulary(SHARE_MINT, UNRECORDED_SHARE_MINT),
    });

    expect(summary.availableCash).toBe("500");
    expect(summary.deployedValue).toBeUndefined();
    expect(summary.unrecordedShareMints).toEqual(new Set([UNRECORDED_SHARE_MINT]));
  });

  it("does not treat a CLOSED position as recording a held share mint", () => {
    // The wallet still holds the receipt for a position SDP has marked closed,
    // so the exit did not actually complete and the total is not knowable.
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "500" },
          { mint: SHARE_MINT, uiAmount: "60" },
        ]),
      ],
      positions: [openPosition({ closedAt: "2026-08-20T00:00:00.000Z", tokenValue: "100" })],
    });

    expect(summary.deployedValue).toBeUndefined();
    expect(summary.deployedAbsence).toBe("unreconciled");
    expect(summary.unrecordedShareMints).toEqual(new Set([SHARE_MINT]));
  });

  it("names an unusable position value as unreadable, not as a reconciliation gap", () => {
    const summary = summarize({
      wallets: [wallet([{ mint: USDC_MINT, uiAmount: "500" }])],
      positions: [openPosition({ tokenValue: undefined })],
    });

    expect(summary.deployedAbsence).toBe("unreadable");
  });

  it("does not let one wallet's position cover another wallet's holding of the same mint", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "500" },
          { mint: SHARE_MINT, uiAmount: "60" },
        ]),
        wallet([{ mint: SHARE_MINT, uiAmount: "25" }], "wallet-b"),
      ],
      positions: [openPosition({ custodyWalletId: "wallet-a", tokenValue: "100" })],
    });

    expect(summary.deployedValue).toBeUndefined();
    expect(summary.unrecordedShareMints).toEqual(new Set([SHARE_MINT]));
  });

  it("totals deployed when every held share mint has an open position behind it", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "300" },
          { mint: SHARE_MINT, uiAmount: "60" },
        ]),
      ],
      positions: [openPosition({ tokenValue: "100" })],
    });

    expect(summary.deployedValue).toBe("100");
  });

  it("propagates failed reads as unavailable on both sides", () => {
    const summary = summarize({ wallets: undefined, positions: undefined });

    expect(summary.availableCash).toBeUndefined();
    expect(summary.deployedValue).toBeUndefined();
  });

  it("reports real zeros for a readable empty treasury", () => {
    const summary = summarize({ wallets: [wallet([])], positions: [] });

    expect(summary.availableCash).toBe("0");
    expect(summary.deployedValue).toBe("0");
  });
});

describe("estimatedHoldingsApy", () => {
  it("weights estimated APY by each open position value", () => {
    const position = (providerReference: string, tokenValue: string) => ({
      ...openPosition({ tokenValue }),
      provider: "kamino",
      providerReference,
    });
    expect(
      estimatedHoldingsApy({
        positions: [position("vault-a", "100"), position("vault-b", "300")],
        strategies: [
          { provider: "kamino", providerReference: "vault-a", currentApy: "0.04" },
          { provider: "kamino", providerReference: "vault-b", currentApy: "0.08" },
        ],
      })
    ).toBe("0.07");
  });

  it("keeps estimated APY unavailable when any live input is incomplete", () => {
    expect(
      estimatedHoldingsApy({
        positions: [
          {
            ...openPosition({ tokenValue: "100" }),
            provider: "kamino",
            providerReference: "missing-rate",
          },
        ],
        strategies: [{ provider: "kamino", providerReference: "another-vault" }],
      })
    ).toBeUndefined();
  });
});

describe("a par intermediate left by a cancelled request", () => {
  const WYLDS_MINT = "wYLDS111111111111111111111111111111111111111";
  const residual = openPosition({
    shares: "0",
    tokenValue: "0",
    parIntermediate: { mint: WYLDS_MINT, amount: "2000", tokenValue: "2000" },
  });

  it("keeps a position with no shares open while its intermediate remains", () => {
    expect(isOpenVaultPosition(residual)).toBe(true);
    expect(isOpenVaultPosition(openPosition({ shares: "0", tokenValue: "0" }))).toBe(false);
  });

  it("counts it as deployed and never again as cash, even at a $1 price", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "50" },
          { mint: WYLDS_MINT, uiAmount: "2000", usdPrice: 1 },
        ]),
      ],
      positions: [residual, openPosition({ tokenValue: "100" })],
    });

    expect(summary.deployedValue).toBe("2100");
    expect(summary.availableCash).toBe("50");
  });

  it("nets it out of the owning wallet only, never another wallet's same mint", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "50" },
          { mint: WYLDS_MINT, uiAmount: "2000", usdPrice: 1 },
        ]),
        wallet([{ mint: WYLDS_MINT, uiAmount: "500", usdPrice: 1 }], "wallet-b"),
      ],
      positions: [residual],
    });

    expect(summary.deployedValue).toBe("2000");
    expect(summary.availableCash).toBe("550");
  });

  it("nets only the recorded amount, and never below zero", () => {
    const summary = summarize({
      wallets: [
        wallet([{ mint: WYLDS_MINT, uiAmount: "2500.5", usdPrice: 1 }]),
        wallet([{ mint: WYLDS_MINT, uiAmount: "1500", usdPrice: 1 }], "wallet-b"),
      ],
      positions: [residual, { ...residual, custodyWalletId: "wallet-b" }],
    });

    expect(summary.availableCash).toBe("500.5");
  });

  it("nets once per address when several custody rows describe the wallet", () => {
    const balances: HoldingsAllocationBalance[] = [
      { mint: USDC_MINT, uiAmount: "50" },
      { mint: WYLDS_MINT, uiAmount: "2000", usdPrice: 1 },
    ];
    const summary = summarize({
      wallets: [
        wallet(balances, "wallet-org", "pk-shared"),
        wallet(balances, "wallet-project", "pk-shared"),
      ],
      positions: [{ ...residual, custodyWalletId: "wallet-org" }],
    });

    expect(summary.availableCash).toBe("50");
  });

  it("makes cash unavailable when the recorded amount is malformed", () => {
    const summary = summarize({
      wallets: [
        wallet([{ mint: WYLDS_MINT, uiAmount: "2000", usdPrice: 1 }]),
        wallet([{ mint: USDC_MINT, uiAmount: "10" }], "wallet-b"),
      ],
      positions: [
        openPosition({
          shares: "0",
          tokenValue: "0",
          parIntermediate: { mint: WYLDS_MINT, amount: "2,000", tokenValue: "2000" },
        }),
      ],
    });

    expect(summary.availableCash).toBeUndefined();
  });

  it("makes estimated APY unavailable rather than stating a rate for it", () => {
    expect(
      estimatedHoldingsApy({
        positions: [{ ...residual, provider: "hastra", providerReference: "prime" }],
        strategies: [{ provider: "hastra", providerReference: "prime", currentApy: "0.07" }],
      })
    ).toBeUndefined();
  });
});

describe("zero-balance share accounts", () => {
  // An emptied share account can outlive its position, and this payload
  // appends the SOL row at zero, so a zero row is a shape to handle rather
  // than an upstream invariant to lean on.
  it("is not a holding, so a fully exited treasury still totals", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "500" },
          { mint: SHARE_MINT, uiAmount: "0" },
        ]),
      ],
      positions: [],
    });

    expect(summary.availableCash).toBe("500");
    expect(summary.deployedValue).toBe("0");
  });

  it("treats a trailing-zero form as zero and a dust amount as held", () => {
    expect(
      heldVaultShareMints(wallet([{ mint: SHARE_MINT, uiAmount: "0.000" }]), new Set([SHARE_MINT]))
    ).toEqual([]);
    expect(
      heldVaultShareMints(
        wallet([{ mint: SHARE_MINT, uiAmount: "0.000001" }]),
        new Set([SHARE_MINT])
      )
    ).toEqual([SHARE_MINT]);
  });

  it("treats an unparseable amount as held, since it is not evidence of empty", () => {
    expect(
      heldVaultShareMints(wallet([{ mint: SHARE_MINT, uiAmount: "1,5" }]), new Set([SHARE_MINT]))
    ).toEqual([SHARE_MINT]);
  });

  it("distinguishes unreadable balances from an empty wallet", () => {
    expect(heldVaultShareMints(wallet(undefined), new Set([SHARE_MINT]))).toBeUndefined();
    expect(heldVaultShareMints(wallet([]), new Set([SHARE_MINT]))).toEqual([]);
  });
});

describe("an incomplete share-mint vocabulary", () => {
  // The catalogue is the only witness that a token with no position row is a
  // receipt, so while it is not whole no deployed figure can be certified.
  const incomplete: VaultShareMintVocabulary = { known: new Set([SHARE_MINT]), complete: false };

  it("makes the deployed figure unavailable even when every position reads", () => {
    const summary = summarize({
      wallets: [wallet([{ mint: USDC_MINT, uiAmount: "500" }])],
      positions: [openPosition({ tokenValue: "100" })],
      shareMints: incomplete,
    });

    expect(summary.availableCash).toBe("500");
    expect(summary.deployedValue).toBeUndefined();
    expect(summary.unrecordedShareMints).toBeUndefined();
  });

  it("never reports a fully deployed wallet as an idle float", () => {
    // Positions read succeeds and is EMPTY while the catalogue is unavailable
    // and the wallet holds receipts: the fabrication this guard exists for.
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "500" },
          { mint: SHARE_MINT, uiAmount: "60" },
        ]),
      ],
      positions: [],
      shareMints: incomplete,
    });

    expect(summary.deployedValue).toBeUndefined();
  });
});
