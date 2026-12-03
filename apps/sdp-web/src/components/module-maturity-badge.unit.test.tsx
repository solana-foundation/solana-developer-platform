// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { ModuleMaturityBadge } from "./module-maturity-badge";

// The table the badge reads, pinned so promoting a real module never changes these cases.
vi.mock("@sdp/types/release-channels", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sdp/types/release-channels")>();
  return {
    ...actual,
    SDP_MODULE_MATURITY: {
      ...actual.SDP_MODULE_MATURITY,
      earn: "beta",
      payments: "stable",
      dvp: "experimental",
    },
  };
});

afterEach(cleanup);

function badgeText(module: Parameters<typeof ModuleMaturityBadge>[0]["module"]): string {
  return render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <ModuleMaturityBadge module={module} />
    </I18nProvider>
  ).container.textContent;
}

describe("ModuleMaturityBadge", () => {
  it("names a beta module as Beta", () => {
    expect(badgeText("earn")).toBe("Beta");
  });

  // A stable module needs no label; an experimental one runs only where everything does.
  it.each(["payments", "dvp"] as const)("draws nothing for %s, which is not in beta", (module) => {
    expect(badgeText(module)).toBe("");
  });
});
