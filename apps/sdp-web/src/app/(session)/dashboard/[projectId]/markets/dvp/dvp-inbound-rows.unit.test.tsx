// @vitest-environment jsdom
/**
 * Rows for trades another organization set up that name this project.
 *
 * The load-bearing question is which leg is the reader's, because that decides
 * which escrow address is shown — and that address is where they send money.
 * Getting it backwards would publish the counterparty's escrow as the one to
 * pay and take a real transfer with it, so both directions are covered.
 */

import { Table, TableBody } from "@solana/design-system/table";
import { cleanup, fireEvent, render as mount, waitFor, within } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import { InboundRows } from "./dvp-inbound-rows";
import type { DvpInboundLeg, DvpInboundTrade } from "./dvp-trades.data";

// A member who may write; the read-only cases live with each component's own viewer tests.
vi.mock("@/contexts/dashboard-workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/dashboard-workspace-context")>()),
  useCanWrite: () => true,
}));

// Each row owns a funding action, which reaches for the router on mount.
vi.mock("next/navigation", () => import("@/test/next-navigation"));
// The fund action links its transaction on the project's cluster, read from the dashboard.
vi.mock("@/lib/use-solana-cluster", () => ({ useSolanaCluster: () => "devnet" }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const YOUR_ESCROW = "6yDKQfAMjjnQCgkHJvpDc1CVPx2vPDLhDkhZYQPw7w9y";
const THEIR_ESCROW = "FwQyjVB3o9UkWEEWZVLbvc3EizH3jhHp4g9HmpmuzGWU";

function leg(escrow: string, overrides: Partial<DvpInboundLeg> = {}): DvpInboundLeg {
  return {
    party: {
      address: "C8gNHiN7huZr5g6foxuPZqPh2kbQHiGQUDkhcnL7CFzk",
      counterparty: null,
      wallet: null,
    },
    mint: "BgW9X4dThuRTWCAz9kkq51Xrth6TcwfwKmxzvLH3VeBK",
    amount: "250000000",
    decimals: 6,
    symbol: "DUSD",
    name: "Digital USD",
    escrow,
    observedAmount: null,
    frozen: false,
    ...overrides,
  };
}

function trade(overrides: Partial<DvpInboundTrade> = {}): DvpInboundTrade {
  return {
    id: "dvp_inbound_1",
    status: "created",
    swapDvp: "BXvugAaWDqgADmGTdwgdzVZUyJbagNM6w4hPrC4JQ1po",
    yourSide: "b",
    legs: {
      a: leg(THEIR_ESCROW, { symbol: "ATD" }),
      b: leg(YOUR_ESCROW, {
        party: {
          address: "C8gNHiN7huZr5g6foxuPZqPh2kbQHiGQUDkhcnL7CFzk",
          counterparty: null,
          wallet: { id: "cwlt_dvp_inbound", name: null },
          actionWallet: { id: "cwlt_dvp_inbound", name: null, isRuntimeExecutionAllowed: true },
        },
      }),
    },
    expiryTimestamp: "1900000000",
    createdAt: "2026-09-07T00:00:00.000Z",
    ...overrides,
  };
}

function render(trades: DvpInboundTrade[]): string {
  return renderToStaticMarkup(
    <EnglishTestI18n>
      <Table>
        <TableBody>
          <InboundRows trades={trades} />
        </TableBody>
      </Table>
    </EnglishTestI18n>
  );
}

describe("InboundRows", () => {
  it("shows and submits the exact action wallet for the reader's leg", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const value = trade();
    value.legs.b.party.actionWallet = {
      id: "cwlt_action",
      name: "Funding desk",
      isRuntimeExecutionAllowed: true,
    };
    const { container } = mount(
      <EnglishTestI18n>
        <Table>
          <TableBody>
            <InboundRows trades={[value]} />
          </TableBody>
        </Table>
      </EnglishTestI18n>
    );

    expect(within(container).getByRole("link", { name: "Funding desk" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/wallets/cwlt_action"
    );
    fireEvent.click(within(container).getByRole("button", { name: "Fund your leg" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/dashboard/markets/dvp/trades/dvp_inbound_1/fund",
        expect.objectContaining({ body: JSON.stringify({ side: "b", walletId: "cwlt_action" }) })
      )
    );
  });

  it.each([null, { id: "cwlt_disabled", name: "Disabled desk", isRuntimeExecutionAllowed: false }])(
    "keeps the inbound trade visible but prevents unavailable funding: %j",
    (actionWallet) => {
      const fetchMock = vi.spyOn(globalThis, "fetch");
      const value = trade();
      value.legs.b.party.actionWallet = actionWallet;
      const { container } = mount(
        <EnglishTestI18n>
          <Table>
            <TableBody>
              <InboundRows trades={[value]} />
            </TableBody>
          </Table>
        </EnglishTestI18n>
      );

      const button = within(container).getByRole("button", { name: "Fund your leg" });
      expect(button.hasAttribute("disabled")).toBe(true);
      expect(container.textContent).toContain("Signing is disabled");
      expect(container.textContent).not.toContain("for this wallet");
      expect(container.textContent).toContain(YOUR_ESCROW);
      fireEvent.click(button);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("shows the escrow for the reader's own leg, not the counterparty's", () => {
    expect(render([trade({ yourSide: "b" })])).toContain(YOUR_ESCROW);
  });

  // Same rule, opposite side. Reading the wrong leg would publish the other
  // party's escrow as the address to pay.
  it("follows the side when the reader holds leg A", () => {
    const html = render([
      trade({
        yourSide: "a",
        legs: { a: leg(THEIR_ESCROW, { symbol: "ATD" }), b: leg(YOUR_ESCROW) },
      }),
    ]);

    expect(html).toContain(THEIR_ESCROW);
  });

  it("offers the funding action while the leg is owed", () => {
    expect(render([trade()])).toContain("Fund your leg");
  });

  // Offering it again after payment invites a second transfer, and a surplus
  // can revert the settlement it was meant to complete.
  it("withdraws the action once the reader's leg is funded", () => {
    const html = render([
      trade({
        legs: {
          a: leg(THEIR_ESCROW, { symbol: "ATD" }),
          b: leg(YOUR_ESCROW, { observedAmount: "250000000" }),
        },
      }),
    ]);

    expect(html).toContain("Funded");
    expect(html).not.toContain("Fund your leg");
  });

  // A malformed amount is unobservable, not zero — and BigInt on it would take
  // the whole table down. The row keeps waiting, action attached, and the
  // detail page, which fails soft on the same read, is one click away.
  it("keeps waiting when the observed amount cannot be read", () => {
    const html = render([
      trade({
        legs: {
          a: leg(THEIR_ESCROW, { symbol: "ATD" }),
          b: leg(YOUR_ESCROW, { observedAmount: "1e9" }),
        },
      }),
    ]);

    expect(html).toContain("Awaiting your funds");
    expect(html).toContain("Fund your leg");
  });

  it("keeps waiting when the target amount cannot be read", () => {
    const html = render([
      trade({
        legs: {
          a: leg(THEIR_ESCROW, { symbol: "ATD" }),
          b: leg(YOUR_ESCROW, { amount: "1e9", observedAmount: "250000000" }),
        },
      }),
    ]);

    expect(html).toContain("Awaiting your funds");
    expect(html).toContain("Fund your leg");
  });

  // A transfer into a frozen escrow bounces, so the button must not invite one.
  it("disables funding into a frozen escrow", () => {
    const html = render([
      trade({
        legs: {
          a: leg(THEIR_ESCROW, { symbol: "ATD" }),
          b: leg(YOUR_ESCROW, { frozen: true, party: trade().legs.b.party }),
        },
      }),
    ]);

    expect(html).toContain("disabled");
  });

  it("labels which leg the reader gives and which they get", () => {
    const html = render([trade()]);

    expect(html).toContain("You deliver");
    expect(html).toContain("You receive");
  });
});
