import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DashboardFlags } from "@/flags/dashboard";
import { EnglishI18n } from "@/test/i18n";
import { getDashboardPageConfig } from "./dashboard-header";
import { DashboardLoadingScreen } from "./dashboard-loading-screen";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: vi.fn(),
}));

const FLAGS: DashboardFlags = {
  custody: false,
  dvp: false,
  earn: false,
  issuance: false,
  markets: false,
  payments: true,
  releaseChannel: "experimental",
  ramps: true,
  subscriptions: false,
  sandboxOnBeta: false,
};

function renderLoadingScreen(pathname: string, flags = FLAGS): string {
  return renderToStaticMarkup(
    <EnglishI18n>
      <DashboardLoadingScreen pathname={pathname} flags={flags} />
    </EnglishI18n>
  );
}

const identityTranslate = ((key: string) => key) as Parameters<typeof getDashboardPageConfig>[1];

function settledContentWidthClassFor(pathname: string): string {
  const config = getDashboardPageConfig(pathname, identityTranslate, [], true);
  return config.contentWidthClass ?? "max-w-5xl";
}

function contentWidthClassOf(markup: string): string {
  const widths = [...markup.matchAll(/mx-auto[^"]*?\s(max-w-[\w-]+)/g)].map((match) => match[1]);
  return widths[0] ?? "none found";
}

describe("DashboardLoadingScreen", () => {
  it("paints the route's own skeleton", () => {
    const markup = renderLoadingScreen("/dashboard");

    expect(markup).toContain("data-shell-loading-skeleton");
    expect(markup).toContain('data-loading-layout="home"');
  });

  it("paints a different skeleton per route rather than one shape everywhere", () => {
    const transactions = renderLoadingScreen("/dashboard/activity");
    const policies = renderLoadingScreen("/dashboard/policies");

    expect(transactions).toContain('data-loading-layout="activity"');
    expect(transactions).not.toContain('data-loading-layout="home"');
    expect(policies).not.toContain('data-loading-layout="activity"');
    expect(transactions).not.toBe(policies);
  });

  it("reserves the Activity scope picker only when Earn is enabled", () => {
    const enabled = { ...FLAGS, markets: true, earn: true };
    expect(renderLoadingScreen("/dashboard/activity", enabled)).toContain(
      "data-loading-activity-scope"
    );
    expect(renderLoadingScreen("/dashboard/activity")).not.toContain("data-loading-activity-scope");
  });

  it("paints Settings with its own skeleton, not Home's", () => {
    const settings = renderLoadingScreen("/dashboard/settings");

    expect(settings).toContain('data-loading-layout="settings"');
    expect(settings).not.toContain('data-loading-layout="home"');
  });

  it("holds the skeleton to the same content width the settled route uses", () => {
    for (const pathname of ["/dashboard", "/dashboard/policies", "/dashboard/api-keys/new"]) {
      const settledWidth = settledContentWidthClassFor(pathname);

      expect(contentWidthClassOf(renderLoadingScreen(pathname))).toBe(settledWidth);
    }
  });

  it("pads the skeleton like the settled shell's content section", () => {
    const markup = renderLoadingScreen("/dashboard");

    expect(markup).toContain("px-3 py-5 md:p-6");
    expect(markup).not.toContain("px-6 py-8");
  });

  it("titles Settings instead of falling through to Home", () => {
    const t = identityTranslate;

    expect(getDashboardPageConfig("/dashboard/settings", t, []).title).toBe(
      "Shared.organizationSettings.title"
    );
  });

  it("keeps deep links route-specific and preserves a collapsed sidebar", () => {
    const markup = renderToStaticMarkup(
      <EnglishI18n>
        <DashboardLoadingScreen
          pathname="/dashboard/wallets?view=list#activity"
          isSidebarOpen={false}
        />
      </EnglishI18n>
    );
    expect(markup).toContain('data-wallet-loading-layout="wallets-overview"');
    expect(markup).not.toContain('data-loading-layout="home"');
    expect(markup).toContain("width:64px");
  });
});
