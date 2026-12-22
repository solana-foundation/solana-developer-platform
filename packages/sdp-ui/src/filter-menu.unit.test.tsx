// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FilterMenu,
  FilterMenuChecks,
  FilterMenuOptions,
  FilterMenuSearchOptions,
} from "./filter-menu";
import { EnglishUiI18nProvider } from "./testing/english-ui-i18n";

function setViewport(width: number) {
  const mediaQueryList = {
    matches: width < 640,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  vi.stubGlobal("matchMedia", () => mediaQueryList);
}

function ContactsFilters() {
  const [type, setType] = useState<string>();
  const [address, setAddress] = useState<string>();
  return (
    <FilterMenu
      label="Filter"
      searchPlaceholder="Filter by…"
      sections={[
        {
          id: "type",
          label: "Type",
          value: type,
          content: (
            <FilterMenuOptions
              value={type}
              anyLabel="Any type"
              options={[
                { value: "individual", label: "Individual" },
                { value: "business", label: "Business" },
              ]}
              onChange={setType}
            />
          ),
        },
        {
          id: "address",
          label: "Address",
          value: address,
          content: (
            <FilterMenuOptions
              value={address}
              anyLabel="Any address"
              options={[{ value: "without", label: "No address" }]}
              onChange={setAddress}
            />
          ),
        },
      ]}
    />
  );
}

// The phone flow opens and closes the modal menu three times and types seven keystrokes; as the
// file's first test it also absorbs jsdom/Radix warm-up, which together exceed vitest's 5s default
// on loaded CI runners.
const PHONE_FLOW_TIMEOUT_MS = 15_000;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Contacts filter menu at phone widths", () => {
  it.each([360, 390])(
    "keeps choices in one panel at %ipx and supports selecting and clearing",
    async (width) => {
      setViewport(width);
      const user = userEvent.setup();
      render(<ContactsFilters />);
      await user.click(screen.getByRole("button", { name: "Filter" }));
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      await user.click(screen.getByRole("menuitemradio", { name: "Business" }));
      await user.click(await screen.findByRole("button", { name: /^Filter\s*1$/ }));
      expect(
        screen.getByRole("menuitemradio", { name: "Business" }).getAttribute("aria-checked")
      ).toBe("true");
      await user.click(screen.getByRole("menuitemradio", { name: "Any type" }));
      await user.click(await screen.findByRole("button", { name: "Filter" }));
      await user.type(screen.getByPlaceholderText("Filter by…"), "Address");
      expect(screen.queryByRole("menuitemradio", { name: "Business" })).toBeNull();
      await user.click(screen.getByRole("menuitemradio", { name: "No address" }));
      await user.click(await screen.findByRole("button", { name: /^Filter\s*1$/ }));
      expect(screen.getByRole("menuitemradio", { name: "Business" })).toBeTruthy();
      expect(
        screen.getByRole("menuitemradio", { name: "No address" }).getAttribute("aria-checked")
      ).toBe("true");
    },
    PHONE_FLOW_TIMEOUT_MS
  );

  it("keeps submenus at tablet widths", async () => {
    setViewport(768);
    const user = userEvent.setup();
    render(<ContactsFilters />);
    await user.click(screen.getByRole("button", { name: "Filter" }));
    expect(screen.queryByRole("menuitemradio", { name: "Business" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Type" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Business" }));
    expect(await screen.findByRole("button", { name: /^Filter\s*1$/ })).toBeTruthy();
  });
});

const TREASURY = "Treasury111111111111111111111111111111111111";
const RESERVE = "Reserve1111111111111111111111111111111111111";
const STRANGER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

