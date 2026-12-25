// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishI18n } from "@/test/i18n";
import { stubMatchMedia } from "@/test/media-queries";
import { stubResizeObserver } from "@/test/resize-observer";
import { stubIntersectionObserver } from "@/test/visibility";
import { WhyScene } from "./why-scene";

function renderScene() {
  const { container } = render(<WhyScene coins="USDC and USDT" providers="Kamino and Veda" />, {
    wrapper: EnglishI18n,
  });
  const [, , markets] = screen.getAllByRole("button");
  if (!markets) throw new Error("expected three reasons");
  return {
    markets,
    lit: () => container.querySelector<HTMLElement>("[data-lit]")?.dataset.lit,
    /* the stylesheet draws the line over whatever has the attribute, "false" included */
    lined: () => Array.from(container.querySelectorAll("[aria-current]")),
  };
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
    const { markets, lit, lined } = renderScene();
    expect(lit()).toBe("coins");

    fireEvent.click(markets);
    expect(lit()).toBe("markets");
    expect(lined()).toEqual([markets]);
  });

  it("follows a mouse over the reasons, not a finger passing over them", () => {
    const { markets, lit } = renderScene();
    fireEvent.pointerEnter(markets, { pointerType: "touch" });
    expect(lit()).toBe("coins");
    fireEvent.pointerEnter(markets, { pointerType: "mouse" });
    expect(lit()).toBe("markets");
  });
});
