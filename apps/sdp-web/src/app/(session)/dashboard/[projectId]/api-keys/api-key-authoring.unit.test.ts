import { type Action, API_KEY_GRANTABLE_ACTIONS, grantsCoverAction } from "@sdp/types/actions";
import type { ApiKeyWalletScope } from "@sdp/types/api-keys";
import {
  isModuleInReleaseChannel,
  SDP_RAMP_PROVIDER_MATURITY,
  type SdpModule,
} from "@sdp/types/release-channels";
import { describe, expect, it } from "vitest";
import {
  type ApiKeyAccessRole,
  type ApiKeyAuthoringDraft,
  type ApiKeyCreateForm,
  type ApiKeyWalletAccess,
  type ApiKeyWalletAccessResolution,
  accessPresetGrants,
  accessRoleOf,
  apiKeyCreateDraft,
  buildEndpointWalletPayload,
  clearModuleGrants,
  clearOfferedGrants,
  everythingGrants,
  grantableActionsInChannel,
  grantModuleRows,
  grantToggleState,
  heldGrantsNotOffered,
  resolveWalletAccess,
  summarizeGrants,
  toggleGrant,
  walletAccessOfKey,
  withWalletScope,
} from "./api-key-authoring";

describe("API-key authoring: wallet access", () => {
  it("sends a selected key's custody wallet ids, and none for all wallets", () => {
    const selected: Pick<ApiKeyAuthoringDraft, "walletScope" | "selectedWalletIds"> = {
      walletScope: "selected",
      selectedWalletIds: ["cwlt_a", "cwlt_b", "cwlt_a"],
    };

    expect(buildEndpointWalletPayload(selected)).toEqual({
      walletScope: "selected",
      walletIds: ["cwlt_a", "cwlt_b"],
    });
    expect(buildEndpointWalletPayload({ ...selected, walletScope: "all" })).toEqual({
      walletScope: "all",
    });
  });

  it.each<[string, ApiKeyWalletAccess, ApiKeyWalletAccessResolution]>([
    ["not chosen yet", { kind: "unchosen" }, { kind: "incomplete" }],
    [
      "selected with no wallet picked",
      { kind: "selected", walletIds: [] },
      { kind: "ready", walletScope: "selected", selectedWalletIds: [] },
    ],
  ])("resolves wallet access %s", (_case, access, resolution) => {
    expect(resolveWalletAccess(access)).toEqual(resolution);
  });

  it.each<
    [
      string,
      { walletScope: ApiKeyWalletScope; walletIds: string[] },
      ApiKeyWalletAccess,
      ApiKeyWalletAccessResolution,
    ]
  >([
    [
      "all wallets",
      { walletScope: "all", walletIds: [] },
      { kind: "all" },
      { kind: "ready", walletScope: "all", selectedWalletIds: [] },
    ],
    [
      "selected wallets",
      { walletScope: "selected", walletIds: ["cwlt_a"] },
      { kind: "selected", walletIds: ["cwlt_a"] },
      { kind: "ready", walletScope: "selected", selectedWalletIds: ["cwlt_a"] },
    ],
    [
      "no wallets",
      { walletScope: "selected", walletIds: [] },
      { kind: "none" },
      { kind: "ready", walletScope: "selected", selectedWalletIds: [] },
    ],
  ])("reads a stored key on %s back, and saves it unchanged", (_case, key, access, resolution) => {
    expect(walletAccessOfKey(key)).toEqual(access);
    expect(resolveWalletAccess(access)).toEqual(resolution);
  });

  it("opens Selected wallets with none picked when leaving No wallets", () => {
    expect(withWalletScope({ kind: "none" }, "selected")).toEqual({
      kind: "selected",
      walletIds: [],
    });
  });
});

const inStable = (module: SdpModule) =>
  isModuleInReleaseChannel("stable", module, SDP_RAMP_PROVIDER_MATURITY);
const inExperimental = (module: SdpModule) =>
  isModuleInReleaseChannel("experimental", module, SDP_RAMP_PROVIDER_MATURITY);

