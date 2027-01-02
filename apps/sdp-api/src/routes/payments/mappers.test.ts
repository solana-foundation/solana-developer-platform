import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { PaymentSubscriptionCollectionAttemptRow } from "@/db/repositories/payment-subscriptions.repository";
import type { PaymentTransferRow } from "@/db/repositories/payments.repository";
import { mapCollectionAttemptRow, mapTransferRow } from "./mappers";

const SALE_REFERENCE = "826ca171-dd61-46e8-bfa1-8a22c7372f64";

const wireObjectSchema = z.record(z.string(), z.unknown());

/** The transfer as the API sends it: JSON drops the fields a row doesn't have. */
function onTheWire(row: PaymentTransferRow): Record<string, unknown> {
  return wireObjectSchema.parse(JSON.parse(JSON.stringify(mapTransferRow(row))));
}

function offrampRow(overrides: Partial<PaymentTransferRow> = {}): PaymentTransferRow {
  return {
    id: "xfr_mapper_payout",
    organization_id: "org_mapper",
    project_id: "prj_mapper",
    custody_wallet_id: "cwlt_mapper",
    wallet_id: "wallet_mapper",
    counterparty_id: "cpty_mapper",
    source_address: "source",
    destination_address: "deposit",
    token: WELL_KNOWN_TOKENS.USDC.symbol,
    amount: "25",
    memo: null,
    type: "offramp",
    kind: "offramp",
    direction: "outbound",
    status: "completed",
    provider: "moonpay",
    provider_reference: SALE_REFERENCE,
    provider_observed_at: "2026-10-19T23:06:32.066Z",
    delivery_mode: "hosted",
    fiat_currency: "USD",
    fiat_amount: "20.70",
    ramps_memo: {},
    provider_data: {
      providerSettlement: {
        reference: SALE_REFERENCE,
        observedAt: "2026-10-19T23:06:32.066Z",
        receivedAmount: "20.82",
        receivedCurrency: "USD",
      },
    },
    signature: "sig",
    serialized_tx: null,
    signed_transaction: "signed",
    last_valid_block_height: null,
    submission_started_at: "2026-10-19T23:05:00.000Z",
    slot: 512958400,
    block_time: null,
    fee: null,
    error: null,
    initiated_by_key_id: null,
    initiated_by_principal: null,
    idempotency_key: null,
    idempotency_fingerprint: null,
    confirmed_at: "2026-10-19T23:07:00.000Z",
    finalization_last_polled_at: null,
    recorded_movement: null,
    audit_intent_id: null,
    created_at: "2026-10-19T23:01:00.626Z",
    updated_at: "2026-10-19T23:07:00.000Z",
    proposal: null,
    ...overrides,
  };
}

describe("mapTransferRow payout and confirmation", () => {
  it("keeps recorded execution authority off the public transfer", () => {
    const wire = onTheWire(
      offrampRow({
        initiated_by_principal: { kind: "member", userId: "user_private_initiator" },
      })
    );
    expect(wire).not.toHaveProperty("initiated_by_principal");
    expect(wire).not.toHaveProperty("initiatedByPrincipal");
    expect(JSON.stringify(wire)).not.toContain("user_private_initiator");
  });

  it("shows the provider's payout beside the quote and the confirmation time", () => {
    expect(mapTransferRow(offrampRow())).toMatchObject({
      fiatAmount: "20.70",
      fiatCurrency: "USD",
      fiatPayout: { amount: "20.82", currency: "USD", reportedAt: "2026-10-19T23:06:32.066Z" },
      confirmedAt: "2026-10-19T23:07:00.000Z",
    });
  });

  it("serializes legacy transfer and payout timestamps as UTC milliseconds", () => {
    const observedAt = "2026-10-20T01:06:32.066+02:00";
    const row = offrampRow({
      created_at: "2026-10-19 23:01:00.626",
      updated_at: "2026-10-20T04:37:00+05:30",
      block_time: "2026-10-19 23:06:00",
      confirmed_at: "2026-10-19T23:07:00Z",
      provider_data: {
        providerSettlement: {
          reference: SALE_REFERENCE,
          observedAt,
          receivedAmount: "20.82",
          receivedCurrency: "USD",
        },
      },
    });

    expect(onTheWire(row)).toMatchObject({
      createdAt: "2026-10-19T23:01:00.626Z",
      updatedAt: "2026-10-19T23:07:00.000Z",
      blockTime: "2026-10-19T23:06:00.000Z",
      confirmedAt: "2026-10-19T23:07:00.000Z",
      fiatPayout: { reportedAt: "2026-10-19T23:06:32.066Z" },
    });
    expect(row.provider_data.providerSettlement).toMatchObject({ observedAt });
  });

  it("omits the payout when the settlement belongs to another provider transaction", () => {
    const row = offrampRow({ provider_reference: "a-later-sale" });
    expect(onTheWire(row)).not.toHaveProperty("fiatPayout");
  });

  it("omits the payout when the provider never named its currency", () => {
    const row = offrampRow({
      provider_data: {
        providerSettlement: { reference: SALE_REFERENCE, receivedAmount: "20.82" },
      },
    });
    expect(onTheWire(row)).not.toHaveProperty("fiatPayout");
  });

  it("never reads an on-ramp's delivered tokens as a fiat payout", () => {
    const row = offrampRow({ type: "onramp", kind: "onramp", direction: "inbound" });
    expect(onTheWire(row)).not.toHaveProperty("fiatPayout");
  });

  it("shows a delivery hold, and drops a hold the provider's next report cleared", () => {
    const hold = {
      reason: "amount_mismatch",
      checkedAt: "2026-10-19 23:30:00",
      reportedAmount: "20",
      observedAmount: "0.5",
    };
    const held = offrampRow({
      type: "onramp",
      kind: "onramp",
      direction: "inbound",
      status: "settling",
      confirmed_at: null,
      provider_data: { deliveryMismatch: hold },
    });
    expect(mapTransferRow(held)).toMatchObject({
      deliveryMismatch: { ...hold, checkedAt: "2026-10-19T23:30:00.000Z" },
    });
    expect(onTheWire({ ...held, provider_data: { deliveryMismatch: null } })).not.toHaveProperty(
      "deliveryMismatch"
    );
  });

  it("omits confirmedAt until the transfer is confirmed", () => {
    const row = offrampRow({ status: "settling", confirmed_at: null });
    const wire = onTheWire(row);
    expect(wire).not.toHaveProperty("confirmedAt");
    expect(wire.blockTime).toBeNull();
  });

  it("rejects an unreadable stored timestamp", () => {
    expect(() => mapTransferRow(offrampRow({ created_at: "unreadable" }))).toThrow(RangeError);
  });
});

