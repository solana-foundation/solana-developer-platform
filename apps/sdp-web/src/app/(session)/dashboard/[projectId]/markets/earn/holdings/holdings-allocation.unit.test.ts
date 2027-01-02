import type { EarnCoreTokenTotal } from "@sdp/types/earn-core";
import {
  SOL_MINT,
  WELL_KNOWN_TOKENS,
  type WellKnownTokenSymbol,
  wellKnownMint,
} from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { earnStrategyReferenceKey } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import {
  estimatedHoldingsApy,
  type HoldingsAllocationBalance,
  type HoldingsAllocationWallet,
  type HoldingsShelfScope,
  type HoldingsSummaryPosition,
  heldVaultShareMints,
  holdingsEarnedPending,
  holdingsEarnedUsd,
  holdingsShelfScope,
  holdingsSummaryHints,
  isOpenVaultPosition,
  onShelfPositions,
  strategyPositionValue,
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
const OUSD_MINT = requiredMint("OUSD");
const UNKNOWN_MINT = "Unknown11111111111111111111111111111111111";
const ISSUED_MINT = "Issued11111111111111111111111111111111111111";
const SHARE_MINT = "Share1111111111111111111111111111111111111";
const UNRECORDED_SHARE_MINT = "ShareUnrecorded11111111111111111111111111111";

const mainnetUsdcVault = {
  depositMints: [USDC_MINT],
  provider: "kamino",
  providerReference: "vault-a",
  hostCluster: "mainnet-beta" as const,
  status: "active" as const,
  fundable: true,
  capabilities: { deposit: true, withdraw: true },
};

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

  function strategy(providerReference: string, totalsByToken: EarnCoreTokenTotal[]) {
    return {
      provider: "kamino",
      providerReference,
      label: providerReference,
      walletCount: 1,
      positionCount: 1,
      totalsByToken,
    };
  }

  /** A summary whose one strategy holds every token total. */
  function summary(totalsByToken: EarnCoreTokenTotal[], coverage: "complete" | "unknown") {
    return {
      costBasisCoverage: coverage,
      totalsByStrategy: totalsByToken.length === 0 ? [] : [strategy("vault-a", totalsByToken)],
      totalsByToken,
    };
  }

  it("uses the API net figures without summing individual position balances", () => {
    expect(
      holdingsEarnedUsd(
        summary([token(USDC_MINT, "-0.000002"), token(USDG_MINT, "0.000001")], "complete"),
        undefined
      )
    ).toBe("-0.000001");
    expect(holdingsEarnedUsd(summary([], "complete"), undefined)).toBe("0");
  });

  it("withholds the amount when cost basis, earnings, or dollar value is unknown", () => {
    expect(holdingsEarnedUsd(undefined, undefined)).toBeUndefined();
    expect(holdingsEarnedUsd(summary([], "unknown"), undefined)).toBeUndefined();
    for (const total of [token(USDC_MINT, null), token(UNKNOWN_MINT, "1")]) {
      expect(holdingsEarnedUsd(summary([total], "complete"), undefined)).toBeUndefined();
    }
  });

  it("leaves a strategy the shelf no longer lists out of the net return", () => {
    const totals = {
      costBasisCoverage: "complete" as const,
      totalsByStrategy: [
        strategy("vault-a", [token(USDC_MINT, "2")]),
        // Off the shelf, and unpriceable: it would withhold the figure if it counted.
        strategy("vault-gone", [token(UNKNOWN_MINT, "5")]),
      ],
      totalsByToken: [token(USDC_MINT, "2"), token(UNKNOWN_MINT, "5")],
    };

    expect(
      holdingsEarnedUsd(totals, new Set([earnStrategyReferenceKey("kamino", "vault-a")]))
    ).toBe("2");
    // Until the shelf can say, nothing leaves it.
    expect(holdingsEarnedUsd(totals, undefined)).toBeUndefined();
  });
});

