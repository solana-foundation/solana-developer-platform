// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EnglishI18n, translateEnglish as t } from "@/test/i18n";
import { ContactCard } from "./contact-card";
import { ContactProvider } from "./contact-provider";

const network = vi.hoisted(() => ({ online: false }));

vi.mock("./contact-form", async (importOriginal) => {
  if (!network.online) throw new Error("offline");
  return importOriginal();
});

afterEach(cleanup);

it("keeps its offer up while the fields can't load, and turns to them once they can", async () => {
  render(
    <EnglishI18n>
      <ContactProvider>
        <ContactCard />
      </ContactProvider>
    </EnglishI18n>
  );
  const shown = () => document.querySelector('[data-current="true"] h3')?.textContent;
  const click = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t("EarnLanding.contact.open") }));
      await import("./contact-form").catch(() => undefined);
    });

  await click();
  expect(shown()).toBe(t("EarnLanding.contact.title"));

  network.online = true;
  await click();
  expect(shown()).toBe(t("EarnLanding.contact.form.title"));
});
