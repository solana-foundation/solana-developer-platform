import { describe, expect, it } from "vitest";
import { DEFAULT_ISSUANCE_LIST_QUERY } from "./issuance/issuance-list-query";
import { issuanceQueryKeys } from "./issuance/issuance-query-key";
import { earnQueryKeys } from "./markets/earn/earn-query-key";
import { paymentsQueryKeys } from "./payments/payments-query-key";
import { membersQueryKeys } from "./settings/members-query-key";
import { custodyQueryKeys } from "./wallets/custody-query-key";

const plainKeys = [
  paymentsQueryKeys.actionCounterparties(),
  paymentsQueryKeys.actionWallets(),
  paymentsQueryKeys.counterpartyFieldOptions(),
  custodyQueryKeys.wallets(),
  custodyQueryKeys.walletCardBalances(),
  issuanceQueryKeys.createTokenSignerWallets(),
  earnQueryKeys.vaultPositions(),
  earnQueryKeys.fundingWallets(),
  earnQueryKeys.operations(),
];

const parameterizedKeys: [key: readonly unknown[], params: unknown[]][] = [
  [paymentsQueryKeys.walletAddressQr("wallet-address"), ["wallet-address"]],
  [paymentsQueryKeys.onrampTransferStatus({ transferId: "tr_1" }), ["tr_1"]],
  [paymentsQueryKeys.offrampTransferStatus({ transferId: "tr_2" }), ["tr_2"]],
  [paymentsQueryKeys.requirementsStatusPoll({ subjectKey: "subject_1" }), ["subject_1"]],
  [
    paymentsQueryKeys.rampEstimate({
      direction: "onramp",
      fiatCurrency: "USD",
      assetRail: "usdc.solana",
      amount: "25.00",
    }),
    ["onramp", "USD", "usdc.solana", "25.00"],
  ],
  [paymentsQueryKeys.counterpartyAccounts({ counterpartyId: "cpty_1" }), ["cpty_1"]],
  [paymentsQueryKeys.batchRecipients({ page: 3, search: "acme" }), [3, "acme"]],
  [paymentsQueryKeys.batchEstimate({ serializedRequest: '{"a":1}' }), ['{"a":1}']],
  [paymentsQueryKeys.transactionFilterOptions({ projectId: "prj_1" }), ["prj_1"]],
  [custodyQueryKeys.walletActivity({ walletId: "wal_1" }), ["wal_1"]],
  [
    custodyQueryKeys.fireblocksProposals({ walletId: "wal_4", kind: "signing", offset: 20 }),
    ["wal_4", "signing", 20],
  ],
  [membersQueryKeys.memberApiKeys({ memberId: "mem_1" }), ["mem_1"]],
  [custodyQueryKeys.walletBalances({ walletId: "wal_3" }), ["wal_3"]],
  [issuanceQueryKeys.tokens({ query: DEFAULT_ISSUANCE_LIST_QUERY }), [DEFAULT_ISSUANCE_LIST_QUERY]],
  [issuanceQueryKeys.authorityWallets({ tokenId: "token_1" }), ["token_1"]],
  [earnQueryKeys.strategies({ cluster: "devnet" }), ["devnet"]],
  [earnQueryKeys.operation("operation"), ["operation"]],
];

describe("dashboard query-key factories", () => {
  it("gives every key a unique cache prefix across all factories", () => {
    const prefixes = [...plainKeys, ...parameterizedKeys.map(([key]) => key[0])];
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it("matches every wallet live-data key and nothing else", () => {
    const matches = [
      custodyQueryKeys.walletBalances({ walletId: "wal_1" }),
      custodyQueryKeys.walletActivity({ walletId: "wal_1" }),
      custodyQueryKeys.walletCardBalances(),
      custodyQueryKeys.walletCardBalanceFallback({ walletId: "wal_1" }),
    ];
    for (const key of matches) {
      expect(custodyQueryKeys.isWalletLiveDataKey(key)).toBe(true);
    }
    const nonMatches = [paymentsQueryKeys.actionWallets(), earnQueryKeys.fundingWallets()];
    for (const key of nonMatches) {
      expect(custodyQueryKeys.isWalletLiveDataKey(key)).toBe(false);
    }
  });

  it("matches every wallet inventory key and nothing else", () => {
    const matches = [
      custodyQueryKeys.wallets(),
      paymentsQueryKeys.actionWallets(),
      earnQueryKeys.fundingWallets(),
      issuanceQueryKeys.authorityWallets({ tokenId: "token_1" }),
    ];
    for (const key of matches) {
      expect(custodyQueryKeys.isWalletInventoryKey(key)).toBe(true);
    }
    const nonMatches = [
      custodyQueryKeys.walletCardBalances(),
      custodyQueryKeys.walletBalances({ walletId: "wal_1" }),
    ];
    for (const key of nonMatches) {
      expect(custodyQueryKeys.isWalletInventoryKey(key)).toBe(false);
    }
  });

  it("carries every param into the cache identity", () => {
    for (const [key, params] of parameterizedKeys) {
      for (const param of params) {
        expect(key).toContain(param);
      }
    }
  });
});
