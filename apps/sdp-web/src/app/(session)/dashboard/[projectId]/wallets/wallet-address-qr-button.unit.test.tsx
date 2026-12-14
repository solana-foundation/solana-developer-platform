// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { WalletAddressQrButton } from "./wallet-address-qr-button";

vi.mock("@/components/solana-qr-code", () => ({
  SolanaQrCode: ({ url, label }: { url: string; label: string }) => (
    <div role="img" aria-label={label} data-qr-url={url} />
  ),
}));

const ADDRESS = "9bMUhdQ1tqWv2Zq7k3xU5YyJb1r8sB4cN6mD2pE3tSyzkJ";

describe("wallet address QR button", () => {
  afterEach(cleanup);

  it("opens the address as a QR code with the full address beside it", () => {
    render(
      <I18nProvider locale="en" messages={getMessages("en")}>
        <WalletAddressQrButton address={ADDRESS} walletName="Treasury" />
      </I18nProvider>
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show Treasury address QR code" }));

    const code = screen.getByRole("img", { name: "QR code for the Treasury address" });
    expect(code.getAttribute("data-qr-url")).toBe(ADDRESS);
    expect(screen.getByRole("heading", { name: "Treasury address" })).toBeTruthy();
    expect(screen.getByText(ADDRESS)).toBeTruthy();
  });
});
