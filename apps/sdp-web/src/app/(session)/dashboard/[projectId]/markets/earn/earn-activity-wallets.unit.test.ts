import type { ActivityScope } from "@sdp/types/unified-transactions";
import { describe, expect, it } from "vitest";
import {
  type EarnActivityOwners,
  earnActivityWallet,
  earnActivityWalletOptions,
  earnActivityWalletValue,
  pastedActivityWallet,
  rememberActivityOwners,
} from "./earn-activity-wallets";
import { custodyWalletName, type EarnFundingWallet } from "./earn-funding-wallets";

const TREASURY = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const OPERATIONS = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const ACME = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const UNNAMED = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH";
/** Copied short: long enough to look like an address, and refused by the API as one. */
const CUT_SHORT = UNNAMED.slice(0, 42);

function fundingWallet(id: string, label: string | null, publicKey: string): EarnFundingWallet {
  return {
    id,
    walletId: `provider-${id}`,
    publicKey,
    label,
    purpose: null,
    status: "active",
    isRuntimeExecutionAllowed: true,
  };
}
const wallets = [
  fundingWallet("cwlt_treasury", "Treasury", TREASURY),
  fundingWallet("cwlt_ops", "  ", OPERATIONS),
];
/** One customer with an external ID and one without, as Activity's rows named them. */
const owners: EarnActivityOwners = new Map([
  [UNNAMED, undefined],
  [ACME, "acme"],
]);

const options = (scope: ActivityScope, picked?: string) =>
  earnActivityWalletOptions({ scope, wallets, owners, picked, locale: "en" });
const values = (scope: ActivityScope, picked?: string) =>
  options(scope, picked).map(({ value }) => value);

describe("earnActivityWalletOptions", () => {
  it("lists a custody wallet by its name, else its short address, and finds it by the whole", () => {
    expect(options("organization")).toEqual([
      { value: "cwlt_ops", label: "7xKXtg…osgAsU", detail: undefined, keywords: OPERATIONS },
      { value: "cwlt_treasury", label: "Treasury", detail: "4Nd1mB…4gDB4T", keywords: TREASURY },
    ]);
  });

  it("names a custody wallet as its rows do", () => {
    const byId = new Map(wallets.map((wallet) => [wallet.id, wallet]));
    for (const { value, label } of options("organization")) {
      expect(label).toBe(custodyWalletName(value, byId, "Not listed"));
    }
  });

  it("offers each scope the wallets the API filters it by", () => {
    expect(values("organization")).toEqual(["cwlt_ops", "cwlt_treasury"]);
    expect(values("customers")).toEqual([ACME, UNNAMED]);
    expect(values("all")).toEqual(["cwlt_ops", "cwlt_treasury", ACME, UNNAMED]);
  });

  it("lists a customer's wallet by its external ID, else its short address", () => {
    expect(options("customers")).toEqual([
      { value: ACME, label: "acme", detail: "9WzDXw…YtAWWM", keywords: ACME },
      { value: UNNAMED, label: "HN7cAB…e4YWrH", detail: undefined, keywords: UNNAMED },
    ]);
  });

  it("keeps a pasted address listed while it is the pick, under the ID rows give it", () => {
    const pasted = "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S";
    expect(options("customers", pasted)).toContainEqual({
      value: pasted,
      label: "2ojv9B…WGHG8S",
      detail: undefined,
      keywords: pasted,
    });
    expect(options("customers", ACME)).toEqual(options("customers"));
    expect(values("customers")).not.toContain(pasted);
    // A custody wallet is listed whether or not it is the pick.
    expect(options("all", "cwlt_ops")).toEqual(options("all"));
  });

  it("lists nothing it has not read", () => {
    const unread = { wallets: undefined, owners: new Map(), picked: undefined, locale: "en" };
    expect(earnActivityWalletOptions({ scope: "organization", ...unread })).toEqual([]);
    expect(earnActivityWalletOptions({ scope: "all", ...unread })).toEqual([]);
  });
});