describe("holdingsEarnedPending", () => {
  /** A token total as the API reads it right after a deposit settles: only `earned` withheld. */
  function settling(tokenMint = USDC_MINT): EarnCoreTokenTotal {
    return {
      tokenMint,
      walletCount: 1,
      positionCount: 1,
      unavailablePositionCount: 0,
      tokenValue: "150.000001",
      costBasis: "150",
      earned: null,
    };
  }
  const known: EarnCoreTokenTotal = { ...settling(USDG_MINT), earned: "0.000001" };
  // A movement still settling or a queued request open: the ledger cannot state the principal.
  const unsettled: EarnCoreTokenTotal = { ...settling(), costBasis: null };
  const unavailable: EarnCoreTokenTotal = {
    tokenMint: USDC_MINT,
    walletCount: 1,
    positionCount: 1,
    unavailablePositionCount: 1,
    costBasis: "150",
    earned: null,
  };

  /** A summary with one strategy per token total, `vault-0` onward. */
  function summary(
    totalsByToken: EarnCoreTokenTotal[],
    coverage: "complete" | "unknown" = "complete"
  ) {
    return {
      costBasisCoverage: coverage,
      totalsByStrategy: totalsByToken.map((total, index) => ({
        provider: "kamino",
        providerReference: `vault-${index}`,
        label: `vault-${index}`,
        walletCount: 1,
        positionCount: 1,
        totalsByToken: [total],
      })),
      totalsByToken,
    };
  }

  /** Strategy keys for `vault-*` references. */
  const vaults = (...references: string[]) =>
    new Set(references.map((reference) => earnStrategyReferenceKey("kamino", reference)));

  function pendingFor(
    read: ReturnType<typeof summary> | undefined,
    context: Omit<Parameters<typeof holdingsEarnedPending>[0], "summary" | "strategyKeys"> & {
      strategyKeys?: ReadonlySet<string>;
    } = {}
  ) {
    return holdingsEarnedPending({ summary: read, strategyKeys: undefined, ...context });
  }

  it("waits on earned while the API withholds it only for a movement that just settled", () => {
    expect(pendingFor(summary([settling()]))).toBe(true);
    // A known figure beside it still waits on the settling one.
    expect(pendingFor(summary([settling(), known]))).toBe(true);
    expect(holdingsEarnedUsd(summary([settling(), known]), undefined)).toBeUndefined();
  });

  it("leaves earned unavailable when a lasting reason withholds it", () => {
    expect(pendingFor(undefined)).toBe(false);
    expect(pendingFor(summary([known]))).toBe(false);
    expect(pendingFor(summary([settling()], "unknown"))).toBe(false);
    for (const total of [unsettled, unavailable, settling(UNKNOWN_MINT)]) {
      expect(pendingFor(summary([total]))).toBe(false);
      // A lasting reason beside a settling total keeps the figure unavailable.
      expect(pendingFor(summary([settling(), total]))).toBe(false);
    }
  });

  it("waits through a withheld summary unless the last certified one had a lasting reason", () => {
    // The carried summary predates the movement behind the targeted read, so one read while that
    // movement settled (a null cost basis) waits as well.
    for (const carried of [summary([known]), summary([settling()]), summary([unsettled])]) {
      expect(pendingFor(undefined, { lastCertified: carried })).toBe(true);
    }
    for (const lasting of [
      summary([unavailable]),
      summary([settling(UNKNOWN_MINT)]),
      summary([known], "unknown"),
    ]) {
      expect(pendingFor(undefined, { lastCertified: lasting })).toBe(false);
    }
    // A summary of its own decides, whatever the last certified one stated.
    expect(pendingFor(summary([unsettled]), { lastCertified: summary([known]) })).toBe(false);
  });

  it("counts only strategies the shelf lists", () => {
    const totals = summary([known, settling()]);

    expect(pendingFor(totals, { strategyKeys: vaults("vault-0") })).toBe(false);
    expect(pendingFor(totals, { strategyKeys: vaults("vault-1") })).toBe(true);
  });

  describe("while SDP moves money in a strategy", () => {
    // USDC held through two strategies: one states earned, a movement is unsettled in the other.
    // The API combines both into the token total, which states neither figure.
    const knownUsdc: EarnCoreTokenTotal = { ...settling(), earned: "0.000001" };
    const sharedToken = {
      ...summary([knownUsdc, unsettled]),
      totalsByToken: [{ ...unsettled, positionCount: 2, tokenValue: "300.000002" }],
    };

    it("waits on a missing cost basis in that strategy alone", () => {
      expect(pendingFor(sharedToken, { movingStrategyKeys: vaults("vault-1") })).toBe(true);
      expect(holdingsEarnedUsd(sharedToken, undefined)).toBeUndefined();
      // The strategy behind the missing cost basis is not the one moving, or nothing moves.
      expect(pendingFor(sharedToken, { movingStrategyKeys: vaults("vault-0") })).toBe(false);
      expect(pendingFor(sharedToken)).toBe(false);
      // Nothing waits where the read states every figure.
      expect(pendingFor(summary([known]), { movingStrategyKeys: vaults("vault-0") })).toBe(false);
    });

    it("keeps a lasting reason lasting", () => {
      for (const lasting of [
        summary([{ ...unavailable, costBasis: null }]),
        summary([{ ...unsettled, tokenMint: UNKNOWN_MINT }]),
        summary([unsettled], "unknown"),
      ]) {
        expect(pendingFor(lasting, { movingStrategyKeys: vaults("vault-0") })).toBe(false);
      }
    });

    it("ignores a strategy the shelf no longer lists", () => {
      const totals = summary([known, unsettled]);
      const movingStrategyKeys = vaults("vault-1");

      expect(pendingFor(totals, { movingStrategyKeys, strategyKeys: vaults("vault-0") })).toBe(
        false
      );
      expect(
        pendingFor(totals, { movingStrategyKeys, strategyKeys: vaults("vault-0", "vault-1") })
      ).toBe(true);
    });
  });
});

