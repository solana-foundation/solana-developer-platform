// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import { TokenMark } from "./token-mark";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");

vi.mock("@/lib/earn-receipt-tokens", () => ({
  useEarnReceiptDepositMints: () => new Map([["ShareMint", USDC]]),
}));

afterEach(cleanup);

describe("TokenMark", () => {
  it("wears an Earn receipt token's deposit token, over the receipt's own image", () => {
    const { container } = render(
      <TokenMark mint="ShareMint" symbol="KV-USDC" logoUrl="https://example.com/receipt.svg" />
    );
    expect(container.querySelector("img")?.getAttribute("src")).toContain("/token-logos/usdc.svg");
  });

  it("keeps a monogram for a mint that is neither well-known nor a receipt token", () => {
    const { container } = render(<TokenMark mint="OtherMint" symbol="KV-USDC" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("KV-");
  });
});
