import { describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { isEarnServed } from "@/lib/private-preview";
import { env as baseEnv } from "@/test/helpers/env";
import { seedTestDatabase } from "@/test/mocks/db";
import type { Env } from "@/types/env";
import { earnCatalogueSyncCron } from "./earn-catalogue-sync";
import { earnCompositionsRefreshCron } from "./earn-compositions-refresh";
import { earnMetricsRefreshCron } from "./earn-metrics-refresh";
import { anyOrganizationInEarnPreview, whileEarnServed } from "./earn-served";

const stable: Env = { ...baseEnv, SDP_RELEASE_CHANNEL: "stable" };

const ORG_ID = "org_earn_served_test";

async function seedOrganization() {
  await seedTestDatabase(stable);
  await getDb(stable)
    .prepare(
      "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, 'Earn served', 'earn-served', 'enterprise', 'active')"
    )
    .bind(ORG_ID)
    .run();
}

async function setSettings(settings: Record<string, unknown> | null) {
  await getDb(stable)
    .prepare("UPDATE organizations SET settings = ? WHERE id = ?")
    .bind(settings === null ? null : JSON.stringify(settings), ORG_ID)
    .run();
}

describe("Earn crons under a private preview (ADR 0005)", () => {
  it("register wherever Earn is served, preview included", () => {
    for (const channel of ["experimental", "beta", "stable"] as const) {
      expect(isEarnServed({ SDP_RELEASE_CHANNEL: channel })).toBe(true);
    }
    for (const cron of [
      earnCatalogueSyncCron,
      earnCompositionsRefreshCron,
      earnMetricsRefreshCron,
    ]) {
      expect(cron.enabled(stable)).toBe(true);
    }
  });

  it("finds an allowlisted active organization, and only that", async () => {
    await seedOrganization();
    await setSettings(null);
    expect(await anyOrganizationInEarnPreview(stable)).toBe(false);
    await setSettings({ previewModules: ["dvp"] });
    expect(await anyOrganizationInEarnPreview(stable)).toBe(false);
    await setSettings({ previewModules: ["earn"] });
    expect(await anyOrganizationInEarnPreview(stable)).toBe(true);
    await getDb(stable)
      .prepare("UPDATE organizations SET status = 'suspended' WHERE id = ?")
      .bind(ORG_ID)
      .run();
    expect(await anyOrganizationInEarnPreview(stable)).toBe(false);
  });

  it("reads past a malformed settings row to an allowlisted organization", async () => {
    await seedOrganization();
    await getDb(stable)
      .prepare(
        "INSERT INTO organizations (id, name, slug, tier, status, settings) VALUES ('org_earn_served_malformed', 'Malformed', 'earn-served-malformed', 'enterprise', 'active', '{not json')"
      )
      .run();
    expect(await anyOrganizationInEarnPreview(stable)).toBe(false);
    await setSettings({ previewModules: ["earn"] });
    expect(await anyOrganizationInEarnPreview(stable)).toBe(true);
  });

  it("skips a preview run while no organization is allowlisted, and runs once one is", async () => {
    await seedOrganization();
    const run = vi.fn(async () => {});
    const guarded = whileEarnServed("test-cron", run);
    await setSettings(null);
    await guarded(stable);
    expect(run).not.toHaveBeenCalled();
    await setSettings({ previewModules: ["earn"] });
    await guarded(stable);
    expect(run).toHaveBeenCalledTimes(1);
    await guarded({ ...stable, SDP_RELEASE_CHANNEL: "experimental" });
    expect(run).toHaveBeenCalledTimes(2);
  });
});