function wallet(
  balances: HoldingsAllocationBalance[] | undefined,
  id = "wallet-a",
  publicKey = `pk-${id}`
): HoldingsAllocationWallet {
  return { id, publicKey, balances };
}

function openPosition(overrides: Partial<HoldingsSummaryPosition>): HoldingsSummaryPosition {
  return {
    closedAt: null,
    custodyWalletId: "wallet-a",
    id: "position-a",
    provider: "kamino",
    providerReference: "vault-a",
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

const UNKNOWN_SHELF: HoldingsShelfScope = { strategyKeys: undefined, depositMints: undefined };

function summarize({
  positions,
  positionsAtWalletRead = [],
  shareMints = vocabulary(SHARE_MINT),
  shelf = UNKNOWN_SHELF,
  wallets,
}: {
  positions: HoldingsSummaryPosition[] | undefined;
  positionsAtWalletRead?: HoldingsSummaryPosition[];
  shareMints?: VaultShareMintVocabulary;
  shelf?: HoldingsShelfScope;
  wallets: HoldingsAllocationWallet[] | undefined;
}) {
  return summarizeHoldingsAllocation({
    positions,
    positionsAtWalletRead,
    shareMints,
    shelf,
    wallets,
  });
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

  // Anyone can send a wallet one unit of a strategy's shares.
  it.each(["0.000001", "60"])(
    "totals what SDP recorded beside %s shares no open position records, and says so",
    (uiAmount) => {
      const summary = summarize({
        wallets: [
          wallet([
            { mint: USDC_MINT, uiAmount: "500" },
            { mint: UNRECORDED_SHARE_MINT, uiAmount },
          ]),
        ],
        positions: [openPosition({ tokenValue: "100" })],
        shareMints: vocabulary(SHARE_MINT, UNRECORDED_SHARE_MINT),
      });

      expect(summary.availableCash).toBe("500");
      expect(summary.deployedValue).toBe("100");
      expect(summary.deployedAbsence).toBeUndefined();
      expect(summary.unrecordedShareMints).toEqual(new Set([UNRECORDED_SHARE_MINT]));
      expect(holdingsSummaryHints(summary).deployed).toBe(
        "DashboardMarkets.treasury.unrecordedSharesExcluded"
      );
    }
  );

  it("records shares by the positions read with the wallets, though one has closed since", () => {
    // Positions land before wallets as a withdrawal settles, so its shares still show here.
    const holding = { wallets: [wallet([{ mint: SHARE_MINT, uiAmount: "60" }])], positions: [] };
    const settling = summarize({
      ...holding,
      positionsAtWalletRead: [openPosition({ tokenValue: "100" })],
    });

    expect(settling.unrecordedShareMints).toEqual(new Set());
    expect(holdingsSummaryHints(settling).deployed).toBeUndefined();
    expect(summarize(holding).unrecordedShareMints).toEqual(new Set([SHARE_MINT]));
  });

  it("records the shares a first deposit just landed, which its position still reads as none", () => {
    const summary = summarize({
      wallets: [wallet([{ mint: SHARE_MINT, uiAmount: "60" }])],
      positions: [openPosition({ shares: "0", tokenValue: "0" })],
    });

    expect(summary.unrecordedShareMints).toEqual(new Set());
  });

  it("does not treat a CLOSED position as recording a held share mint", () => {
    // SDP's own shares have left, so these came from outside it.
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "500" },
          { mint: SHARE_MINT, uiAmount: "60" },
        ]),
      ],
      positions: [openPosition({ closedAt: "2026-08-20T00:00:00.000Z", tokenValue: "100" })],
    });

    expect(summary.deployedValue).toBe("0");
    expect(summary.unrecordedShareMints).toEqual(new Set([SHARE_MINT]));
  });

  it("names an unusable position value as unreadable, not as a shelf no one has read", () => {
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

    expect(summary.deployedValue).toBe("100");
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

describe("strategyPositionValue", () => {
  const strategy = { provider: "kamino", providerReference: "vault-a", shareMint: SHARE_MINT };
  const recorded = [openPosition({ tokenValue: "100" })];

  it("states what SDP recorded, whatever more a wallet holds", () => {
    const unrecorded = new Set([SHARE_MINT]);
    expect(strategyPositionValue(strategy, recorded, unrecorded)).toEqual({
      kind: "known",
      count: 1,
      value: "100",
      unit: { mint: USDC_MINT },
    });
    expect(strategyPositionValue(strategy, [], unrecorded)).toEqual({
      kind: "unrecorded",
      count: 0,
    });
  });

  it("states nothing while no one can say what it leaves out", () => {
    expect(strategyPositionValue(strategy, recorded, undefined)).toEqual({
      kind: "unread",
      count: 1,
    });
    expect(strategyPositionValue(strategy, [], undefined)).toEqual({ kind: "unread", count: 0 });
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

describe("a withdrawal pending with its provider", () => {
  const strategy = { provider: "kamino", providerReference: "vault-a", shareMint: SHARE_MINT };
  /** Every share is set aside, so the wallet itself holds none. */
  const leaving = (tokenValue?: string) =>
    openPosition({ shares: "0", tokenValue: "0", pendingExit: { tokenValue } });

  it("stays in its position, counted until it is paid", () => {
    expect(isOpenVaultPosition(leaving("100"))).toBe(true);
    expect(isOpenVaultPosition({ ...leaving("100"), closedAt: "2026-11-30T00:00:00Z" })).toBe(
      false
    );
    const positions = [leaving("100"), openPosition({ tokenValue: "20" })];
    expect(summarize({ wallets: [wallet([])], positions }).deployedValue).toBe("120");
    expect(strategyPositionValue(strategy, positions, new Set())).toEqual({
      kind: "known",
      count: 2,
      value: "120",
      unit: { mint: USDC_MINT },
    });
  });

  it("combines different USD stablecoins without naming the sum after either token", () => {
    const positions = [leaving("100"), openPosition({ tokenMint: USDG_MINT, tokenValue: "2" })];
    expect(strategyPositionValue(strategy, positions, new Set())).toEqual({
      kind: "known",
      count: 2,
      value: "102",
      unit: "USD",
    });
  });

  it("withholds a strategy total across incompatible units", () => {
    const other = openPosition({ tokenMint: SOL_MINT, tokenValue: "2" });
    expect(strategyPositionValue(strategy, [leaving("100"), other], new Set())).toEqual({
      kind: "unread",
      count: 2,
    });
    // A payout still to come is the reason to give first.
    expect(strategyPositionValue(strategy, [leaving(), other], new Set())).toEqual({
      kind: "awaitsPayout",
      count: 2,
    });
  });

  it("never reads 0 while its provider sets the amount when it pays", () => {
    expect(strategyPositionValue(strategy, [leaving()], new Set())).toEqual({
      kind: "awaitsPayout",
      count: 1,
    });
    // Nor does a total state only what is still held beside it.
    const positions = [leaving(), openPosition({ tokenValue: "20" })];
    expect(strategyPositionValue(strategy, positions, new Set())).toEqual({
      kind: "awaitsPayout",
      count: 2,
    });
    expect(summarize({ wallets: [wallet([])], positions })).toMatchObject({
      deployedValue: undefined,
      deployedAbsence: "awaitsPayout",
    });
  });

  it("names a balance no one could read ahead of a payout it also waits for", () => {
    const positions = [leaving(), openPosition({ tokenValue: undefined })];
    expect(strategyPositionValue(strategy, positions, new Set())).toEqual({
      kind: "unread",
      count: 2,
    });
    expect(summarize({ wallets: [wallet([])], positions }).deployedAbsence).toBe("unreadable");
  });

  it("leaves est. APY to what still earns, whether or not its own strategy states a rate", () => {
    const positions = [
      { ...leaving("100"), providerReference: "unrated" },
      openPosition({ tokenValue: "20" }),
    ];
    expect(
      estimatedHoldingsApy({ positions, strategies: [{ ...strategy, currentApy: "0.04" }] })
    ).toBe("0.04");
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
    // Every position and wallet read, so it is the shelf the figure waits on.
    expect(holdingsSummaryHints(summary).deployed).toBe(
      "DashboardMarkets.treasury.summaryDepositCashPending"
    );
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

describe("the project's shelf", () => {
  const ON_SHELF = earnStrategyReferenceKey("kamino", "vault-a");
  const OFF_SHELF_SHARE_MINT = "ShareOffShelf111111111111111111111111111111";
  const offShelf = openPosition({
    id: "position-off",
    providerReference: "vault-gone",
    shareMint: OFF_SHELF_SHARE_MINT,
    tokenValue: "50",
  });
  const shelf = () => ({
    strategyKeys: new Set([ON_SHELF]),
    depositMints: new Set([USDC_MINT]),
  });

  it("leaves a holding it no longer lists out of In strategies", () => {
    const summary = summarize({
      wallets: [wallet([{ mint: USDC_MINT, uiAmount: "10" }])],
      positions: [openPosition({ tokenValue: "100" }), offShelf],
      shareMints: vocabulary(SHARE_MINT, OFF_SHELF_SHARE_MINT),
      shelf: shelf(),
    });

    expect(summary.deployedValue).toBe("100");
    expect(summary.offShelfPositionIds).toEqual(new Set(["position-off"]));
  });

  it("still counts its shares as recorded, so the total stays certified", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "10" },
          { mint: OFF_SHELF_SHARE_MINT, uiAmount: "5" },
        ]),
      ],
      positions: [openPosition({ tokenValue: "100" }), offShelf],
      shareMints: vocabulary(SHARE_MINT, OFF_SHELF_SHARE_MINT),
      shelf: shelf(),
    });

    expect(summary.unrecordedShareMints?.size).toBe(0);
    expect(summary.deployedValue).toBe("100");
  });

  it("moves nothing off while it cannot say", () => {
    const summary = summarize({
      wallets: [wallet([])],
      positions: [openPosition({ tokenValue: "100" }), offShelf],
      shareMints: vocabulary(SHARE_MINT, OFF_SHELF_SHARE_MINT),
    });

    expect(summary.offShelfPositionIds).toBeUndefined();
    expect(summary.deployedValue).toBe("150");
  });

  it("counts only stablecoins the Mainnet picker can use for a deposit", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "10" },
          { mint: USDG_MINT, uiAmount: "5" },
          { mint: OUSD_MINT, uiAmount: "4" },
          { mint: ISSUED_MINT, uiAmount: "20", usdPrice: 1 },
        ]),
      ],
      positions: [],
      shelf: holdingsShelfScope("mainnet-beta", [mainnetUsdcVault], false),
    });

    expect(summary.depositableCash).toBe("15");
    expect(summary.availableCash).toBe("39");
  });

  it("counts direct funding for a purchase that settles later", () => {
    const summary = summarize({
      wallets: [
        wallet([
          { mint: USDC_MINT, uiAmount: "10" },
          { mint: USDG_MINT, uiAmount: "5" },
        ]),
      ],
      positions: [],
      shelf: holdingsShelfScope(
        "mainnet-beta",
        [{ ...mainnetUsdcVault, provider: "wisdomtree" }],
        false
      ),
    });

    expect(summary.availableCash).toBe("15");
    expect(summary.depositableCash).toBe("10");
  });

  it("states no stablecoins to deposit while the deposit mints are unread", () => {
    const summary = summarize({
      wallets: [wallet([{ mint: USDC_MINT, uiAmount: "10" }])],
      positions: [],
      shelf: { strategyKeys: undefined, depositMints: undefined },
    });

    expect(summary.availableCash).toBe("10");
    expect(summary.depositableCash).toBeUndefined();
  });
});

