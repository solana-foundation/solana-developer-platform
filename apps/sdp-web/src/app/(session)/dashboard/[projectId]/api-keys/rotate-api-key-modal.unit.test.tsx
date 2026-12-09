// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { EnglishI18n } from "@/test/i18n";
import { RotateApiKeyModal } from "./rotate-api-key-modal";

const REPLACEMENT_SECRET = "sf_test_replacement_secret";

function renderRotate(onDone: (replacementKeyId: string) => void) {
  render(
    <RotateApiKeyModal
      keyId="key_old"
      keyName="Payouts worker"
      onCancel={vi.fn()}
      onDone={onDone}
    />,
    { wrapper: EnglishI18n }
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RotateApiKeyModal", () => {
  it("shows the API's refusal in the dialog and no secret", async () => {
    stubDashboardFetch(() =>
      dashboardErrorResponse(409, "This key was already rotated. Revoke it and create a new one.")
    );
    const onDone = vi.fn();
    const user = userEvent.setup();
    renderRotate(onDone);

    await user.click(screen.getByRole("button", { name: "Rotate key" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "This key was already rotated. Revoke it and create a new one."
    );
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
