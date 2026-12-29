import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { describe, expect, it } from "vitest";
import type { EarnVaultDepositAvailability } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-deposit-availability";
import { earnDepositAvailabilityLabel } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import { getMessages, type MessageKey } from "@/i18n/messages";
import { type TranslationValues, translate } from "@/i18n/translate";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { HoldingsStrategyPosition } from "./holdings-allocation";
import {
  HOLDINGS_AVAILABILITY_LABELS,
  type HoldingsStrategy,
  type HoldingsStrategyQuery,
  type HoldingsStrategyRow,
  holdingsStrategyFilterOptions,
  holdingsStrategyRows,
  listHoldingsStrategies,
  offeredHoldingsStrategyQuery,
  strategyTvlUsd,
} from "./holdings-strategy-list";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function strategy(overrides: Partial<HoldingsStrategy> = {}): HoldingsStrategy {
  return {
    ...earnStrategyParticipation("kamino"),
    id: "strategy-steakhouse",
    provider: "kamino",
    providerReference: "vault-steakhouse",
    name: "Steakhouse USDC",
    sourceKind: "defi",
    depositMints: [USDC],
    shareMint: "share-steakhouse",
    apyType: "variable",
    currentApy: "0.062",
    liquidityTerm: "instant",
    riskMetadata: { tvlUsd: 12_000_000 },
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "devnet",
    fundable: true,
    feeSponsored: false,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    capabilities: { deposit: true, withdraw: true, depositEligibilityOnboarding: null },
    ...overrides,
  };
}

function position(overrides: Partial<HoldingsStrategyPosition> = {}): HoldingsStrategyPosition {
  return {
    provider: "kamino",
    providerReference: "vault-steakhouse",
    closedAt: null,
    custodyWalletId: "wallet-1",
    shareMint: "share-steakhouse",
    shares: "10",
    tokenMint: USDC,
    tokenValue: "125.25",
    ...overrides,
  };
}

const SHELF = [
  strategy(),
  strategy({
    id: "strategy-allez",
    providerReference: "vault-allez",
    name: "Allez USDC",
    shareMint: "share-allez",
    currentApy: "0.041",
    riskMetadata: { tvlUsd: 25_000_000 },
  }),
  strategy({
    ...earnStrategyParticipation("veda"),
    id: "strategy-fund",
    provider: "veda",
    providerReference: "vault-fund",
    name: "Treasury Fund",
    sourceKind: "rwa",
    shareMint: "share-fund",
    currentApy: undefined,
    riskMetadata: undefined,
    liquidityTerm: "delayed",
    redemptionDelayDays: 7,
  }),
  // Sandbox's mainnet preview: another cluster's shelf.
  strategy({
    id: "strategy-mainnet",
    providerReference: "vault-mainnet",
    name: "Alpha Vault",
    shareMint: "share-mainnet",
    currentApy: "0.09",
    riskMetadata: { tvlUsd: 40_000_000 },
    hostCluster: "mainnet-beta",
    fundable: false,
  }),
];

const rows = (
  context: Partial<Parameters<typeof holdingsStrategyRows>[1]> = {}
): HoldingsStrategyRow[] =>
  holdingsStrategyRows(SHELF, {
    cluster: "devnet",
    positions: [position()],
    unrecordedShareMints: new Set(),
    ...context,
  });

const names = (listed: readonly HoldingsStrategyRow[]) => listed.map((row) => row.strategy.name);

describe("HOLDINGS_AVAILABILITY_LABELS", () => {
  const messages = getMessages("en");
  const t = (key: MessageKey, values?: TranslationValues) => translate(messages, key, values);

  it("words every reason a row offers no Deposit", () => {
    const reason = (availability: Exclude<EarnVaultDepositAvailability, "available">) =>
      earnDepositAvailabilityLabel(
        availability,
        HOLDINGS_AVAILABILITY_LABELS,
        { provider: "kamino", hostCluster: "mainnet-beta" },
        t
      );

    expect({
      cluster_unavailable: reason("cluster_unavailable"),
      strategy_unavailable: reason("strategy_unavailable"),
      environment_unavailable: reason("environment_unavailable"),
      region_unavailable: reason("region_unavailable"),
      access_unavailable: reason("access_unavailable"),
      provider_not_configured: reason("provider_not_configured"),
      provider_disabled: reason("provider_disabled"),
    }).toEqual({
      cluster_unavailable: "Mainnet only",
      strategy_unavailable: "Not taking deposits",
      environment_unavailable: "Sandbox only",
      region_unavailable: "Not available in your region",
      access_unavailable: "Couldn't check access",
      provider_not_configured: "Provider not set up",
      provider_disabled: "Not taking deposits",
    });
    // A provider that deposits in production only names that side instead.
    expect(t(HOLDINGS_AVAILABILITY_LABELS.production_only)).toBe("Production only");
  });
});

describe("strategyTvlUsd", () => {
  it("reads a usable dollar figure as a decimal and anything else as unknown", () => {
    expect(strategyTvlUsd({ riskMetadata: { tvlUsd: 12_345_678.9 } })).toBe("12345678.9");
    expect(strategyTvlUsd({ riskMetadata: { tvlUsd: 0 } })).toBe("0");
    for (const tvlUsd of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1e21]) {
      expect(strategyTvlUsd({ riskMetadata: { tvlUsd } })).toBeUndefined();
    }
    expect(strategyTvlUsd({ riskMetadata: undefined })).toBeUndefined();
  });
});