describe("pastedActivityWallet", () => {
  it("makes a customer wallet of a whole address, and of nothing less", () => {
    expect(pastedActivityWallet(UNNAMED, "customers", wallets)?.value).toBe(UNNAMED);
    expect(pastedActivityWallet(UNNAMED, "all", wallets)?.value).toBe(UNNAMED);
    for (const text of [CUT_SHORT, UNNAMED.slice(0, 31), `${CUT_SHORT}0O`]) {
      expect(pastedActivityWallet(text, "all", wallets)).toBeNull();
    }
  });

  it("leaves a custody wallet's address to that wallet, where the scope lists it", () => {
    expect(pastedActivityWallet(TREASURY, "all", wallets)).toBeNull();
    expect(pastedActivityWallet(UNNAMED, "organization", wallets)).toBeNull();
    // Customers takes no custody wallet, so there the address is only ever a customer's.
    expect(pastedActivityWallet(TREASURY, "customers", wallets)?.value).toBe(TREASURY);
  });

  it("makes none in All until the custody wallets are read, since the address may be theirs", () => {
    expect(pastedActivityWallet(TREASURY, "all", undefined)).toBeNull();
    expect(pastedActivityWallet(UNNAMED, "all", undefined)).toBeNull();
    expect(pastedActivityWallet(UNNAMED, "all", [])?.value).toBe(UNNAMED);
    expect(pastedActivityWallet(UNNAMED, "customers", undefined)?.value).toBe(UNNAMED);
  });
});

describe("earnActivityWallet", () => {
  it("goes back from every value the Filter lists to the wallet it names", () => {
    const named = values("all").map(earnActivityWallet);
    expect(named).toEqual([
      { walletId: "cwlt_ops" },
      { walletId: "cwlt_treasury" },
      { ownerAddress: ACME },
      { ownerAddress: UNNAMED },
    ]);
    expect(named.map(earnActivityWalletValue)).toEqual(values("all"));
  });

  it("reads an address as a customer's, a custody wallet's own included", () => {
    const shared = earnActivityWalletOptions({
      scope: "all",
      wallets,
      owners: new Map([[TREASURY, "acme"]]),
      picked: undefined,
      locale: "en",
    });
    const wallet = (label: string) =>
      shared
        .filter((option) => option.label === label)
        .map(({ value }) => earnActivityWallet(value));
    expect(wallet("acme")).toEqual([{ ownerAddress: TREASURY }]);
    expect(wallet("Treasury")).toEqual([{ walletId: "cwlt_treasury" }]);
    expect(earnActivityWallet(CUT_SHORT)).toEqual({ walletId: CUT_SHORT });
  });
});

describe("rememberActivityOwners", () => {
  const row = (address: string, externalId?: string) => ({
    operation: { activityWallet: { address, externalId } },
    walletTarget: { kind: "customer", address } as const,
  });

  it("adds the customers rows name and forgets none the next rows leave out", () => {
    const first = rememberActivityOwners(new Map(), [
      row(ACME, "acme"),
      row(ACME, "acme"),
      { operation: {}, walletTarget: { kind: "wallet", id: "cwlt_treasury" } },
      { operation: {} },
    ]);
    expect([...first]).toEqual([[ACME, "acme"]]);
    const second = rememberActivityOwners(first, [row(UNNAMED)]);
    expect([...second]).toEqual([
      [ACME, "acme"],
      [UNNAMED, undefined],
    ]);
  });

  it("gives a customer the external ID its newest row carries, and never takes it away", () => {
    const byAddress = row(UNNAMED);
    const byId = row(UNNAMED, "beta-fund");
    const before = rememberActivityOwners(new Map(), [byAddress]);
    const named = rememberActivityOwners(before, [byId, byAddress]);
    expect([...named]).toEqual([[UNNAMED, "beta-fund"]]);
    // Not every read carries the ID, so a row without it says nothing new.
    expect(rememberActivityOwners(named, [byAddress])).toBe(named);
    const { walletTarget } = byAddress;
    expect(rememberActivityOwners(named, [{ operation: {}, walletTarget }])).toBe(named);

    const rows = [row(UNNAMED, "beta-fund-2"), byId];
    const renamed = rememberActivityOwners(named, rows);
    expect([...renamed]).toEqual([[UNNAMED, "beta-fund-2"]]);
    expect(rememberActivityOwners(renamed, rows)).toBe(renamed);
  });

  it("hands back the same wallets when the rows name no new one, so a render settles", () => {
    expect(rememberActivityOwners(owners, [row(ACME, "acme"), row(UNNAMED)])).toBe(owners);
    expect(rememberActivityOwners(owners, [])).toBe(owners);
  });
});
