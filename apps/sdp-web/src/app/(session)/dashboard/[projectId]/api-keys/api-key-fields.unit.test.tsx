// @vitest-environment jsdom

import { API_KEY_MAX_SIGNING_WALLETS } from "@sdp/types/api-keys";
import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FormEvent } from "react";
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

const OPS_WALLETS = [wallet("wallet_east", "ops-east", 2), wallet("wallet_west", "ops-west", 3)];
const WALLETS = [wallet("wallet_treasury", "Treasury", 1), ...OPS_WALLETS];

/** `count` wallets the "ops-" search hides, then the two it shows. */
function vaultsAndOps(count: number): PaymentsDashboardWallet[] {
  const vaults = Array.from({ length: count }, (_, index) =>
    wallet(`wallet_vault_${index}`, `Vault ${index}`, index + 10)
  );
  return [...vaults, ...OPS_WALLETS];
}

function renderPicker(wallets: PaymentsDashboardWallet[], selectedWalletIds: string[]) {
  const onChange = vi.fn<(selectedWalletIds: string[]) => void>();
  const user = userEvent.setup();
  render(
    <EnglishI18n>
      <ApiKeyWalletPicker
        selectedWalletIds={selectedWalletIds}
        wallets={wallets}
        onChange={onChange}
      />
    </EnglishI18n>
  );
  return { user, onChange };
}

async function searchOps(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Search wallets"), "ops-");
  expect(screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"))).toEqual([
    "Select ops-east",
    "Select ops-west",
  ]);
}

afterEach(() => {
  cleanup();
});

describe("ApiKeyWalletPicker", () => {
  it("selects every wallet the search shows, keeping the ones already picked", async () => {
    const { user, onChange } = renderPicker(WALLETS, ["wallet_treasury", "wallet_east"]);
    await searchOps(user);

    await user.click(screen.getByRole("button", { name: "Select all" }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith([
      "wallet_treasury",
      "wallet_east",
      "wallet_west",
    ]);
  });

  it("clears only the wallets the search shows", async () => {
    const { user, onChange } = renderPicker(WALLETS, [
      "wallet_treasury",
      "wallet_east",
      "wallet_west",
    ]);
    await searchOps(user);

    await user.click(screen.getByRole("button", { name: "Clear" }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith(["wallet_treasury"]);
  });

  it("keeps Enter in the search from submitting the form around it", async () => {
    const onSubmit = vi.fn((event: FormEvent<HTMLFormElement>) => event.preventDefault());
    const user = userEvent.setup();
    render(
      <EnglishI18n>
        <form onSubmit={onSubmit}>
          <ApiKeyWalletPicker selectedWalletIds={[]} wallets={WALLETS} onChange={vi.fn()} />
          <button type="submit">Save</button>
        </form>
      </EnglishI18n>
    );

    await user.type(screen.getByLabelText("Search wallets"), "ops{Enter}");

    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("ticks no further wallet once the key holds the most it may, and still clears a ticked one", () => {
    const wallets = vaultsAndOps(API_KEY_MAX_SIGNING_WALLETS);
    renderPicker(
      wallets,
      wallets.slice(0, API_KEY_MAX_SIGNING_WALLETS).map((item) => item.id)
    );

    expect(screen.getByRole("checkbox", { name: "Select ops-east" })).toHaveProperty(
      "disabled",
      true
    );
    expect(screen.getByRole("checkbox", { name: "Select Vault 0" })).toHaveProperty(
      "disabled",
      false
    );
  });

  it.each([
    [API_KEY_MAX_SIGNING_WALLETS - 2, false],
    [API_KEY_MAX_SIGNING_WALLETS - 1, true],
  ])(
    "disables Select all past the limit (%i picked outside the search): %s",
    async (picked, disabled) => {
      const wallets = vaultsAndOps(picked);
      const { user } = renderPicker(
        wallets,
        wallets.slice(0, picked).map((item) => item.id)
      );
      await searchOps(user);

      expect(screen.getByRole("button", { name: "Select all" })).toHaveProperty(
        "disabled",
        disabled
      );
    }
  );
});
