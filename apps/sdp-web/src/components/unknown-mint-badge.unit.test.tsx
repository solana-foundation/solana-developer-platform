// @vitest-environment jsdom

import { SOL_MINT, WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const receiptTokens = vi.hoisted(() => ({ current: new Map<string, string>() }));
vi.mock("@/lib/earn-receipt-tokens", () => ({ useEarnReceiptTokens: () => receiptTokens.current }));

import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { isUnknownMint } from "@/lib/unknown-mint";
import { UnknownMintBadge } from "./unknown-mint-badge";

const SPOOF_MINT = "SpoofUsdc1111111111111111111111111111111111";
const USDC_MAINNET = WELL_KNOWN_TOKENS.USDC.mints["mainnet-beta"].address;

function renderBadge(mint: string | null | undefined) {
  return render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <UnknownMintBadge mint={mint} />
    </I18nProvider>
  );
}

afterEach(cleanup);

describe("isUnknownMint", () => {
  it("judges by the mint address, not the symbol", () => {
    expect(isUnknownMint(USDC_MAINNET)).toBe(false);
    expect(isUnknownMint(SOL_MINT)).toBe(false);
    expect(isUnknownMint(SPOOF_MINT)).toBe(true);
    expect(isUnknownMint(` ${SPOOF_MINT} `)).toBe(true);
  });

  it("never calls a non-address unknown", () => {
    expect(isUnknownMint("SOL")).toBe(false);
    expect(isUnknownMint("USDC")).toBe(false);
    expect(isUnknownMint("")).toBe(false);
    expect(isUnknownMint(null)).toBe(false);
    expect(isUnknownMint(undefined)).toBe(false);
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
});

describe("UnknownMintBadge with SDP's Earn receipt tokens", () => {
  it("leaves out a mint that is one of SDP's own vault receipt tokens", () => {
    receiptTokens.current = new Map([[SPOOF_MINT, "Steakhouse USDC"]]);
    const { container } = renderBadge(SPOOF_MINT);
    expect(container.textContent).toBe("");
    receiptTokens.current = new Map();
  });
});
