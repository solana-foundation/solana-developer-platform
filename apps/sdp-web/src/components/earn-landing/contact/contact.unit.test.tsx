// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishI18n, translateEnglish as t } from "@/test/i18n";
import { ContactCard } from "./contact-card";
import * as contactContext from "./contact-context";
import { ContactLink } from "./contact-link";
import { ContactProvider } from "./contact-provider";
import * as contactRequest from "./contact-request";

const { FOCUS_AFTER_GLIDE_MS, FOCUS_AFTER_TURN_MS } = contactContext;
const ADA = { name: "Ada Lovelace", company: "Analytical Engines", email: "ada@engines.example" };

function renderCard() {
  render(
    <EnglishI18n>
      <ContactProvider>
        <ContactLink>Get in touch</ContactLink>
        <ContactLink openForm>Talk to us</ContactLink>
        <ContactCard />
      </ContactProvider>
    </EnglishI18n>
  );
}

/** The face the reader sees: the others wait on the card's other sides. */
function shownFace() {
  const faces = document.querySelectorAll('[data-current="true"]');
  expect(faces).toHaveLength(1);
  return faces[0]?.querySelector("h3")?.textContent;
}

function fillIn(values: Partial<typeof ADA>) {
  for (const [name, value] of Object.entries(values)) {
    const field = document.querySelector(`input[name="${name}"]`);
    if (!field) throw new Error(`no ${name} field`);
    fireEvent.change(field, { target: { value } });
  }
}

function wait(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

/** The fields load apart from the page, and the card turns to them once they are there. */
async function loadFields() {
  await act(async () => {
    await import("./contact-form");
  });
}

async function openForm() {
  fireEvent.click(screen.getByRole("button", { name: t("EarnLanding.contact.open") }));
  await loadFields();
  wait(FOCUS_AFTER_TURN_MS);
}

async function send() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: t("EarnLanding.contact.form.send") }));
  });
  wait(FOCUS_AFTER_TURN_MS);
}

const nameField = () => screen.getByLabelText(t("EarnLanding.contact.form.name"));

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("contact links", () => {
  it("lead to the card, and leave it on its offer", () => {
    renderCard();
    const link = screen.getByRole<HTMLAnchorElement>("link", { name: "Get in touch" });
    fireEvent.click(link);

    expect(document.getElementById(link.hash.slice(1))).not.toBeNull();
    expect(shownFace()).toBe(t("EarnLanding.contact.title"));
  });

  it("open its fields when asked to, focusing the first once the page has glided there", async () => {
    renderCard();
    fireEvent.click(screen.getByRole("link", { name: "Talk to us" }));
    await loadFields();

    expect(shownFace()).toBe(t("EarnLanding.contact.form.title"));
    wait(FOCUS_AFTER_GLIDE_MS - 1);
    expect(document.activeElement).toBe(document.body);
    wait(1);
    expect(document.activeElement).toBe(nameField());
  });
});

describe("ContactCard", () => {
  it("turns to its fields and back, the focus going along", async () => {
    renderCard();
    await openForm();
    expect(document.activeElement).toBe(nameField());

    fireEvent.keyDown(nameField(), { key: "Escape" });
    wait(FOCUS_AFTER_TURN_MS);
    expect(shownFace()).toBe(t("EarnLanding.contact.title"));
    expect(document.activeElement?.textContent).toBe(t("EarnLanding.contact.open"));
  });

  it("keeps its offer up while the fields can't load, and turns to them once they can", async () => {
    const load = vi.spyOn(contactContext, "loadForm").mockRejectedValue(new Error("offline"));
    renderCard();
    await openForm();
    expect(load).toHaveBeenCalled();
    expect(shownFace()).toBe(t("EarnLanding.contact.title"));

    load.mockRestore();
    await openForm();
    expect(shownFace()).toBe(t("EarnLanding.contact.form.title"));
  });

  it("marks what is missing, focuses the first of it and sends nothing", async () => {
    const request = vi.spyOn(contactRequest, "sendContactRequest");
    renderCard();
    await openForm();
    fillIn({ name: ADA.name, email: "not an address" });
    await send();

    expect(screen.getByRole("alert").textContent).toBe(t("EarnLanding.contact.form.incomplete"));
    const marked = Array.from(document.querySelectorAll<HTMLInputElement>('[aria-invalid="true"]'));
    expect(marked.map(({ name }) => name)).toEqual(["company", "email"]);
    expect(document.activeElement).toBe(marked[0]);
    expect(request).not.toHaveBeenCalled();
  });

  it("says something is missing until the last marked field is put right", async () => {
    renderCard();
    await openForm();
    fillIn({ name: ADA.name });
    await send();

    fillIn({ company: ADA.company });
    expect(screen.queryByRole("alert")).not.toBeNull();
    fillIn({ email: ADA.email });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says so when the request did not get through, and keeps what was typed", async () => {
    vi.spyOn(contactRequest, "sendContactRequest").mockResolvedValue(false);
    renderCard();
    await openForm();
    fillIn(ADA);
    await send();

    expect(screen.getByRole("alert").textContent).toBe(t("EarnLanding.contact.form.failed"));
    expect(shownFace()).toBe(t("EarnLanding.contact.form.title"));
    expect(nameField()).toHaveProperty("value", ADA.name);
  });

  it("thanks the sender once the team has the request", async () => {
    const request = vi.spyOn(contactRequest, "sendContactRequest").mockResolvedValue(true);
    renderCard();
    await openForm();
    fillIn({ ...ADA, name: `  ${ADA.name} ` });
    await send();

    expect(request).toHaveBeenCalledExactlyOnceWith(ADA);
    expect(shownFace()).toBe(t("EarnLanding.contact.done.title"));
    expect(document.activeElement?.textContent).toContain(ADA.email);
  });
});
