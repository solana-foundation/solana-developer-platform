// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { ModuleMaturityBadge } from "./module-maturity-badge";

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
