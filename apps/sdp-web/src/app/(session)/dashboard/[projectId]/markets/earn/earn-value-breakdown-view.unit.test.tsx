// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EnglishI18n } from "@/test/i18n";
import { EarnValueBreakdown } from "./earn-value-breakdown-view";

const EXCLUDES_HINT =
  "Counts USD stablecoins at face value. Holdings in other currencies are left out.";

function renderBreakdown({ leavesOut }: { leavesOut: boolean }) {
  return render(
    <EnglishI18n>
      <EarnValueBreakdown
        absentLabel="Could not read"
        excludesHint={EXCLUDES_HINT}
        items={[
          { id: "mixed", name: "Mixed", dollars: { status: "read", value: "5", leavesOut } },
          { id: "usd", name: "USD", dollars: { status: "read", value: "2" } },
        ]}
        label="Customer value by strategy"
        otherLabel="Other"
        otherNote={(count) => `${count} strategies`}
      />
    </EnglishI18n>
  );
}

describe("Earn value breakdown view", () => {
  afterEach(cleanup);

  it("discloses under the total when a counted item leaves currencies out", () => {
    renderBreakdown({ leavesOut: true });

    const figure = screen.getByRole("figure", { name: "Customer value by strategy" });
    expect(figure.querySelector("figcaption")?.textContent).toBe(EXCLUDES_HINT);
  });

  it("keeps the disclosure off when every counted dollar is whole", () => {
    renderBreakdown({ leavesOut: false });

    const figure = screen.getByRole("figure", { name: "Customer value by strategy" });
    expect(figure.querySelector("figcaption")).toBeNull();
  });

  it("discloses nothing while the total is withheld", () => {
    render(
      <EnglishI18n>
        <EarnValueBreakdown
          absentLabel="Could not read"
          excludesHint={EXCLUDES_HINT}
          items={[
            {
              id: "mixed",
              name: "Mixed",
              dollars: { status: "read", value: "5", leavesOut: true },
            },
            { id: "unread", name: "Unread", dollars: { status: "unread" } },
          ]}
          label="Customer value by strategy"
          otherLabel="Other"
          otherNote={(count) => `${count} strategies`}
        />
      </EnglishI18n>
    );

    // No ring is drawn, so there is no total for the hint to caveat.
    const figure = screen.getByRole("figure", { name: "Customer value by strategy" });
    expect(figure.querySelector("figcaption")).toBeNull();
  });
});
