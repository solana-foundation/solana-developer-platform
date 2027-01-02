// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeIntersectionObserver, stubIntersectionObserver } from "@/test/visibility";
import { CONTACT_CARD_ID } from "./contact/contact-context";
import { StickyLink } from "./sticky-link";

let observers: readonly FakeIntersectionObserver[];

/** The reader scrolls to where `block` is the only one the link makes way for, or to none. */
function scrollTo(block: string | null) {
  act(() => {
    for (const observer of observers) {
      const entries = observer.targets.map((target) => ({
        target,
        isIntersecting: block !== null && target.matches(block),
      }));
      // SAFETY: the link reads only an entry's target and whether it is on screen.
      observer.callback(entries as IntersectionObserverEntry[], observer);
    }
  });
}

const shown = () => screen.getByRole("link", { name: "Open the sandbox" }).dataset.shown;

beforeEach(() => {
  observers = stubIntersectionObserver();
  render(
    <>
      <div data-hero-cta />
      <div id={CONTACT_CARD_ID} />
      <section id="start" />
      <footer />
      <StickyLink
        link={{ kind: "signup", href: "/sign-up", label: "Open the sandbox", external: false }}
      />
    </>
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("StickyLink", () => {
  it("waits until it knows what is on screen", () => {
    expect(shown()).toBe("false");
  });

  it.each([
    ["the first screen's buttons", "[data-hero-cta]"],
    ["the contact card", `#${CONTACT_CARD_ID}`],
    ["the close", "#start"],
    ["the footer", "footer"],
  ])("makes way for %s, and is back once they are off screen", (_, block) => {
    scrollTo(null);
    expect(shown()).toBe("true");
    scrollTo(block);
    expect(shown()).toBe("false");
    scrollTo(null);
    expect(shown()).toBe("true");
  });
});
