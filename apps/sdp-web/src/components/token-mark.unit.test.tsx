// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { earnDashboardClient } from "@/lib/earn-dashboard-client";
import { testEarnStrategy } from "@/test/earn-strategies";
import { FreshSWRCache } from "@/test/swr";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { TokenMark } from "./token-mark";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");

vi.mock("next/navigation", () => ({ useParams: () => ({ projectId: "prj_one" }) }));
vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useOptionalDashboardWorkspace: () => ({ flags: { markets: true, earn: true } }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function serveDiscovery() {
  return vi.spyOn(earnDashboardClient, "discovery").mockResolvedValue({
    strategies: [testEarnStrategy({ shareMint: "ShareMint", depositMints: [USDC] })],
    total: 1,
    page: 1,
    pageSize: 100,
  });
}

describe("TokenMark", () => {
  it("draws a well-known token without reading Earn's strategies", async () => {
    const discovery = serveDiscovery();
    const { container } = render(<TokenMark mint={USDC} symbol="USDC" />, {
      wrapper: FreshSWRCache,
    });
    expect(container.querySelector("img")?.getAttribute("src")).toContain("/token-logos/usdc.svg");
    await act(async () => {});
    expect(discovery).not.toHaveBeenCalled();
  });

  it("wears an Earn receipt token's deposit token, over the receipt's own image", async () => {
    serveDiscovery();
    const { container } = render(
      <TokenMark mint="ShareMint" symbol="KV-USDC" logoUrl="https://example.com/receipt.svg" />,
      { wrapper: FreshSWRCache }
    );
    await waitFor(() =>
      expect(container.querySelector("img")?.getAttribute("src")).toContain("/token-logos/usdc.svg")
    );
  });

  it("keeps a monogram for a mint that is neither well-known nor a receipt token", async () => {
    const discovery = serveDiscovery();
    const { container } = render(<TokenMark mint="OtherMint" symbol="KV-USDC" />, {
      wrapper: FreshSWRCache,
    });
    await waitFor(() => expect(discovery).toHaveBeenCalled());
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("KV-");
  });
});
