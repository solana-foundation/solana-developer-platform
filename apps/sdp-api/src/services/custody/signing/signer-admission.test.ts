import { describe, expect, it, vi } from "vitest";
import { type MoneyAdmissionDecision, MoneyMovementRefusedError } from "@/lib/money-admission";
import * as moneyPathEvents from "@/runtime/money-path-events";
import { admissionCheck } from "./signer-admission";

const CONTEXT = {
  movement: "payments.transfer",
  organizationId: "org_admitted_signer",
  projectId: "prj_admitted_signer",
  custodyWalletId: "cwlt_admitted_signer",
  provider: "privy",
  credential: null,
} as const;

const ADMITTED: MoneyAdmissionDecision = { admitted: true };
const REFUSED: MoneyAdmissionDecision = { admitted: false, reason: "organization_inactive" };

describe("admissionCheck", () => {
  it("refuses a start the organization may not make", async () => {
    const events = vi.spyOn(moneyPathEvents, "logEvent").mockImplementation(() => {});

    const refusal = await admissionCheck(async () => REFUSED, CONTEXT)().catch(
      (error: unknown) => error
    );

    expect(refusal).toBeInstanceOf(MoneyMovementRefusedError);
    expect(refusal).toMatchObject({ code: "FORBIDDEN", reason: "organization_inactive" });
    expect(events).toHaveBeenCalledExactlyOnceWith("warn", {
      event: "sdp_money_refused",
      surface: "signer",
      movement: "payments.transfer",
      module: "payments",
      subject_id: "cwlt_admitted_signer",
      organization_id: "org_admitted_signer",
      project_id: "prj_admitted_signer",
      principal_kind: null,
      principal: null,
      reason: "organization_inactive",
    });
    events.mockRestore();
  });

  // A flow can hold a signer across slow calls; a suspension that lands in
  // between must stop the next start it signs.
  it("decides again at every check, so a revocation after resolution still refuses", async () => {
    const decide = vi
      .fn<() => Promise<MoneyAdmissionDecision>>()
      .mockResolvedValueOnce(ADMITTED)
      .mockResolvedValueOnce(REFUSED);
    const events = vi.spyOn(moneyPathEvents, "logEvent").mockImplementation(() => {});
    const admit = admissionCheck(decide, CONTEXT);

    await expect(admit()).resolves.toBeUndefined();
    await expect(admit()).rejects.toMatchObject({ reason: "organization_inactive" });

    expect(decide).toHaveBeenCalledTimes(2);
    events.mockRestore();
  });
});
