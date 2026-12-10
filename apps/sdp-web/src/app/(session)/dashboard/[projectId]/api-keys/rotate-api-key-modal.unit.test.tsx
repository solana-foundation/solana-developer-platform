// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import useSWR from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testApiKey } from "@/test/api-keys";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { EnglishI18n } from "@/test/i18n";
import { FreshSWRCache } from "@/test/swr";
import { fetchApiKeyClient } from "./api-keys.data";
import { apiKeysQueryKeys } from "./api-keys-query-key";
import { RotateApiKeyModal } from "./rotate-api-key-modal";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const OLD_KEY = testApiKey({ id: "key_old" });
const OLD_KEY_PATH = "/api/dashboard/api-keys/key_old";
const REPLACEMENT_SECRET = "sf_test_replacement_secret";

function Providers({ children }: { children: ReactNode }) {
  return (
    <EnglishI18n>
      <FreshSWRCache>{children}</FreshSWRCache>
    </EnglishI18n>
  );
}

/** The key's status as its page behind the dialog shows it, from that page's SWR entry. */
function KeyStatusBehindDialog() {
  const { data } = useSWR(
    apiKeysQueryKeys.detail(OLD_KEY.id),
    ([, keyId]) => fetchApiKeyClient(keyId),
    { fallbackData: OLD_KEY, revalidateOnMount: false }
  );
  return <p>Key status: {data.status}</p>;
}

function renderRotate(onDone: (replacementKeyId: string) => void) {
  render(
    <>
      <KeyStatusBehindDialog />
      <RotateApiKeyModal
        keyId={OLD_KEY.id}
        keyName={OLD_KEY.name}
        onCancel={vi.fn()}
        onDone={onDone}
      />
    </>,
    { wrapper: Providers }
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RotateApiKeyModal", () => {
  it.each([
    [
      "the API's refusal",
      () =>
        dashboardErrorResponse(
          409,
          "This key was already rotated. Revoke it and create a new one."
        ),
      "This key was already rotated. Revoke it and create a new one.",
    ],
    [
      "the check-the-list copy for a lost answer",
      () => dashboardErrorResponse(503, "Service unavailable"),
      "We couldn’t confirm whether this was created — check the list before trying again.",
    ],
  ])("shows %s, no secret, and the key as the API now has it", async (_case, answer, alert) => {
    stubDashboardFetch(({ path }) =>
      path === OLD_KEY_PATH
        ? dashboardDataResponse(200, testApiKey({ id: "key_old", status: "deactivated" }))
        : answer()
    );
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderRotate(onDone);

    await user.click(screen.getByRole("button", { name: "Rotate key" }));

    expect((await screen.findByRole("alert")).textContent).toBe(alert);
    expect(await screen.findByText("Key status: deactivated")).toBeTruthy();
    expect(screen.queryByText("API key generated")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("shows the replacement's secret once, and Done clears it and opens the replacement", async () => {
    stubDashboardFetch(() =>
      dashboardDataResponse(200, {
        apiKey: {
          id: "key_new",
          name: "Payouts worker",
          key: REPLACEMENT_SECRET,
          keyPrefix: "sf_test_repl",
        },
        previousKey: { id: "key_old", revokedAt: "2026-12-09T12:00:00.000Z" },
      })
    );
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderRotate(onDone);

    await user.click(screen.getByRole("button", { name: "Rotate key" }));
    expect(await screen.findByDisplayValue(REPLACEMENT_SECRET)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Done" }));

    expect(onDone).toHaveBeenCalledExactlyOnceWith("key_new");
    expect(screen.queryByDisplayValue(REPLACEMENT_SECRET)).toBeNull();
  });
});
