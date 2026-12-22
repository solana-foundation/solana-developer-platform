// @vitest-environment jsdom

import type { Action } from "@sdp/types/actions";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceDashboardSearchParams } from "@/lib/dashboard-url-state";
import { testApiKeyWallet } from "@/test/api-keys";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardWrites,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { required } from "@/test/required";
import { stubResizeObserver } from "@/test/resize-observer";
import { FreshSWRCache } from "@/test/swr";
import { restoreWindowLocation } from "@/test/window-location";
import { ApiKeyAuthoringWorkspace } from "./api-key-authoring-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => ({
    sdpEnvironment: "sandbox",
    dashboardCacheScope: { orgId: "org_test", userId: "user_test" },
    selectedProjectId: "prj_test_sandbox",
  }),
}));

const WALLET_A = testApiKeyWallet("wallet_a", "Treasury", 1);
const WALLET_B = { ...testApiKeyWallet("wallet_b", "Ops", 2), isRuntimeExecutionAllowed: false };

const OFFERED: Action[] = [
  "transfers.read",
  "transfers.execute",
  "recurring.read",
  "recurring.manage",
  "recurring.execute",
  "wallets.read",
];
const DEVELOPER_GRANTS = ["transfers.read", "recurring.manage", "wallets.read"];

const NOW = "2026-03-01T12:00:00.000Z";
const NEW_KEY_SECRET = "sf_test_new_key_secret";

function Providers({ children }: { children: ReactNode }) {
  return (
    <EnglishI18n>
      <FreshSWRCache>{children}</FreshSWRCache>
    </EnglishI18n>
  );
}

/** Answers the background wallet read with both wallets, and every write with `write`. */
function answerWalletsAnd(write: () => Response | Promise<Response>) {
  return stubDashboardFetch(({ method }) =>
    method === "GET" ? Response.json({ data: { wallets: [WALLET_A, WALLET_B] } }) : write()
  );
}

function createdResponse() {
  return dashboardDataResponse(201, {
    apiKey: { id: "key_new", name: "Partner backend", key: NEW_KEY_SECRET, keyPrefix: "sf_t" },
  });
}

function answerCreated() {
  return answerWalletsAnd(createdResponse);
}

function renderNamedKey() {
  const user = userEvent.setup();
  render(
    <ApiKeyAuthoringWorkspace initialWallets={[WALLET_A, WALLET_B]} offeredActions={OFFERED} />,
    {
      wrapper: Providers,
    }
  );
  return user;
}

async function openNamedKey() {
  const user = renderNamedKey();
  await user.type(screen.getByLabelText("Name"), "Partner backend");
  return user;
}

type FormSelect = "API permissions" | "Wallet access" | "Expires";

function selectNamed(name: FormSelect) {
  return screen.getByRole("combobox", { name });
}

async function openSelect(user: ReturnType<typeof userEvent.setup>, select: FormSelect) {
  const trigger = selectNamed(select);
  await user.click(trigger);
  await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
}

async function pick(user: ReturnType<typeof userEvent.setup>, select: FormSelect, option: string) {
  await openSelect(user, select);
  await user.click(await screen.findByRole("option", { name: option }));
}

async function openReadyKey() {
  const user = await openNamedKey();
  await pick(user, "Wallet access", "All wallets in this environment");
  return user;
}

function openTab(tab: "details" | "security") {
  act(() => replaceDashboardSearchParams({ tab: tab === "details" ? null : tab }));
}

function createButton() {
  return screen.getByRole("button", { name: "Create key" });
}