describe("mapCollectionAttemptRow", () => {
  it("serializes attempt and retry timestamps and preserves an absent attempt time", () => {
    const row: PaymentSubscriptionCollectionAttemptRow = {
      id: "psca_mapper",
      organization_id: "org_mapper",
      project_id: "prj_mapper",
      subscription_id: "psub_mapper",
      transfer_id: null,
      token: WELL_KNOWN_TOKENS.USDC.symbol,
      amount: "25",
      due_at: "2026-10-19 23:07:00",
      attempted_at: "2026-10-20T04:38:00+05:30",
      status: "pending",
      signature: null,
      last_valid_block_height: null,
      error: null,
      metadata: {
        source: "retry",
        initialSource: "automated",
        recurringPaymentId: "recurring_mapper",
        initiatedByKeyId: null,
        transferId: null,
        error: "Retry later",
        retryAfterAt: "2026-10-19T23:09:00Z",
      },
      created_at: "2026-10-19 23:07:00.002",
      updated_at: "2026-10-19T23:08:00Z",
    };

    expect(mapCollectionAttemptRow(row)).toMatchObject({
      dueAt: "2026-10-19T23:07:00.000Z",
      attemptedAt: "2026-10-19T23:08:00.000Z",
      metadata: { ...row.metadata, retryAfterAt: "2026-10-19T23:09:00.000Z" },
      createdAt: "2026-10-19T23:07:00.002Z",
      updatedAt: "2026-10-19T23:08:00.000Z",
    });
    expect(mapCollectionAttemptRow({ ...row, attempted_at: null }).attemptedAt).toBeNull();
  });
});

describe("mapTransferRow Fireblocks status", () => {
  const proposing = (proposal: PaymentTransferRow["proposal"]) =>
    offrampRow({
      type: "transfer",
      kind: "pay",
      provider: null,
      provider_reference: "fb_mapper",
      proposal,
    });

  it.each([
    {
      proposal: {
        provider: "fireblocks",
        phase: "pending",
        providerStatus: "PENDING_AUTHORIZATION",
        providerSubStatus: "AWAITING_SIGNERS",
      },
      fireblocks: { status: "PENDING_AUTHORIZATION", subStatus: "AWAITING_SIGNERS" },
    },
    {
      proposal: {
        provider: "fireblocks",
        phase: "submitting",
        providerStatus: null,
        providerSubStatus: null,
      },
      fireblocks: { status: "SUBMISSION_PENDING", subStatus: null },
    },
  ] as const)("reports the proposal's provider status $proposal.providerStatus", (entry) => {
    expect(mapTransferRow(proposing(entry.proposal)).fireblocks).toEqual({
      transactionId: "fb_mapper",
      ...entry.fireblocks,
    });
  });

  it("reports no Fireblocks status for a transfer another provider proposes", () => {
    const row = proposing({
      provider: "privy",
      phase: "pending",
      providerStatus: "PENDING_AUTHORIZATION",
      providerSubStatus: null,
    });
    expect(onTheWire(row)).not.toHaveProperty("fireblocks");
  });
});