describe("API-key authoring: grants offered by the release channel", () => {
  it("offers only stable modules and core on a stable deployment", () => {
    const offered = grantableActionsInChannel(inStable);
    expect(grantModuleRows(offered).map((row) => row.module)).toEqual([
      "transfers",
      "transfer_batches",
      "payment_requests",
      "counterparties",
      "transactions",
      "recurring",
      "wallets",
      "integrations",
    ]);
    // A counterparty's payout destination is a stable payments route; the
    // ramp requirements route is gated by its own mount, not by this action.
    expect(offered).toContain("counterparties.execute");
    expect(offered).not.toContain("issuance.read");
  });

  it("offers every grantable action on an experimental deployment", () => {
    expect(grantableActionsInChannel(inExperimental)).toEqual([...API_KEY_GRANTABLE_ACTIONS]);
  });
});

describe("API-key authoring: grant toggles", () => {
  it("stores manage or execute without the read they include, and shows read as included", () => {
    const grants = toggleGrant(["recurring.read"], "recurring.execute");
    expect(grants).toEqual(["recurring.execute"]);
    expect(grantToggleState(grants, "recurring.read")).toBe("implied");
    expect(grantToggleState(grants, "recurring.manage")).toBe("off");
  });

  it("holds manage and execute on one module together", () => {
    const grants = toggleGrant(toggleGrant([], "recurring.manage"), "recurring.execute");
    expect(grants).toEqual(["recurring.manage", "recurring.execute"]);
  });

  it("narrows to read when a module's last write is turned off, and clears a module", () => {
    expect(toggleGrant(["transfers.execute"], "transfers.execute")).toEqual(["transfers.read"]);
    expect(toggleGrant(["recurring.manage", "recurring.execute"], "recurring.execute")).toEqual([
      "recurring.manage",
    ]);
    expect(toggleGrant(["transfers.read"], "transfers.read")).toEqual([]);
    expect(
      clearModuleGrants(["transfers.execute", "wallets.read", "transfers.read"], "transfers")
    ).toEqual(["wallets.read"]);
  });

  it("keeps a read next to verbs that include nothing (issuance enforce, authority)", () => {
    const grants = toggleGrant(
      toggleGrant(["issuance.read"], "issuance.enforce"),
      "issuance.authority"
    );
    expect(grants).toEqual(["issuance.read", "issuance.enforce", "issuance.authority"]);
    expect(grantToggleState(grants, "issuance.read")).toBe("on");
    expect(toggleGrant(["issuance.enforce"], "issuance.read")).toEqual([
      "issuance.read",
      "issuance.enforce",
    ]);
    expect(toggleGrant(grants, "issuance.enforce")).toEqual([
      "issuance.read",
      "issuance.authority",
    ]);
    expect(toggleGrant(["issuance.enforce"], "issuance.enforce")).toEqual([]);
  });

  it("writes Everything out as the explicit offered list", () => {
    const offered = grantableActionsInChannel(inStable);
    const everything = everythingGrants(offered);
    for (const action of offered) {
      expect(grantsCoverAction(everything, action), action).toBe(true);
    }
  });

  it("stores no read that Everything's manage or execute already includes", () => {
    const everything = everythingGrants(grantableActionsInChannel(inStable));
    expect(everything).toContain("transfers.execute");
    expect(everything).not.toContain("transfers.read");
    expect(everything).toContain("transactions.read");
  });

  it("keeps held grants the channel does not offer through Everything and Clear all", () => {
    const offered = grantableActionsInChannel(inStable);
    expect(offered).not.toContain("issuance.execute");
    const held: Action[] = ["issuance.execute", "transfers.read"];
    expect(heldGrantsNotOffered(held, offered)).toEqual(["issuance.execute"]);
    expect(everythingGrants(offered, held)).toContain("issuance.execute");
    expect(clearOfferedGrants(held, offered)).toEqual(["issuance.execute"]);
  });

  it("summarizes held verbs by module, the included read listed", () => {
    expect(summarizeGrants(["transfers.execute", "wallets.read"])).toEqual([
      { module: "transfers", verbs: ["read", "execute"] },
      { module: "wallets", verbs: ["read"] },
    ]);
  });
});