function WalletFilter({ emptyLabel }: { emptyLabel?: (text: string) => string | undefined }) {
  const [status, setStatus] = useState<string>();
  const [wallet, setWallet] = useState<string>();
  return (
    <EnglishUiI18nProvider>
      <FilterMenu
        label="Filter"
        searchPlaceholder="Filter by…"
        sections={[
          {
            id: "status",
            label: "Status",
            value: status,
            content: (
              <FilterMenuOptions
                anyLabel="Any status"
                onChange={setStatus}
                options={[
                  { value: "open", label: "Open" },
                  { value: "closed", label: "Closed" },
                ]}
                value={status}
              />
            ),
          },
          {
            id: "wallet",
            label: "Wallet",
            value: wallet,
            content: (
              <FilterMenuSearchOptions
                anyLabel="Any"
                emptyLabel={emptyLabel}
                onChange={setWallet}
                options={[
                  { value: "wallet-1", label: "Treasury", detail: "Trea…1111", keywords: TREASURY },
                  { value: "wallet-2", label: "Reserve", detail: "Rese…1111", keywords: RESERVE },
                ]}
                queryOption={(text) =>
                  text.length === STRANGER.length && text !== TREASURY && text !== RESERVE
                    ? { value: text, label: "Pasted" }
                    : null
                }
                searchPlaceholder="Name or address"
                value={wallet}
              />
            ),
          },
        ]}
      />
      <output>{wallet ?? "any wallet"}</output>
    </EnglishUiI18nProvider>
  );
}

const optionNames = () =>
  screen.queryAllByRole("menuitemradio").map((option) => option.textContent?.trim());

