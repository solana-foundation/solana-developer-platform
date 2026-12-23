// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { intersect, stubIntersectionObserver } from "@/test/visibility";
import { ContactLink } from "./contact/contact-link";
import { ContactProvider } from "./contact/contact-provider";
import { StickyLink } from "./sticky-link";

function renderPage() {
  render(
    <ContactProvider>
      <div data-hero-cta />
      <ContactLink openForm>Talk to the team</ContactLink>
      <section id="start" />
      <footer />
      <StickyLink link={{ href: "/sign-up", label: "Open the sandbox", external: false }} />
    </ContactProvider>
  );
}

const shown = () => screen.getByRole("link", { name: "Open the sandbox" }).dataset.shown;

beforeEach(() => {
  stubIntersectionObserver();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("StickyLink", () => {
  it("is there only while no other way in is on screen", () => {
    renderPage();
    expect(shown()).toBe("false");
    intersect(true);
    expect(shown()).toBe("false");
    intersect(false);
    expect(shown()).toBe("true");
  });

  it("makes room for the contact card's fields", async () => {
    renderPage();
    intersect(false);
    fireEvent.click(screen.getByRole("link", { name: "Talk to the team" }));
    await waitFor(() => expect(shown()).toBe("false"));
  });
});
