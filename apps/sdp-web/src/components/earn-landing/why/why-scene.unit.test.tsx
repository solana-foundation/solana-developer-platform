// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { EnglishI18n } from "@/test/i18n";
import { stubMatchMedia } from "@/test/media-queries";
import { stubResizeObserver } from "@/test/resize-observer";
import { stubIntersectionObserver } from "@/test/visibility";
import { WhyScene } from "./why-scene";

function renderScene() {
  const { container } = render(<WhyScene />, { wrapper: EnglishI18n });
  const [, , markets] = screen.getAllByRole("button");
  if (!markets) throw new Error("expected three reasons");
  return { markets, lit: () => container.querySelector<HTMLElement>("[data-lit]")?.dataset.lit };
}

beforeEach(() => {
  stubMatchMedia();
  stubIntersectionObserver();
  stubResizeObserver();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WhyScene", () => {
  it("lights the part of the drawing the reader's reason is about", () => {
    const { markets, lit } = renderScene();
    expect(lit()).toBe("coins");

    fireEvent.click(markets);
    expect(lit()).toBe("markets");
    expect(markets.getAttribute("aria-current")).toBe("true");
  });

  it("follows a mouse over the reasons, not a finger passing over them", () => {
    const { markets, lit } = renderScene();
    fireEvent.pointerEnter(markets, { pointerType: "touch" });
    expect(lit()).toBe("coins");
    fireEvent.pointerEnter(markets, { pointerType: "mouse" });
    expect(lit()).toBe("markets");
  });

  it("lists the stablecoins as the reader's language does", () => {
    render(
      <I18nProvider locale="es" messages={getMessages("en")}>
        <WhyScene />
      </I18nProvider>
    );
    expect(screen.getByText(/: USDC, USDT, USDG, PYUSD y OUSD\.$/)).toBeTruthy();
  });
});