const PRESET_OFFER: Action[] = [
  "transfers.read",
  "transfers.execute",
  "recurring.read",
  "recurring.manage",
  "recurring.execute",
  "issuance.read",
  "issuance.enforce",
  "issuance.authority",
];

describe("API-key authoring: access roles", () => {
  it("builds each role from the offered actions, storing no read a write includes", () => {
    expect(accessPresetGrants("read_only", PRESET_OFFER)).toEqual([
      "transfers.read",
      "recurring.read",
      "issuance.read",
    ]);
    expect(accessPresetGrants("developer", PRESET_OFFER)).toEqual([
      "transfers.read",
      "recurring.manage",
      "issuance.read",
    ]);
    expect(accessPresetGrants("admin", PRESET_OFFER)).toEqual([
      "transfers.execute",
      "recurring.manage",
      "recurring.execute",
      "issuance.read",
      "issuance.enforce",
      "issuance.authority",
    ]);
  });

  it.each<[string, Action[], ApiKeyAccessRole]>([
    ["read only", ["issuance.read", "recurring.read", "transfers.read"], "read_only"],
    [
      "developer, with a read its manage includes",
      ["recurring.read", "recurring.manage", "transfers.read", "issuance.read"],
      "developer",
    ],
    [
      "admin",
      [
        "transfers.execute",
        "recurring.manage",
        "recurring.execute",
        "issuance.read",
        "issuance.enforce",
        "issuance.authority",
      ],
      "admin",
    ],
    [
      "one grant past developer",
      ["transfers.execute", "recurring.manage", "issuance.read"],
      "custom",
    ],
    ["no grants", [], "custom"],
  ])("derives %s", (_case, grants, role) => {
    expect(accessRoleOf(grants, PRESET_OFFER)).toBe(role);
  });

  it("names the lowest role when the offered actions make two the same", () => {
    expect(
      accessRoleOf(["transfers.read", "wallets.read"], ["transfers.read", "wallets.read"])
    ).toBe("read_only");
  });
});

const NOW_MS = Date.parse("2026-03-01T12:00:00.000Z");

const READY_FORM: ApiKeyCreateForm = {
  name: "k".repeat(100),
  grants: ["transfers.execute"],
  walletAccess: { kind: "selected", walletIds: ["cwlt_a"] },
  expiry: { kind: "never" },
  allowedIps: "203.0.113.10",
};

describe("API-key authoring: create readiness", () => {
  it("drafts a complete form with its selected wallets", () => {
    expect(apiKeyCreateDraft(READY_FORM, NOW_MS)).toEqual({
      kind: "ready",
      draft: {
        name: "k".repeat(100),
        grants: ["transfers.execute"],
        walletScope: "selected",
        selectedWalletIds: ["cwlt_a"],
        expiresAt: "",
        allowedIps: "203.0.113.10",
      },
    });
  });

  it("drafts Selected wallets with none picked", () => {
    const form: ApiKeyCreateForm = {
      ...READY_FORM,
      walletAccess: { kind: "selected", walletIds: [] },
    };
    expect(apiKeyCreateDraft(form, NOW_MS)).toMatchObject({
      kind: "ready",
      draft: { walletScope: "selected", selectedWalletIds: [] },
    });
  });

  it.each<[string, Partial<ApiKeyCreateForm>]>([
    ["a blank name", { name: "   " }],
    ["a name over 100 characters", { name: "k".repeat(101) }],
    ["no grants", { grants: [] }],
    ["wallet access not chosen yet", { walletAccess: { kind: "unchosen" } }],
    ["an allowed IP that is not one", { allowedIps: "203.0.113.10\nnot-an-ip" }],
    ["a custom expiry not picked yet", { expiry: { kind: "custom", wallTime: null } }],
    ["a custom expiry in the past", { expiry: { kind: "custom", wallTime: "2026-02-27T12:00" } }],
  ])("holds back a form with %s", (_case, change) => {
    expect(apiKeyCreateDraft({ ...READY_FORM, ...change }, NOW_MS)).toEqual({
      kind: "incomplete",
    });
  });
});