describe("holdingsStrategyRows", () => {
  it("works out each row once: lane, holding, search text, APY and TVL", () => {
    const [held, notHeld, fund, preview] = rows();

    expect(held).toMatchObject({
      preview: false,
      held: true,
      position: { kind: "known", count: 1, value: "125.25" },
      providerLabel: "Kamino",
      searchText: "steakhouse usdc kamino",
      apy: "0.062",
      tvl: "12000000",
    });
    expect(notHeld).toMatchObject({ held: false, position: { kind: "none", count: 0 } });
    expect(fund).toMatchObject({ apy: undefined, tvl: undefined, providerLabel: "Veda" });
    expect(preview?.preview).toBe(true);
  });

  it("counts shares a wallet holds with no position behind them as held", () => {
    const [, allez] = rows({ positions: [], unrecordedShareMints: new Set(["share-allez"]) });

    expect(allez).toMatchObject({ held: true, position: { kind: "unrecorded", count: 0 } });
  });

  it("cannot tell an empty row from a held one without the witness or the positions", () => {
    const [held, notHeld] = rows({ unrecordedShareMints: undefined });
    // A recorded position is held whatever the witness says, with its value withheld.
    expect(held).toMatchObject({ held: true, position: { kind: "unrecorded", count: 1 } });
    expect(notHeld?.held).toBeUndefined();

    for (const row of rows({ positions: undefined })) {
      expect(row.position).toBeUndefined();
      expect(row.held).toBeUndefined();
    }
  });

  it("reads an unparseable rate as unknown", () => {
    const [row] = holdingsStrategyRows([strategy({ currentApy: "6.2%" })], {
      cluster: "devnet",
      positions: [],
      unrecordedShareMints: new Set(),
    });

    expect(row?.apy).toBeUndefined();
  });
});

describe("holdingsStrategyFilterOptions", () => {
  it("offers only the asset classes and providers some row has, providers by label", () => {
    const options = holdingsStrategyFilterOptions(rows(), collator);

    expect(options).toEqual({
      holding: true,
      assetClasses: ["defi", "rwa"],
      providers: [
        { value: "kamino", label: "Kamino" },
        { value: "veda", label: "Veda" },
      ],
    });
  });

  it("offers Holding only while every row can answer it", () => {
    expect(
      holdingsStrategyFilterOptions(rows({ unrecordedShareMints: undefined }), collator).holding
    ).toBe(false);
    expect(holdingsStrategyFilterOptions([], collator).holding).toBe(false);
  });
});

describe("offeredHoldingsStrategyQuery", () => {
  it("drops a choice the menu no longer offers and keeps the search", () => {
    const query: HoldingsStrategyQuery = {
      holding: "held",
      assetClass: "rwa",
      provider: "jupiter",
      search: "usdc",
    };

    expect(
      offeredHoldingsStrategyQuery(query, {
        holding: false,
        assetClasses: ["defi"],
        providers: [{ value: "kamino", label: "Kamino" }],
      })
    ).toEqual({ search: "usdc", holding: undefined, assetClass: undefined, provider: undefined });
    expect(
      offeredHoldingsStrategyQuery(query, holdingsStrategyFilterOptions(rows(), collator))
    ).toEqual({ search: "usdc", holding: "held", assetClass: "rwa", provider: undefined });
  });
});

describe("listHoldingsStrategies", () => {
  const list = (
    sort: Parameters<typeof listHoldingsStrategies>[2],
    query: Partial<HoldingsStrategyQuery> = {}
  ) => names(listHoldingsStrategies(rows(), { search: "", ...query }, sort, collator));

  it("lists held first, then by name, and the preview lane last", () => {
    expect(list("held")).toEqual(["Steakhouse USDC", "Allez USDC", "Treasury Fund", "Alpha Vault"]);
    expect(list("name")).toEqual(["Allez USDC", "Steakhouse USDC", "Treasury Fund", "Alpha Vault"]);
  });

  it("sorts APY and TVL highest first, unknown last, inside each lane", () => {
    // The preview's 9% outranks every devnet rate, and still lists after them.
    expect(list("apy")).toEqual(["Steakhouse USDC", "Allez USDC", "Treasury Fund", "Alpha Vault"]);
    expect(list("tvl")).toEqual(["Allez USDC", "Steakhouse USDC", "Treasury Fund", "Alpha Vault"]);
  });

  it("composes the filters with a search that ignores case and edge spaces", () => {
    expect(list("name", { assetClass: "rwa" })).toEqual(["Treasury Fund"]);
    expect(list("name", { provider: "kamino", holding: "not_held" })).toEqual([
      "Allez USDC",
      "Alpha Vault",
    ]);
    // The provider's label is searchable, not only the name.
    expect(list("name", { search: "  VEDA " })).toEqual(["Treasury Fund"]);
    expect(list("name", { search: "usdc", holding: "held" })).toEqual(["Steakhouse USDC"]);
    expect(list("name", { search: "nothing like it" })).toEqual([]);
  });

  it("leaves its input rows in their order", () => {
    const input = rows();
    listHoldingsStrategies(input, { search: "" }, "name", collator);

    expect(names(input)).toEqual(["Steakhouse USDC", "Allez USDC", "Treasury Fund", "Alpha Vault"]);
  });
});
