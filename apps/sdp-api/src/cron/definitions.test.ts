import { validate } from "node-cron";
import { describe, expect, it } from "vitest";
import { env } from "@/test/helpers/env";
import { CRON_DEFINITIONS } from "./runner";

describe("CRON_DEFINITIONS", () => {
  it("gives every definition a unique name", () => {
    const names = CRON_DEFINITIONS.map((definition) => definition.name);

    expect(names).toEqual([...new Set(names)]);
  });

  it("pins the definitions that start money, so a new one is reviewed for admission", () => {
    const starts = CRON_DEFINITIONS.filter((definition) => definition.effect === "starts").map(
      (definition) => definition.name
    );

    expect(starts).toEqual(["collect-recurring-payments", "collect-subscriptions"]);
  });

  it("collects subscriptions on stable, where they are a private preview admission decides", () => {
    const cron = CRON_DEFINITIONS.find((definition) => definition.name === "collect-subscriptions");

    expect(cron?.enabled({ ...env, SDP_RELEASE_CHANNEL: "stable" })).toBe(true);
  });

  it("keeps every Money Exit but track-pending-withdrawals enabled on the stable release channel", () => {
    const stableEnv = { ...env, SDP_RELEASE_CHANNEL: "stable" };

    const disabledExits = CRON_DEFINITIONS.filter(
      (definition) => definition.effect === "finishes" && !definition.enabled(stableEnv)
    ).map((definition) => definition.name);

    expect(disabledExits).toEqual(["track-pending-withdrawals"]);
  });

  it("runs the chain-reading Earn, Private Channels and Rings jobs once per Environment", () => {
    const scopeByName = new Map(
      CRON_DEFINITIONS.map((definition) => [definition.name, definition.scope])
    );

    expect(
      [
        "reconcile-earn-vault-movements",
        "refresh-earn-metrics",
        "track-pending-withdrawals",
        "track-pending-deposits",
        "poll-rings-indexing",
      ].map((name) => scopeByName.get(name))
    ).toEqual(["cluster", "cluster", "cluster", "cluster", "cluster"]);
    expect(scopeByName.get("refresh-earn-compositions")).toBe("global");
  });

  it("runs the payment request hot lane every 30 seconds and its sweep and expiry every minute", () => {
    const byName = new Map(CRON_DEFINITIONS.map((definition) => [definition.name, definition]));

    expect(byName.get("reconcile-payment-requests-hot")?.schedule).toBe("*/30 * * * * *");
    expect(byName.get("reconcile-payment-requests")?.schedule).toBe("* * * * *");
    expect(byName.get("expire-payment-requests")?.schedule).toBe("* * * * *");
  });

  it("reconciles custody proposals every minute in an independent environment-scoped registration", () => {
    const proposals = CRON_DEFINITIONS.find(
      (definition) => definition.name === "reconcile-custody-proposals"
    );
    const chain = CRON_DEFINITIONS.find(
      (definition) => definition.name === "track-pending-transfers"
    );
    expect(proposals).toMatchObject({
      schedule: "* * * * *",
      scope: "cluster",
      effect: "finishes",
    });
    expect(proposals?.run).not.toBe(chain?.run);
  });

  it("runs Fireblocks reads independently every 30 seconds in each environment on stable", () => {
    const cron = CRON_DEFINITIONS.find(
      (definition) => definition.name === "reconcile-fireblocks-proposals"
    );
    expect(cron).toMatchObject({
      schedule: "*/30 * * * * *",
      scope: "cluster",
      effect: "observes",
    });
    expect(cron?.enabled({ ...env, SDP_RELEASE_CHANNEL: "stable" })).toBe(true);
  });

  it("keeps recorded operation recovery enabled every two seconds in each environment", () => {
    const cron = CRON_DEFINITIONS.find((definition) => definition.name === "reconcile-operations");
    expect(cron).toMatchObject({
      schedule: "*/2 * * * * *",
      scope: "cluster",
      effect: "finishes",
    });
    expect(cron?.enabled({ ...env, SDP_RELEASE_CHANNEL: "stable" })).toBe(true);
  });

  it("gives every definition a schedule node-cron accepts", () => {
    const invalid = CRON_DEFINITIONS.filter((definition) => !validate(definition.schedule)).map(
      (definition) => definition.name
    );

    expect(invalid).toEqual([]);
  });
});
