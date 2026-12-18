// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DashboardTabLink } from "./dashboard-tab-link";

const EARN = "/dashboard/prj_test_sandbox/markets/earn";

function renderLink(href: string) {
  render(<DashboardTabLink href={href}>Integrate</DashboardTabLink>);
  return screen.getByRole("link", { name: "Integrate" });
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe("DashboardTabLink", () => {
  it("switches this page's tab in place on a plain click, back to page 1", () => {
    window.history.replaceState(null, "", `${EARN}?tab=customers&page=2`);
    const link = renderLink(`${EARN}?tab=integration`);

    expect(fireEvent.click(link)).toBe(false);
    expect(window.location.search).toBe("?tab=integration");
  });

  it("opens the default tab as no ?tab=, keeping the link's other parameters", () => {
    window.history.replaceState(null, "", `${EARN}?tab=movements`);
    const link = renderLink(`${EARN}?strategy=strat_1`);

    fireEvent.click(link);
    expect(window.location.search).toBe("?strategy=strat_1");
  });

  it.each([{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }])(
    "leaves a click asking for a new tab or window to the browser (%o)",
    (init) => {
      window.history.replaceState(null, "", `${EARN}?tab=customers`);
      const link = renderLink(`${EARN}?tab=integration`);

      expect(fireEvent.click(link, init)).toBe(true);
      expect(window.location.search).toBe("?tab=customers");
    }
  );

  it("clears the params it names unless its href sets them", () => {
    const payments = "/dashboard/prj_test_sandbox/payments";
    window.history.replaceState(null, "", `${payments}?tab=activity&kind=batch_pay&status=failed`);
    render(
      <DashboardTabLink href={`${payments}?tab=activity`} clears={["kind", "status", "token"]}>
        View activity
      </DashboardTabLink>
    );

    fireEvent.click(screen.getByRole("link", { name: "View activity" }));
    expect(window.location.search).toBe("?tab=activity");
  });

  it("follows a link to another page", () => {
    window.history.replaceState(null, "", `${EARN}?tab=customers`);
    const link = renderLink("/dashboard/prj_test_sandbox/payments?tab=playground");

    expect(fireEvent.click(link)).toBe(true);
    expect(window.location.pathname).toBe(EARN);
  });
});