beforeEach(() => {
  resetDashboardNavigation();
  vi.setSystemTime(new Date(NOW));
  stubResizeObserver();
  answerWalletsAnd(() => dashboardErrorResponse(400, "No write expected"));
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("ApiKeyAuthoringWorkspace access", () => {
  it("opens the collapsed grid on the role's grants, and a single edit there shows Custom until a role is picked", async () => {
    const user = renderNamedKey();
    const viewPermissions = screen.getByRole("button", { name: "View permissions" });
    expect(viewPermissions.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("checkbox")).toBeNull();

    await user.click(viewPermissions);
    expect(screen.getByRole("checkbox", { name: "Manage on Recurring payments" })).toHaveProperty(
      "checked",
      true
    );
    expect(screen.getByRole("checkbox", { name: "Execute on Transfers" })).toHaveProperty(
      "checked",
      false
    );
    expect(selectNamed("API permissions").textContent).toBe("Developer");

    await user.click(screen.getByRole("checkbox", { name: "Execute on Transfers" }));
    expect(selectNamed("API permissions").textContent).toBe("Custom");
    expect(screen.getByText("5 permissions")).toBeTruthy();
    const includedRead = screen.getByRole("checkbox", { name: "Read on Transfers" });
    expect(includedRead).toHaveProperty("checked", true);
    expect(includedRead.hasAttribute("disabled")).toBe(true);

    await openSelect(user, "API permissions");
    expect(
      (await screen.findByRole("option", { name: "Custom" })).getAttribute("aria-disabled")
    ).toBe("true");
    await user.click(screen.getByRole("option", { name: "Read only" }));
    expect(selectNamed("API permissions").textContent).toBe("Read only");
    expect(screen.getByRole("checkbox", { name: "Execute on Transfers" })).toHaveProperty(
      "checked",
      false
    );
    expect(screen.getByRole("checkbox", { name: "Manage on Recurring payments" })).toHaveProperty(
      "checked",
      false
    );
  });
});

describe("ApiKeyAuthoringWorkspace wallets", () => {
  it("counts the ticked wallets out of every wallet, signing or not, when restricted", async () => {
    const user = renderNamedKey();
    await pick(user, "Wallet access", "Selected wallets");
    expect(screen.getByText("0 of 2 selected")).toBeTruthy();
    await user.click(screen.getByRole("checkbox", { name: "Select Ops" }));
    expect(screen.getByText("1 of 2 selected")).toBeTruthy();
    await user.click(screen.getByRole("checkbox", { name: "Select Treasury" }));
    expect(screen.getByText("2 of 2 selected")).toBeTruthy();
  });

  it("keeps the chosen wallet access, and leaves it unchosen, when the role changes", async () => {
    const fetchMock = answerCreated();
    const user = await openNamedKey();
    await pick(user, "API permissions", "Admin");
    expect(selectNamed("Wallet access").textContent).toBe("Choose wallet access");

    await pick(user, "Wallet access", "Selected wallets");
    await user.click(screen.getByRole("checkbox", { name: "Select Ops" }));
    await pick(user, "API permissions", "Read only");
    expect(selectNamed("Wallet access").textContent).toBe("Selected wallets");
    expect(screen.getByRole("checkbox", { name: "Select Ops" })).toHaveProperty("checked", true);
    await user.click(createButton());

    await screen.findByDisplayValue(NEW_KEY_SECRET);
    expect(sentDashboardWrites(fetchMock).map((write) => write.body)).toEqual([
      {
        name: "Partner backend",
        grants: ["transfers.read", "recurring.read", "wallets.read"],
        walletScope: "selected",
        walletIds: [WALLET_B.id],
        expiresAt: "2026-05-30T12:00:00.000Z",
      },
    ]);
  });

  it("sends No wallets as Selected with no wallet ids, dropping the ticked ones", async () => {
    const fetchMock = answerCreated();
    const user = await openNamedKey();
    await pick(user, "Wallet access", "Selected wallets");
    await user.click(screen.getByRole("checkbox", { name: "Select Ops" }));
    await pick(user, "Wallet access", "No wallets");
    await user.click(createButton());

    await screen.findByDisplayValue(NEW_KEY_SECRET);
    expect(sentDashboardWrites(fetchMock).map((write) => write.body)).toEqual([
      {
        name: "Partner backend",
        grants: DEVELOPER_GRANTS,
        walletScope: "selected",
        walletIds: [],
        expiresAt: "2026-05-30T12:00:00.000Z",
      },
    ]);
  });
});

describe("ApiKeyAuthoringWorkspace saving", () => {
  it("holds Create until wallet access is chosen, then creates a Developer key expiring 90 days from Create, shows its secret once, and Done opens it", async () => {
    vi.stubEnv("TZ", "America/Toronto");
    const fetchMock = answerCreated();
    const user = renderNamedKey();
    expect(screen.getByText(/^Expires on May 30, 2026.*8:00\sAM$/)).toBeTruthy();
    await user.type(screen.getByLabelText("Name"), "Partner backend");
    expect(createButton().hasAttribute("disabled")).toBe(true);
    await pick(user, "Wallet access", "All wallets in this environment");

    vi.setSystemTime(new Date("2026-03-01T12:05:00.000Z"));
    await user.click(createButton());

    expect(await screen.findByDisplayValue(NEW_KEY_SECRET)).toBeTruthy();
    expect(sentDashboardWrites(fetchMock)).toEqual([
      {
        path: "/api/dashboard/api-keys",
        method: "POST",
        idempotencyKey: expect.any(String),
        body: {
          name: "Partner backend",
          grants: DEVELOPER_GRANTS,
          walletScope: "all",
          expiresAt: "2026-05-30T12:05:00.000Z",
        },
      },
    ]);

    await user.click(screen.getByRole("button", { name: "Done" }));

    expect(screen.queryByDisplayValue(NEW_KEY_SECRET)).toBeNull();
    expect(dashboardRouter.push).toHaveBeenCalledExactlyOnceWith(
      "/dashboard/prj_test_sandbox/api-keys/key_new"
    );
  });

  it("creates the key from Create only, never from submitting the form (Enter in Name)", async () => {
    const fetchMock = answerCreated();
    const user = await openReadyKey();
    fireEvent.submit(required(screen.getByLabelText("Name").closest("form")));
    await user.type(screen.getByLabelText("Name"), " v2");
    expect(sentDashboardWrites(fetchMock)).toEqual([]);

    await user.click(createButton());
    await screen.findByDisplayValue(NEW_KEY_SECRET);
    expect(sentDashboardWrites(fetchMock).map((write) => write.body)).toEqual([
      {
        name: "Partner backend v2",
        grants: DEVELOPER_GRANTS,
        walletScope: "all",
        expiresAt: "2026-05-30T12:00:00.000Z",
      },
    ]);
  });

  it.each([
    ["In 30 days", { expiresAt: "2026-03-31T12:00:00.000Z" }],
    ["In 1 year", { expiresAt: "2027-03-01T12:00:00.000Z" }],
    ["Never", {}],
  ])("sends the expiry %s picks", async (option, expiry) => {
    const fetchMock = answerCreated();
    const user = await openReadyKey();
    await pick(user, "Expires", option);
    await user.click(createButton());

    await screen.findByDisplayValue(NEW_KEY_SECRET);
    expect(sentDashboardWrites(fetchMock).map((write) => write.body)).toEqual([
      { name: "Partner backend", grants: DEVELOPER_GRANTS, walletScope: "all", ...expiry },
    ]);
  });

  it("holds Create until a custom expiry is picked, and sends the viewer's wall time in UTC", async () => {
    vi.stubEnv("TZ", "America/Toronto");
    const fetchMock = answerCreated();
    const user = await openReadyKey();
    await pick(user, "Expires", "Custom date");
    expect(createButton().hasAttribute("disabled")).toBe(true);

    await user.click(screen.getByLabelText("Expiry date"));
    await user.click(screen.getByRole("button", { name: /March 8th, 2026/ }));
    await user.click(screen.getByRole("combobox", { name: "Time Hours" }));
    await user.click(await screen.findByRole("option", { name: "03" }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    await user.click(createButton());

    await screen.findByDisplayValue(NEW_KEY_SECRET);
    expect(sentDashboardWrites(fetchMock).map((write) => write.body)).toEqual([
      {
        name: "Partner backend",
        grants: DEVELOPER_GRANTS,
        walletScope: "all",
        expiresAt: "2026-03-08T07:00:00.000Z",
      },
    ]);
  });

  it("sends Security's allowed IPs from Details, holding Create while one is invalid", async () => {
    const fetchMock = answerCreated();
    const user = await openReadyKey();

    openTab("security");
    const allowedIps = screen.getByLabelText("Allowed IP addresses (optional)");
    await user.type(allowedIps, "203.0.113.10{Enter}not-an-ip");
    openTab("details");
    expect(screen.getByText("Fix the allowed IPs on the Security tab.")).toBeTruthy();
    expect(createButton().hasAttribute("disabled")).toBe(true);

    openTab("security");
    await user.clear(screen.getByLabelText("Allowed IP addresses (optional)"));
    await user.type(screen.getByLabelText("Allowed IP addresses (optional)"), "203.0.113.10");
    openTab("details");
    expect(screen.queryByText("Fix the allowed IPs on the Security tab.")).toBeNull();
    await user.click(createButton());

    await screen.findByDisplayValue(NEW_KEY_SECRET);
    expect(sentDashboardWrites(fetchMock).map((write) => write.body)).toEqual([
      {
        name: "Partner backend",
        grants: DEVELOPER_GRANTS,
        walletScope: "all",
        expiresAt: "2026-05-30T12:00:00.000Z",
        allowedIps: ["203.0.113.10"],
      },
    ]);
  });

  it("locks the form while a create is in flight, so what it shows is what was sent", async () => {
    const created = Promise.withResolvers<Response>();
    answerWalletsAnd(() => created.promise);
    const user = await openReadyKey();
    await user.click(createButton());

    await user.type(screen.getByLabelText("Name"), " v2");
    expect(screen.getByLabelText("Name")).toHaveProperty("value", "Partner backend");
    expect(selectNamed("API permissions").hasAttribute("disabled")).toBe(true);

    created.resolve(createdResponse());
    await screen.findByDisplayValue(NEW_KEY_SECRET);
  });

  it("tells the user to check the list when a create's answer is lost", async () => {
    answerWalletsAnd(() => dashboardErrorResponse(503, "Service unavailable"));
    const user = await openReadyKey();
    await user.click(createButton());

    expect(
      await screen.findByText(
        "We couldn’t confirm whether this was created — check the list before trying again."
      )
    ).toBeTruthy();
    expect(dashboardRouter.push).not.toHaveBeenCalled();
  });
});
