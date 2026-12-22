import type { OperationSource } from "@sdp/types/operations";
import type { ActivityScope } from "@sdp/types/unified-transactions";
import { describe, expect, it } from "vitest";
import {
  type EarnActivityOwners,
  earnActivityWalletOptions,
  earnActivityWalletPick,
  earnActivityWalletValue,
  pastedActivityWallet,
  rememberActivityOwners,
  resolveActivityWallet,
} from "./earn-activity-wallets";
import type { EarnFundingWallet } from "./earn-funding-wallets";

const TREASURY = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const OPERATIONS = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const ACME = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const UNNAMED = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH";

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
/** One customer by its reference, one by its address, as Activity's rows call them. */
const owners: EarnActivityOwners = new Map([
  [UNNAMED, "HN7cAB…e4YWrH"],
  [ACME, "acme"],
]);

const options = (scope: ActivityScope, picked?: OperationSource) =>
  earnActivityWalletOptions({ scope, wallets, owners, picked, locale: "en" });
const values = (scope: ActivityScope, picked?: OperationSource) =>
  options(scope, picked).map(({ value }) => value);

describe("earnActivityWalletOptions", () => {
  it("lists a custody wallet by its name, else its short address, and finds it by the whole", () => {
    expect(options("organization")).toEqual([
      { value: "cwlt_ops", label: "7xKXtg…osgAsU", detail: undefined, keywords: OPERATIONS },
      { value: "cwlt_treasury", label: "Treasury", detail: "4Nd1mB…4gDB4T", keywords: TREASURY },
    ]);
  });

  it("offers each scope the wallets the API filters it by", () => {
    expect(values("organization")).toEqual(["cwlt_ops", "cwlt_treasury"]);
    expect(values("customers")).toEqual([ACME, UNNAMED]);
    expect(values("all")).toEqual(["cwlt_ops", "cwlt_treasury", ACME, UNNAMED]);
    expect(options("customers")[0]).toEqual({
      value: ACME,
      label: "acme",
      detail: "9WzDXw…YtAWWM",
      keywords: ACME,
    });
  });

  it("keeps a pasted address listed while it is the pick, under the name rows give it", () => {
    const pasted = "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S";
    expect(options("customers", { ownerAddress: pasted })).toContainEqual({
      value: pasted,
      label: "2ojv9B…WGHG8S",
      detail: undefined,
      keywords: pasted,
    });
    expect(options("customers", { ownerAddress: ACME })).toEqual(options("customers"));
    expect(values("customers")).not.toContain(pasted);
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
    expect(pastedActivityWallet(UNNAMED.slice(0, 31), "all", wallets)).toBeNull();
    expect(pastedActivityWallet(`${UNNAMED.slice(0, 42)}0O`, "all", wallets)).toBeNull();
  });

  it("leaves a custody wallet's address to that wallet, where the scope lists it", () => {
    expect(pastedActivityWallet(TREASURY, "all", wallets)).toBeNull();
    expect(pastedActivityWallet(UNNAMED, "organization", wallets)).toBeNull();
  });
});

describe("earnActivityWalletPick", () => {
  it("goes back from a listed value to the wallet it names", () => {
    for (const wallet of [{ walletId: "cwlt_treasury" }, { ownerAddress: ACME }]) {
      expect(earnActivityWalletPick(earnActivityWalletValue(wallet), wallets, owners)).toEqual({
        kind: "listed",
        wallet,
      });
    }
  });

  it("keeps an address no row has named apart, until one does", () => {
    const pasted = { kind: "pasted", address: TREASURY };
    expect(earnActivityWalletPick(TREASURY, undefined, owners)).toEqual(pasted);
    // The pick stays listed, and choosing it again there names no customer.
    expect(values("all", { ownerAddress: TREASURY })).toContain(TREASURY);
    expect(earnActivityWalletPick(TREASURY, wallets, owners)).toEqual(pasted);
    expect(earnActivityWalletPick(TREASURY, wallets, new Map([[TREASURY, "acme"]]))).toEqual({
      kind: "listed",
      wallet: { ownerAddress: TREASURY },
    });
  });
});

describe("resolveActivityWallet", () => {
  it("turns a pasted custody address into its wallet, once the wallets are read", () => {
    const pasted = { kind: "pasted", address: TREASURY } as const;
    const customer = { ownerAddress: TREASURY };
    expect(resolveActivityWallet(pasted, "all", undefined)).toEqual(customer);
    expect(resolveActivityWallet(pasted, "all", [])).toEqual(customer);
    expect(resolveActivityWallet(pasted, "all", wallets)).toEqual({ walletId: "cwlt_treasury" });
    // Customers takes no custody wallet, so there the address is only ever a customer's.
    expect(resolveActivityWallet(pasted, "customers", wallets)).toEqual(customer);
    expect(resolveActivityWallet({ kind: "pasted", address: ACME }, "all", wallets)).toEqual({
      ownerAddress: ACME,
    });
  });

  it("leaves a wallet picked from the list alone, a customer at a custody address included", () => {
    for (const wallet of [{ ownerAddress: TREASURY }, { walletId: "cwlt_ops" }]) {
      expect(resolveActivityWallet({ kind: "listed", wallet }, "all", wallets)).toBe(wallet);
    }
    expect(resolveActivityWallet(undefined, "all", wallets)).toBeUndefined();
  });
});

describe("rememberActivityOwners", () => {
  it("adds the customers rows name and forgets none the next rows leave out", () => {
    const first = rememberActivityOwners(new Map(), [
      { owner: ACME, wallet: "acme" },
      { owner: ACME, wallet: "acme" },
      { wallet: "Treasury" },
    ]);
    expect([...first]).toEqual([[ACME, "acme"]]);
    const second = rememberActivityOwners(first, [{ owner: UNNAMED, wallet: "HN7cAB…e4YWrH" }]);
    expect([...second.keys()]).toEqual([ACME, UNNAMED]);
  });

  it("calls a customer by the ID its newest row carries, and never by its address again", () => {
    const byAddress = { owner: UNNAMED, wallet: "HN7cAB…e4YWrH" };
    const byId = { owner: UNNAMED, wallet: "beta-fund" };
    const before = rememberActivityOwners(new Map(), [byAddress]);
    const named = rememberActivityOwners(before, [byId, byAddress]);
    expect([...named]).toEqual([[UNNAMED, "beta-fund"]]);
    // Not every read carries the ID, so a row without it says nothing new.
    expect(rememberActivityOwners(named, [byAddress])).toBe(named);

    const rows = [{ owner: UNNAMED, wallet: "beta-fund-2" }, byId];
    const renamed = rememberActivityOwners(named, rows);
    expect([...renamed]).toEqual([[UNNAMED, "beta-fund-2"]]);
    expect(rememberActivityOwners(renamed, rows)).toBe(renamed);
  });

  it("hands back the same wallets when the rows name no new one, so a render settles", () => {
    expect(rememberActivityOwners(owners, [{ owner: ACME, wallet: "acme" }])).toBe(owners);
    expect(rememberActivityOwners(owners, [])).toBe(owners);
  });
});
