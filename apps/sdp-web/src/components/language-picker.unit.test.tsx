// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EnglishI18n } from "@/test/i18n";
import { stubResizeObserver } from "@/test/resize-observer";
import { LanguagePicker } from "./language-picker";
import * as loader from "./load-language-menu";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

beforeEach(stubResizeObserver);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("stays a button while its menu can't load, and opens the menu once it can", async () => {
  const load = vi.spyOn(loader, "loadLanguageMenu").mockRejectedValue(new Error("offline"));
  render(<LanguagePicker />, { wrapper: EnglishI18n });
  const click = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Language" }));
    });

  await click();
  expect(load).toHaveBeenCalledOnce();
  expect(screen.queryByRole("menu")).toBeNull();

  load.mockRestore();
  await click();
  expect(await screen.findByRole("menu")).toBeTruthy();
});
