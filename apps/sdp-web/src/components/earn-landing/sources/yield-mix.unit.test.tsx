// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { EnglishI18n } from "@/test/i18n";
import { stubIntersectionObserver } from "@/test/visibility";
import { mixRate, yearlyYield } from "./example-yield";
import { YieldMix } from "./yield-mix";

beforeEach(() => {
  stubIntersectionObserver();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("example yield", () => {
  it.each([
    { tokenizedShare: 100, rate: 4, year: 110_000 },
    { tokenizedShare: 40, rate: 6.4, year: 176_000 },
    { tokenizedShare: 0, rate: 8, year: 220_000 },
  ])("pays $rate% with $tokenizedShare% in tokenized assets", ({ tokenizedShare, rate, year }) => {
    expect(mixRate(tokenizedShare)).toBe(rate);
    expect(yearlyYield(tokenizedShare)).toBe(year);
  });
});

describe("YieldMix", () => {
  it("says what the mix earns in a year, in the headline and to a screen reader", () => {
    render(<YieldMix title="Sources">strategies</YieldMix>, { wrapper: EnglishI18n });

    expect(screen.getAllByText("+$176,000").length).toBeGreaterThan(0);
    expect(screen.getByText("~6.4%")).toBeTruthy();
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe(
      "40% tokenized assets, 60% curated lending, about $176,000 a year"
    );
  });

  it("writes the amounts as the reader's locale does", () => {
    render(
      <I18nProvider locale="fr" messages={getMessages("en")}>
        <YieldMix title="Sources">strategies</YieldMix>
      </I18nProvider>
    );

    expect(screen.getByText("1 100 000 $")).toBeTruthy();
    expect(screen.getAllByText("+176 000 $").length).toBeGreaterThan(0);
    expect(screen.getByText("2,75 M $ idle")).toBeTruthy();
  });

  it("follows the slider, down to the strategies the mix leaves out", () => {
    const { container } = render(<YieldMix title="Sources">strategies</YieldMix>, {
      wrapper: EnglishI18n,
    });

    fireEvent.change(screen.getByRole("slider"), { target: { value: "0" } });

    expect(screen.getAllByText("+$220,000").length).toBeGreaterThan(0);
    /* all lending: the example's top rate, never "about" it */
    expect(screen.getByText("up to 8%")).toBeTruthy();
    expect(screen.getByText("$2,750,000")).toBeTruthy();
    expect(container.querySelector<HTMLElement>("div")?.style.getPropertyValue("--mix")).toBe("0");
  });
});
