import { DVP_TRADE_STATUSES } from "@sdp/types/dvp";
import { PAYMENT_TRANSFER_STATUSES } from "@sdp/types/payments";
import { TOKEN_TRANSACTION_STATUSES } from "@sdp/types/tokens";
import {
  EARN_TRANSACTION_MODULE_STATUSES,
  UNIFIED_TRANSACTION_MODULE_CONTRACTS,
  UNIFIED_TRANSACTION_MODULES,
} from "@sdp/types/unified-transactions";
import { unifiedTransactionSchema } from "./routes/transactions/schemas";

describe("unified transaction contract", () => {
  it("references every canonical status vocabulary", () => {
    expect(UNIFIED_TRANSACTION_MODULE_CONTRACTS.payments.moduleStatuses).toBe(
      PAYMENT_TRANSFER_STATUSES
    );
    expect(UNIFIED_TRANSACTION_MODULE_CONTRACTS.earn.moduleStatuses).toBe(
      EARN_TRANSACTION_MODULE_STATUSES
    );
    expect(UNIFIED_TRANSACTION_MODULE_CONTRACTS.dvp.moduleStatuses).toBe(DVP_TRADE_STATUSES);
    expect(UNIFIED_TRANSACTION_MODULE_CONTRACTS.issuance.moduleStatuses).toBe(
      TOKEN_TRANSACTION_STATUSES
    );
  });

  it("parses one row per module", () => {
    for (const module of UNIFIED_TRANSACTION_MODULES) {
      const contract = UNIFIED_TRANSACTION_MODULE_CONTRACTS[module];
      expect(
        unifiedTransactionSchema.parse({
          id: `${module}:row`,
          module,
          kind: contract.kinds[0],
          moduleId: `${module}:module-row`,
          moduleStatus: contract.moduleStatuses[0],
          status: Object.values(contract.status)[0],
          organizationId: "org_test",
          projectId: "project_test",
          custodyWalletId: null,
          custodyWalletLabel: null,
          token: null,
          amount: null,
          counterpartyId: null,
          signature: null,
          createdAt: "2026-09-15T00:00:00.000Z",
        }).module
      ).toBe(module);
    }
  });
});
