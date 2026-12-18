// @vitest-environment jsdom

import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import * as earnReceiptTokens from "@/lib/earn-receipt-tokens";
import { isUnknownMint } from "@/lib/unknown-mint";
import * as solanaCluster from "@/lib/use-solana-cluster";
import { UnknownMintBadge } from "./unknown-mint-badge";

const SPOOF_MINT = "SpoofUsdc1111111111111111111111111111111111";
const USDC_MAINNET = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;

const USDC_DEVNET = WELL_KNOWN_TOKENS.USDC.mints.devnet.address;

function renderBadge(mint: string | null | undefined, issued = false) {
  return render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <UnknownMintBadge mint={mint} issued={issued} />
    </I18nProvider>
  );
}

beforeEach(() => {
  vi.spyOn(solanaCluster, "useSolanaCluster").mockReturnValue("mainnet-beta");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("isUnknownMint", () => {
  it("judges by the mint address, not the symbol", () => {
    expect(isUnknownMint(USDC_MAINNET, "mainnet-beta")).toBe(false);
    expect(isUnknownMint(SOL_MINT, "mainnet-beta")).toBe(false);
    expect(isUnknownMint(SPOOF_MINT, "mainnet-beta")).toBe(true);
  });

  it("calls a registry mint unknown on a cluster it is not listed for", () => {
    expect(isUnknownMint(USDC_DEVNET, "devnet")).toBe(false);
    expect(isUnknownMint(USDC_DEVNET, "mainnet-beta")).toBe(true);
  });

  it("never calls a non-address unknown", () => {
    expect(isUnknownMint("SOL", "mainnet-beta")).toBe(false);
    expect(isUnknownMint("USDC", "mainnet-beta")).toBe(false);
    expect(isUnknownMint("", "mainnet-beta")).toBe(false);
    expect(isUnknownMint(null, "mainnet-beta")).toBe(false);
    expect(isUnknownMint(undefined, "mainnet-beta")).toBe(false);
  });
});

describe("UnknownMintBadge", () => {
  it("labels an unlisted mint and carries its address", () => {
    renderBadge(SPOOF_MINT);
    const badge = screen.getByText("Unknown mint").closest("[title]");
    expect(badge?.getAttribute("title")).toContain(SPOOF_MINT);
  });

  it("renders nothing for a well-known mint", () => {
    const { container } = renderBadge(USDC_MAINNET);
    expect(container.textContent).toBe("");
  });

  it("renders nothing for a token the project issued", () => {
    const { container } = renderBadge(SPOOF_MINT, true);
    expect(container.textContent).toBe("");
  });

  it("trims the mint before judging it", () => {
    renderBadge(` ${SPOOF_MINT} `);
    expect(
      screen
        .getByText("Unknown mint")
        .closest("[data-unknown-mint]")
        ?.getAttribute("data-unknown-mint")
    ).toBe(SPOOF_MINT);
  });
});

describe("UnknownMintBadge with SDP's Earn receipt tokens", () => {
  it("leaves out a mint that is one of SDP's own vault receipt tokens", () => {
    vi.spyOn(earnReceiptTokens, "useEarnReceiptTokens").mockReturnValue(
      new Map([[SPOOF_MINT, "Steakhouse USDC"]])
    );
    const { container } = renderBadge(SPOOF_MINT);
    expect(container.textContent).toBe("");
  });
});

describe("UnknownMintBadge's Earn discovery read", () => {
  it("reads receipt tokens only for a mint off the well-known list", () => {
    const receiptTokens = vi
      .spyOn(earnReceiptTokens, "useEarnReceiptTokens")
      .mockReturnValue(new Map());
    renderBadge(USDC_MAINNET);
    renderBadge(SPOOF_MINT, true);
    expect(receiptTokens).not.toHaveBeenCalled();
    renderBadge(SPOOF_MINT);
    expect(receiptTokens).toHaveBeenCalled();
  });
});