describe("holdingsShelfScope", () => {
  it("takes allowlisted swap sources and a strategy's own deposit mint on Mainnet", () => {
    const ousdVault = {
      ...mainnetUsdcVault,
      depositMints: [OUSD_MINT],
      provider: "veda",
      providerReference: "vault-b",
    };
    expect(holdingsShelfScope("mainnet-beta", [mainnetUsdcVault, ousdVault], false)).toEqual({
      strategyKeys: new Set([
        earnStrategyReferenceKey("kamino", "vault-a"),
        earnStrategyReferenceKey("veda", "vault-b"),
      ]),
      depositMints: new Set([
        USDC_MINT,
        USDG_MINT,
        requiredMint("PYUSD"),
        requiredMint("USDT"),
        OUSD_MINT,
      ]),
    });
  });

  it("takes only the Sandbox strategy's deposit mint even with mainnet rows present", () => {
    const usdc = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;
    const devnetVault = {
      ...mainnetUsdcVault,
      depositMints: [usdc],
      hostCluster: "devnet" as const,
    };
    expect(
      holdingsShelfScope("devnet", [devnetVault, mainnetUsdcVault], false).depositMints
    ).toEqual(new Set([usdc]));
  });

  it("withholds the funding mints from an unread or failed shelf", () => {
    expect(holdingsShelfScope("mainnet-beta", undefined, false)).toEqual({
      strategyKeys: undefined,
      depositMints: undefined,
    });
    // A failed read's rows are stale, so they scope nothing.
    expect(holdingsShelfScope("mainnet-beta", [mainnetUsdcVault], true)).toEqual({
      strategyKeys: undefined,
      depositMints: undefined,
    });
  });

  it("offers no funding mints when the shelf has no strategy open for deposits", () => {
    expect(holdingsShelfScope("mainnet-beta", [], false).depositMints).toEqual(new Set());
    const withdrawOnly = { ...mainnetUsdcVault, capabilities: { deposit: false, withdraw: true } };
    expect(holdingsShelfScope("mainnet-beta", [withdrawOnly], false).depositMints).toEqual(
      new Set()
    );
  });
});

describe("onShelfPositions", () => {
  const positions = [openPosition({ id: "a" }), openPosition({ id: "b" })];

  it("returns the same array while nothing is off the shelf", () => {
    expect(onShelfPositions(positions, undefined)).toBe(positions);
    expect(onShelfPositions(positions, new Set())).toBe(positions);
  });

  it("drops the positions off the shelf", () => {
    expect(onShelfPositions(positions, new Set(["b"]))).toEqual([positions[0]]);
  });
});
