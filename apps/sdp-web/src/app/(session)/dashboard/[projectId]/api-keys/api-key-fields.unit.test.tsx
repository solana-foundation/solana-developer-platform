// @vitest-environment jsdom

import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnglishI18n } from "@/test/i18n";
import { syntheticWalletAddress } from "@/test/wallets";
import { ApiKeyWalletPicker } from "./api-key-fields";

function wallet(id: string, label: string, index: number): PaymentsDashboardWallet {
  return {
    id,
    walletId: id,
    publicKey: syntheticWalletAddress(index),
    label,
    isRuntimeExecutionAllowed: true,
  };
}

const WALLETS = [
  wallet("wallet_treasury", "Treasury", 1),
  wallet("wallet_east", "ops-east", 2),
  wallet("wallet_west", "ops-west", 3),
];

async function searchPicker(selectedWalletIds: string[]) {
  const onChange = vi.fn<(selectedWalletIds: string[]) => void>();
  const user = userEvent.setup();
  render(
    <EnglishI18n>
      <ApiKeyWalletPicker
        selectedWalletIds={selectedWalletIds}
        wallets={WALLETS}
        onChange={onChange}
      />
    </EnglishI18n>
  );
  await user.type(screen.getByLabelText("Search wallets"), "ops-");
  expect(screen.queryByRole("checkbox", { name: "Select Treasury" })).toBeNull();
  return { user, onChange };
}

afterEach(() => {
  cleanup();
});

describe("ApiKeyWalletPicker", () => {
  it("selects every wallet the search shows, keeping the ones already picked", async () => {
    const { user, onChange } = await searchPicker(["wallet_treasury", "wallet_east"]);

    await user.click(screen.getByRole("button", { name: "Select all" }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith([
      "wallet_treasury",
      "wallet_east",
      "wallet_west",
    ]);
  });

  it("clears only the wallets the search shows", async () => {
    const { user, onChange } = await searchPicker([
      "wallet_treasury",
      "wallet_east",
      "wallet_west",
    ]);

    await user.click(screen.getByRole("button", { name: "Clear" }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith(["wallet_treasury"]);
  });
});
