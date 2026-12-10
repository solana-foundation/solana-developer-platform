// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cryptoWalletAccount } from "@/test/counterparty-accounts";
import {
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { EnglishI18n } from "@/test/i18n";
import { required } from "@/test/required";
import { NewSolanaAddressForm } from "./new-solana-address-form";

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const ADDRESS = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

const account = cryptoWalletAccount({
  id: "cpa_new",
  counterpartyId: "cpty_jane",
  label: "Ops wallet",
  details: { network: "solana", address: ADDRESS },
});

function saved(): Response {
  return Response.json({ data: { account } }, { status: 201 });
}

function renderForm(answer: () => Response | Promise<Response>) {
  const onAdded = vi.fn();
  const onCancel = vi.fn();
  const fetchMock = stubDashboardFetch(answer);
  render(
    <NewSolanaAddressForm
      counterpartyId="cpty_jane"
      idPrefix="test-add"
      onAdded={onAdded}
      onCancel={onCancel}
    />,
    { wrapper: EnglishI18n }
  );
  return { onAdded, fetchMock, user: userEvent.setup() };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NewSolanaAddressForm", () => {
  it("says so when the text is not a Solana address, without saving it", async () => {
    const { user, fetchMock } = renderForm(saved);
    await user.type(screen.getByLabelText("Address"), "not-an-address");
    await user.click(screen.getByRole("button", { name: "Add address" }));

    expect(screen.getByText("Enter a valid Solana address.")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saves the address with its label and hands the saved account on", async () => {
    const { user, fetchMock, onAdded } = renderForm(saved);
    await user.type(screen.getByLabelText("Label"), "Ops wallet");
    await user.type(screen.getByLabelText("Address"), ADDRESS);
    await user.click(screen.getByRole("button", { name: "Add address" }));

    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(account));
    expect(sentDashboardRequests(fetchMock)).toEqual([
      expect.objectContaining({
        path: "/api/dashboard/counterparty/cpty_jane/accounts",
        method: "POST",
        body: {
          accountKind: "crypto_wallet",
          label: "Ops wallet",
          details: { network: "solana", address: ADDRESS },
        },
      }),
    ]);
  });

  it("sends no label when it is left blank", async () => {
    const { user, fetchMock, onAdded } = renderForm(saved);
    await user.type(screen.getByLabelText("Address"), ADDRESS);
    await user.click(screen.getByRole("button", { name: "Add address" }));

    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(account));
    expect(sentDashboardRequests(fetchMock).map((request) => request.body)).toEqual([
      { accountKind: "crypto_wallet", details: { network: "solana", address: ADDRESS } },
    ]);
  });

  it("holds Cancel and the fields while the address saves", async () => {
    const pending: ((response: Response) => void)[] = [];
    const { user, onAdded } = renderForm(
      () => new Promise<Response>((resolve) => pending.push(resolve))
    );
    await user.type(screen.getByLabelText("Address"), ADDRESS);
    await user.click(screen.getByRole("button", { name: "Add address" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Cancel" })).toHaveProperty("disabled", true)
    );
    expect(screen.getByLabelText("Label")).toHaveProperty("disabled", true);
    expect(screen.getByLabelText("Address")).toHaveProperty("disabled", true);
    expect(onAdded).not.toHaveBeenCalled();

    expect(pending).toHaveLength(1);
    required(pending[0])(saved());
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(account));
  });

  it("shows a refused save and lets the address be added again", async () => {
    const { user, fetchMock, onAdded } = renderForm(() =>
      dashboardErrorResponse(422, "This address is already saved.")
    );
    await user.type(screen.getByLabelText("Address"), ADDRESS);
    await user.click(screen.getByRole("button", { name: "Add address" }));

    expect(await screen.findByText("This address is already saved.")).toBeTruthy();
    expect(onAdded).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Address")).toHaveProperty("disabled", false);

    await user.click(screen.getByRole("button", { name: "Add address" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});
