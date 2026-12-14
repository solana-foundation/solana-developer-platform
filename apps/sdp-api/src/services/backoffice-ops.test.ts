import { describe, expect, it } from "vitest";
import { TIMESTAMP_MIRRORS } from "@/db/timestamp-mirrors";
import { parseBackofficeCommand } from "@/services/backoffice-ops";

const OPERATOR = ["--operator", "github:oncall", "--reason", "Customer asked", "--ticket", "HOO-1"];

describe("parseBackofficeCommand", () => {
  it.each(["check", "backfill"])("parses the table-scoped timestamp %s command", (operation) => {
    const table = TIMESTAMP_MIRRORS[0]?.table;
    if (!table) throw new Error("Missing timestamp mirror registry");
    expect(parseBackofficeCommand(["timestamp-mirrors", operation, table])).toEqual({
      operation: `timestamp-${operation}`,
      table,
    });
  });

  it.each(["check", "backfill"])("parses the fixed expiry %s command", (operation) => {
    expect(parseBackofficeCommand(["payment-request-expiry", operation])).toEqual({ operation });
  });

  it("parses status, reset and set-country for mainnet access", () => {
    expect(
      parseBackofficeCommand(["mainnet-access", "status", "--organization-id", "org_1"])
    ).toEqual({ operation: "status", organizationId: "org_1" });
    expect(
      parseBackofficeCommand(["mainnet-access", "reset", "--organization-id", "org_1", ...OPERATOR])
    ).toEqual({
      operation: "reset",
      organizationId: "org_1",
      operator: "github:oncall",
      reason: "Customer asked",
      ticket: "HOO-1",
    });
    expect(
      parseBackofficeCommand([
        "mainnet-access",
        "set-country",
        "--organization-id",
        "org_1",
        "--country",
        "gb",
        ...OPERATOR,
      ])
    ).toMatchObject({ operation: "set-country", countryCode: "GB" });
  });

  it.each([
    ["an unknown tool", ["organization-control", "status", "--organization-id", "org_1"]],
    ["an unknown action", ["mainnet-access", "approve", "--organization-id", "org_1"]],
    ["a stray argument", ["mainnet-access", "status", "extra", "--organization-id", "org_1"]],
    ["an unknown flag", ["mainnet-access", "status", "--organization-id", "org_1", "--force"]],
    ["a reset without a ticket", ["mainnet-access", "reset", "--organization-id", "org_1"]],
    ["no organization", ["mainnet-access", "status"]],
    ["an unknown expiry action", ["payment-request-expiry", "retype"]],
    ["an unknown timestamp table", ["timestamp-mirrors", "check", "unknown_table"]],
    ["an unknown timestamp action", ["timestamp-mirrors", "reset", "api_keys"]],
    ["a missing timestamp table", ["timestamp-mirrors", "backfill"]],
    ["an extra timestamp table", ["timestamp-mirrors", "backfill", "api_keys", "users"]],
    ["a qualified timestamp table", ["timestamp-mirrors", "check", "public.api_keys"]],
    ["a mainnet action under the expiry tool", ["payment-request-expiry", "status"]],
    ["an expiry action under the mainnet tool", ["mainnet-access", "backfill"]],
    ["a stray expiry argument", ["payment-request-expiry", "check", "extra"]],
    ["an expiry argument override", ["payment-request-expiry", "backfill", "--limit", "2000"]],
  ])("refuses %s", (_, argv) => {
    expect(() => parseBackofficeCommand(argv)).toThrow();
  });
});
