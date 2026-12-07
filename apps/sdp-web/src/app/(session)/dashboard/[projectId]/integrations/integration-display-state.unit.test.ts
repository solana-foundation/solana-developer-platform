import type { CustodyIntegration } from "@sdp/types/integrations";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as providerCatalog from "@/app/(session)/dashboard/[projectId]/wallets/provider-catalog";
import { integrationDisplayState } from "./integration-display-state";

const PRIVY: CustodyIntegration = {
  family: "custody",
  provider: "privy",
  modes: ["managed", "byok"],
  unavailableModes: [],
  setup: { status: "not_connected" },
};

describe("integrationDisplayState", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows a custody provider connected in BYOK", () => {
    expect(
      integrationDisplayState({ ...PRIVY, setup: { status: "connected", mode: "byok" } })
    ).toEqual({ status: "connected", mode: "byok" });
  });

  it("shows a custody provider SDP provides as Managed custody as provided", () => {
    expect(integrationDisplayState({ ...PRIVY, setup: { status: "provided" } })).toEqual({
      status: "provided",
    });
  });

  it("offers an unset custody provider in the modes the project can set it up in", () => {
    expect(integrationDisplayState({ ...PRIVY, modes: ["byok"] })).toEqual({
      status: "not_configured",
      modes: ["byok"],
    });
  });

  it("does not list an unset custody provider with no mode the project can use", () => {
    expect(
      integrationDisplayState({
        ...PRIVY,
        modes: [],
        unavailableModes: [
          { mode: "managed", reason: "provider_not_entitled" },
          { mode: "byok", reason: "provider_not_entitled" },
        ],
      })
    ).toBeNull();
  });

  it("does not list a custody provider the catalog hides, even when connected", () => {
    const privy = providerCatalog.getCustodyProviderEntry("privy");
    vi.spyOn(providerCatalog, "getCustodyProviderEntry").mockReturnValue({
      ...privy,
      visible: false,
    });

    expect(
      integrationDisplayState({ ...PRIVY, setup: { status: "connected", mode: "byok" } })
    ).toBeNull();
  });

  it.each([
    { family: "compliance", provider: "range" },
    { family: "ramps", provider: "moonpay" },
  ] as const)("shows an available $family provider as provided by SDP", (entry) => {
    expect(integrationDisplayState({ ...entry, available: true })).toEqual({
      status: "provided",
    });
  });

  it.each([
    { family: "compliance", provider: "range" },
    { family: "ramps", provider: "moonpay" },
  ] as const)("does not list a $family provider the project cannot use", (entry) => {
    expect(
      integrationDisplayState({ ...entry, available: false, reason: "provider_not_entitled" })
    ).toBeNull();
  });

  it("shows a managed RPC pool provider as provided by SDP", () => {
    expect(integrationDisplayState({ family: "rpc", provider: "helius", available: true })).toEqual(
      { status: "provided" }
    );
  });
});
