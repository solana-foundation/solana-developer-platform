import { describe, expect, it } from "vitest";
import { parseBackofficeCommand } from "@/services/backoffice-ops";

const OPERATOR = ["--operator", "github:oncall", "--reason", "Customer asked", "--ticket", "HOO-1"];

describe("parseBackofficeCommand", () => {
  it.each(["check", "backfill"])("parses the fixed expiry %s command", (operation) => {
    expect(parseBackofficeCommand(["payment-request-expiry", operation])).toEqual({ operation });
  });

  it.each(["check", "send"])("parses the terms notice %s command", (operation) => {
    expect(parseBackofficeCommand(["terms-notice", operation])).toEqual({
      operation: `terms-${operation}`,
    });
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
    ["a mainnet action under the expiry tool", ["payment-request-expiry", "status"]],
    ["an expiry action under the mainnet tool", ["mainnet-access", "backfill"]],
    ["an unknown terms notice action", ["terms-notice", "resend"]],
    ["a stray terms notice argument", ["terms-notice", "send", "--force"]],
    ["a stray expiry argument", ["payment-request-expiry", "check", "extra"]],
    [
      "an unknown provider",
      [
        "earn-strategy",
        "pause",
        "--scope",
        "all",
        "--environment",
        "sandbox",
        "--run-id",
        "123",
        "--operator",
        "github:oncall",
        "--reason",
        "Stage drill",
      ],
    ],
    [
      "a resume without a pause run",
      [
        "earn-strategy",
        "resume",
        "--scope",
        "veda",
        "--environment",
        "production",
        "--run-id",
        "123",
        "--operator",
        "github:oncall",
        "--reason",
        "Stage drill",
      ],
    ],
    ["an expiry argument override", ["payment-request-expiry", "backfill", "--limit", "2000"]],
  ])("refuses %s", (_, argv) => {
    expect(() => parseBackofficeCommand(argv)).toThrow();
  });
});