describe("Filter section with its own search", () => {
  /**
   * Opens Wallet at tablet width, where it is a submenu, and waits for its field to take focus.
   * By keyboard: jsdom has no layout, so a pointer leaving the section's row never counts as
   * heading for its submenu, and Radix closes it.
   */
  async function openWallets(props: Parameters<typeof WalletFilter>[0] = {}) {
    setViewport(768);
    const user = userEvent.setup();
    render(<WalletFilter {...props} />);
    await user.click(screen.getByRole("button", { name: "Filter" }));
    screen.getByRole("menuitem", { name: "Wallet" }).focus();
    await user.keyboard("{ArrowRight}");
    const field = await screen.findByRole("textbox", { name: "Name or address" });
    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    return { field, user };
  }

  it("finds a choice by its name, its detail or text it never shows", async () => {
    const { field, user } = await openWallets();
    expect(optionNames()).toEqual(["Any", "Treasury Trea…1111", "Reserve Rese…1111"]);

    await user.keyboard("res");
    expect(optionNames()).toEqual(["Reserve Rese…1111"]);
    await user.clear(field);
    await user.keyboard("trea…");
    expect(optionNames()).toEqual(["Treasury Trea…1111"]);
    await user.clear(field);
    await user.paste(` ${RESERVE} `);
    expect(optionNames()).toEqual(["Reserve Rese…1111"]);
  });

  it("picks the only match on Enter, and closes the menu", async () => {
    const { field, user } = await openWallets();
    // Two choices are left, so Enter picks neither.
    await user.keyboard("1111{Enter}");
    expect(screen.getByText("any wallet")).toBeTruthy();

    await user.clear(field);
    await user.keyboard("treasury{Enter}");
    expect(screen.getByText("wallet-1")).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("offers a value typed whole that no choice carries", async () => {
    const { user } = await openWallets();
    await user.paste(STRANGER);
    expect(optionNames()).toEqual(["Pasted"]);
    await user.keyboard("{Enter}");
    expect(screen.getByText(STRANGER)).toBeTruthy();
  });

  it("says when nothing matches, in the caller's words where it has some", async () => {
    const { field, user } = await openWallets({
      emptyLabel: (text) => (text === "elsewhere" ? "Look elsewhere" : undefined),
    });
    await user.keyboard("nobody");
    expect(optionNames()).toEqual([]);
    expect(screen.getByText("No matches for your search.")).toBeTruthy();
    await user.clear(field);
    await user.keyboard("elsewhere");
    expect(screen.getByText("Look elsewhere")).toBeTruthy();
  });

  it("announces the only match, and when there is none, from one live region", async () => {
    const { field, user } = await openWallets();
    const region = document.querySelector('[aria-live="polite"]');
    const unseen = () => region?.classList.contains("sr-only");
    expect(region?.textContent).toBe("");
    await user.keyboard("res");
    expect(region?.textContent).toBe("Reserve is the only match. Press Enter to select it.");
    // The highlight already says so on screen.
    expect(unseen()).toBe(true);
    await user.keyboard("t");
    expect(region?.textContent).toBe("No matches for your search.");
    expect(unseen()).toBe(false);
    await user.clear(field);
    await user.keyboard("1111");
    expect(optionNames()).toHaveLength(2);
    expect(region?.textContent).toBe("");
    // A region mounted with its words in it is not announced, so it has to be the same one.
    expect(document.querySelector('[aria-live="polite"]')).toBe(region);
  });

  /** Moves the pointer down onto a choice by this many pixels: user-event's moves cover none. */
  const movePointer = (choice: HTMLElement, distance = 4) =>
    fireEvent.pointerMove(choice, { pointerType: "mouse", movementX: 0, movementY: distance });

  it("keeps the field's focus while the pointer crosses the choices", async () => {
    const { field, user } = await openWallets();
    await user.keyboard("t");
    const treasury = screen.getByRole("menuitemradio", { name: /Treasury/ });
    movePointer(treasury);
    // user-event names no element the pointer left for, so React would see it enter the panel anew.
    fireEvent.pointerLeave(treasury, { pointerType: "mouse", relatedTarget: field });
    expect(document.activeElement).toBe(field);
    // The section's own row does take focus, and the pointer's way in hands it back.
    screen.getByRole("menuitem", { name: "Wallet" }).focus();
    await user.hover(field);
    expect(document.activeElement).toBe(field);
  });

  it("picks the choice last hovered on Enter, once the arrows have reached the list", async () => {
    const { field, user } = await openWallets();
    await user.keyboard("{ArrowDown}");
    const reserve = screen.getByRole("menuitemradio", { name: /Reserve/ });
    movePointer(reserve);
    fireEvent.pointerLeave(reserve, { pointerType: "mouse", relatedTarget: field });
    expect(document.activeElement).toBe(reserve);
    await user.keyboard("{Enter}");
    expect(screen.getByText("wallet-2")).toBeTruthy();
  });

  it("keeps the arrows' place when they scroll the list under a resting pointer", async () => {
    const { user } = await openWallets();
    await user.keyboard("{ArrowDown}");
    movePointer(screen.getByRole("menuitemradio", { name: /Reserve/ }), 0);
    expect(document.activeElement?.textContent?.trim()).toBe("Any");
  });

  it("moves between the field and the choices with the arrows", async () => {
    const { field, user } = await openWallets();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent?.trim()).toBe("Any");
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(field);
    // Its submenu holds nothing above it.
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(field);

    // With text to move through, the left arrow is the caret's; without, it closes the submenu.
    await user.keyboard("res{ArrowLeft}");
    expect(document.activeElement).toBe(field);
    await user.clear(field);
    await user.keyboard("{ArrowLeft}");
    expect(screen.queryByRole("textbox", { name: "Name or address" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Wallet" }));
  });

  it("moves between the menu's own search and the sections with the arrows", async () => {
    setViewport(768);
    const user = userEvent.setup();
    render(<WalletFilter />);
    await user.click(screen.getByRole("button", { name: "Filter" }));
    const search = screen.getByRole("textbox", { name: "Filter by…" });
    await user.type(search, "wal{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Wallet" }));
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(search);
  });

  it("goes through every search field and choice in turn at phone width", async () => {
    setViewport(390);
    const user = userEvent.setup();
    render(<WalletFilter />);
    await user.click(screen.getByRole("button", { name: "Filter" }));
    const search = screen.getByRole("textbox", { name: "Filter by…" });
    const stops = [
      search,
      ...["Any status", "Open", "Closed"].map((name) =>
        screen.getByRole("menuitemradio", { name })
      ),
      screen.getByRole("textbox", { name: "Name or address" }),
      ...["Any", /Treasury/, /Reserve/].map((name) => screen.getByRole("menuitemradio", { name })),
    ];
    await user.click(search);
    for (const stop of stops.slice(1)) {
      await user.keyboard("{ArrowDown}");
      expect(document.activeElement).toBe(stop);
    }
    for (const stop of stops.slice(0, -1).reverse()) {
      await user.keyboard("{ArrowUp}");
      expect(document.activeElement).toBe(stop);
    }
  });

  it.each(["one choice", "several"])(
    "keeps the field the arrows reach when that scrolls a section of %s past a resting pointer",
    async (kind) => {
      setViewport(390);
      const user = userEvent.setup();
      const options = [{ value: "open", label: "Open" }];
      const choices =
        kind === "several" ? (
          <FilterMenuChecks onChange={() => undefined} options={options} values={[]} />
        ) : (
          <FilterMenuOptions
            anyLabel="Any status"
            onChange={() => undefined}
            options={options}
            value={undefined}
          />
        );
      render(
        <EnglishUiI18nProvider>
          <FilterMenu
            label="Filter"
            searchPlaceholder="Filter by…"
            sections={[
              { id: "status", label: "Status", content: choices },
              {
                id: "wallet",
                label: "Wallet",
                content: (
                  <FilterMenuSearchOptions
                    anyLabel="Any"
                    onChange={() => undefined}
                    options={[]}
                    searchPlaceholder="Name or address"
                    value={undefined}
                  />
                ),
              },
            ]}
          />
        </EnglishUiI18nProvider>
      );
      await user.click(screen.getByRole("button", { name: "Filter" }));
      const open = screen.getByRole(kind === "several" ? "menuitemcheckbox" : "menuitemradio", {
        name: "Open",
      });
      const field = screen.getByRole("textbox", { name: "Name or address" });
      movePointer(open);
      expect(document.activeElement).toBe(open);
      await user.keyboard("{ArrowDown}");
      const still = { pointerType: "mouse", movementX: 0, movementY: 0 };
      fireEvent.pointerLeave(open, { ...still, relatedTarget: field });
      expect(document.activeElement).toBe(field);
      fireEvent.pointerMove(open, still);
      expect(document.activeElement).toBe(field);
      // One that really moves still takes it, as in any menu.
      movePointer(open);
      expect(document.activeElement).toBe(open);
    }
  );

  it.each(["Shift", "Alt", "Control", "Meta"])(
    "leaves an arrow held with %s to the field, which may select text with it",
    async (held) => {
      const { field, user } = await openWallets();
      await user.keyboard(`res{${held}>}{ArrowDown}{/${held}}`);
      expect(document.activeElement).toBe(field);
      await user.keyboard("{ArrowDown}");
      expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: /Reserve/ }));
    }
  );

  // Safari ends the word before the Enter that accepts it, so there only the key's code says so.
  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "leaves the keys an input method is using to it: %o",
    async (composing) => {
      const { field, user } = await openWallets();
      await user.keyboard("treasury");
      for (const key of ["ArrowDown", "Enter"]) {
        fireEvent.keyDown(field, { key, ...composing });
        expect(document.activeElement).toBe(field);
      }
      expect(screen.getByText("any wallet")).toBeTruthy();
      await user.keyboard("{Enter}");
      expect(screen.getByText("wallet-1")).toBeTruthy();
    }
  );

  it.each([768, 390])("leaves a section's date field its own arrows at %ipx", async (width) => {
    setViewport(width);
    const user = userEvent.setup();
    const content = ["From", "To"].map((label) => (
      <input aria-label={label} key={label} type="date" />
    ));
    render(
      <FilterMenu
        label="Filter"
        searchPlaceholder="Filter by…"
        sections={[{ id: "date", label: "Date", content }]}
      />
    );
    await user.click(screen.getByRole("button", { name: "Filter" }));
    if (width === 768) {
      screen.getByRole("menuitem", { name: "Date" }).focus();
      await user.keyboard("{ArrowRight}");
    }
    for (const field of [await screen.findByLabelText("From"), screen.getByLabelText("To")]) {
      field.focus();
      for (const key of ["ArrowUp", "ArrowDown"]) {
        // False once a handler prevents the key, which then never reaches the date's parts.
        expect(fireEvent.keyDown(field, { key })).toBe(true);
        expect(document.activeElement).toBe(field);
      }
    }
  });

  it("waits to be asked at phone width, where opening it would raise the keyboard", async () => {
    setViewport(390);
    const user = userEvent.setup();
    render(<WalletFilter />);
    await user.click(screen.getByRole("button", { name: "Filter" }));
    const field = screen.getByRole("textbox", { name: "Name or address" });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(document.activeElement).not.toBe(field);
    await user.type(field, "reserve{Enter}");
    expect(screen.getByText("wallet-2")).toBeTruthy();
  });

  it("goes up from the field to the section above it at phone width", async () => {
    setViewport(390);
    const user = userEvent.setup();
    render(<WalletFilter />);
    await user.click(screen.getByRole("button", { name: "Filter" }));
    const field = screen.getByRole("textbox", { name: "Name or address" });
    await user.type(field, "res{ArrowUp}");
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "Closed" }));
    await user.keyboard("{ArrowUp}{Enter}");
    await user.click(await screen.findByRole("button", { name: /^Filter\s*1$/ }));
    expect(screen.getByRole("menuitemradio", { name: "Open" }).getAttribute("aria-checked")).toBe(
      "true"
    );
  });
});
