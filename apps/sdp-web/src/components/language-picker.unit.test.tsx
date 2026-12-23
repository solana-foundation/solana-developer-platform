// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EnglishI18n } from "@/test/i18n";
import { stubResizeObserver } from "@/test/resize-observer";
import { LanguagePicker } from "./language-picker";

const network = vi.hoisted(() => ({ online: false }));

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("./language-menu", async (importOriginal) => {
  if (!network.online) throw new Error("offline");
  return importOriginal();
});

beforeEach(stubResizeObserver);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("stays a button while its menu can't load, and opens the menu once it can", async () => {
  render(<LanguagePicker />, { wrapper: EnglishI18n });
  const click = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Language" }));
      await import("./language-menu").catch(() => undefined);
    });

  await click();
  expect(screen.queryByRole("menu")).toBeNull();

  network.online = true;
  await click();
  expect(screen.getByRole("menu")).toBeTruthy();
});
