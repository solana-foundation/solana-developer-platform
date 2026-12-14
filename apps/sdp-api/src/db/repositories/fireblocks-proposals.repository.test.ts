import type { CustodySignOnlyPhase } from "@sdp/custody/outcome";
import type { ProposalStatus } from "@sdp/custody/provider";
import {
  canCancelCustodySigningProposal,
  hasUnalertedCustodyProposalRefusal,
} from "@sdp/types/custody-proposals";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db/client";
import { runWithTenantDatabaseIdentity } from "@/db/identity";
import { TEST_SOLANA_ADDRESSES } from "@/test/fixtures/tokens";
import { env } from "@/test/helpers/env";
import { seedFireblocksWallet, TEST_FIREBLOCKS_INTENT } from "@/test/helpers/fireblocks-transfers";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { required } from "@/test/helpers/required";
import { seedTestDatabase } from "@/test/mocks/db";
import { persistCustodyProposalTransition } from "./custody-proposal-lifecycle";
import { FireblocksProposalsRepository } from "./fireblocks-proposals.repository";

const scope = { organizationId: "org_sign_only", projectId: "prj_sign_only" };
const db = () => getDb(env);
const repo = () => new FireblocksProposalsRepository(db(), scope);
const now = () => new Date().toISOString();
/** The provider's answer about the request it holds as `provider-id`. */
const seen = (phase: CustodySignOnlyPhase, providerStatus: string): ProposalStatus => ({
  providerId: "provider-id",
  phase,
  providerStatus,
});
async function create() {
  return repo().create({
    connectionId: "cconn_wallet_sign_only",
    walletId: `fb_${TEST_FIREBLOCKS_INTENT.vaultAccountId}`,
    accountFingerprint: "account",
    sourceAddress: TEST_SOLANA_ADDRESSES.wallet1,
    operation: "PROGRAM_CALL",
    assetId: "SOL_TEST",
    movement: "recurring.collect",
    deadline: new Date(Date.now() + 75_000).toISOString(),
    requestId: "req_sign_only",
  });
}
async function pending() {
  const id = await create();
  await repo().observe(id, seen("pending", "PENDING_AUTHORIZATION"));
  return id;
}

beforeEach(async () => {
  await seedTestDatabase(env);
  await db().execute(
    "INSERT INTO organizations (id, name, slug, status) VALUES (?, 'Signing', 'sign-only', 'active')",
    [scope.organizationId]
  );
  await db().execute(
    "INSERT INTO users (id, email, email_verified, status) VALUES ('usr_sign_only', 'sign-only@example.com', 1, 'active')"
  );
  await seedDefaultProjects(db(), {
    organizationId: scope.organizationId,
    createdBy: "usr_sign_only",
    members: [],
    ids: { sandbox: scope.projectId, production: "prj_sign_only_prod" },
  });
  await seedFireblocksWallet(db(), {
    ...scope,
    createdBy: "usr_sign_only",
    custodyWalletId: "wallet_sign_only",
  });
});
afterEach(() => vi.restoreAllMocks());

describe("canonical sign-only proposals", () => {
  it("normalizes a legacy creation instant and requires a readable poll cooldown", async () => {
    const id = await create();
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-12T10:00:00.000Z"));
    await db().execute("UPDATE custody_proposals SET created_at = ? WHERE id = ?", [
      "2026-11-12 08:00:00",
      id,
    ]);
    expect(await repo().require(id)).toMatchObject({ created_at: "2026-11-12T08:00:00.000Z" });
    for (const clock of ["2026-11-12 09:59:45", "0000-02-31 00:00:00"]) {
      await db().execute("UPDATE custody_proposals SET last_polled_at = ? WHERE id = ?", [
        clock,
        id,
      ]);
      expect(await repo().claimPoll(id)).toBe(false);
    }
    await db().execute("UPDATE custody_proposals SET last_polled_at = ? WHERE id = ?", [
      "2026-11-12T10:59:44.999+01:00",
      id,
    ]);
    expect(await repo().claimPoll(id)).toBe(true);
    expect(await repo().claimPoll(id)).toBe(false);
  });

  it("persists the request deadline, movement and correlation before submission with no payment", async () => {
    const id = await create();
    expect(await repo().require(id)).toMatchObject({
      id,
      kind: "sign_only",
      payment_transfer_id: null,
      movement: "recurring.collect",
      request_id: "req_sign_only",
      signing_origin: "request",
      state: { providerPhase: "submitting", authorizationState: "authorized" },
      version: 1,
    });
    expect(Date.parse((await repo().require(id)).signing_deadline) - Date.now()).toBeGreaterThan(
      70_000
    );
    expect(await db().queryOne("SELECT count(*)::int AS count FROM payment_transfers")).toEqual({
      count: 0,
    });
  });

  it.each([
    ["pending", true],
    ["executing", false],
  ] as const)(
    "stores an open answer at the phase it was read as, %s, whatever its provider text",
    async (phase, cancellable) => {
      const id = await create();
      await repo().observe(id, seen(phase, "FUTURE_PROVIDER_STATUS"));
      const row = await repo().require(id);
      expect(row.state).toMatchObject({
        providerPhase: phase,
        providerStatus: "FUTURE_PROVIDER_STATUS",
      });
      expect(canCancelCustodySigningProposal(row.state)).toBe(cancellable);
    }
  );

  it("withholds signatures after operator cancellation without payment effects or an alert", async () => {
    const id = await pending();
    await repo().requestCancellation(id, "operator_cancelled");
    const attempt = required(await repo().claimCancellation(id));
    await repo().recordCancellation(id, attempt.state.cancelAttempt, "cancel_accepted");
    expect((await repo().require(id)).state.providerPhase).toBe("pending");
    expect(await repo().observe(id, seen("signed", "SIGNED"))).toBe(false);
    const row = await repo().require(id);
    expect(row.state).toMatchObject({
      providerPhase: "signed",
      authorizationState: "cancel_acknowledged",
      refusal: { reason: "operator_cancelled" },
    });
    expect(hasUnalertedCustodyProposalRefusal(row.state)).toBe(false);
    expect(await db().queryOne("SELECT count(*)::int AS count FROM payment_transfers")).toEqual({
      count: 0,
    });
  });

  it.each(["2026-01-02T03:04:05.000Z", "2026-01-02 03:04:05", "malformed"])(
    "refuses a late signature with stored signing deadline %s",
    async (deadline) => {
      const id = await create();
      await db().execute("UPDATE custody_proposals SET signing_deadline = ? WHERE id = ?", [
        deadline,
        id,
      ]);
      expect(await repo().observe(id, seen("signed", "SIGNED"))).toBe(false);
      expect((await repo().require(id)).state).toMatchObject({
        providerPhase: "signed",
        authorizationState: "refused",
        refusal: { reason: "deadline_elapsed" },
      });
    }
  );

  it("retries ambiguous cancellation after cooldown and ignores the previous attempt result", async () => {
    const id = await pending();
    await repo().requestCancellation(id, "operator_cancelled");
    const first = required(await repo().claimCancellation(id));
    await repo().recordCancellation(id, first.state.cancelAttempt, "cancel_ambiguous");
    expect(await repo().claimCancellation(id)).toBeNull();
    await db().execute("UPDATE custody_proposals SET cancel_requested_at = ? WHERE id = ?", [
      new Date(Date.now() - 301_000).toISOString(),
      id,
    ]);
    const second = required(await repo().claimCancellation(id));
    expect(second.state.cancelAttempt).toBe(first.state.cancelAttempt + 1);
    await repo().recordCancellation(id, first.state.cancelAttempt, "cancel_accepted");
    expect((await repo().require(id)).state.authorizationState).toBe("cancel_requested");
    await repo().recordCancellation(id, second.state.cancelAttempt, "cancel_accepted");
    expect((await repo().require(id)).state).toMatchObject({
      providerPhase: "pending",
      authorizationState: "cancel_acknowledged",
    });
  });

  it("keeps a signature that won before a later cancellation and stale observation", async () => {
    const id = await pending();
    expect(await repo().observe(id, seen("signed", "SIGNED"))).toBe(true);
    const signed = await repo().require(id);
    expect(await repo().requestCancellation(id, "operator_cancelled")).toBe(false);
    expect(await repo().observe(id, seen("pending", "PENDING_AUTHORIZATION"))).toBe(false);
    expect(await repo().require(id)).toEqual(signed);
  });

  it("serializes concurrent cancellation and signature acceptance to one valid winner", async () => {
    const id = await pending();
    const [cancelled, accepted] = await Promise.all([
      repo().requestCancellation(id, "operator_cancelled"),
      repo().observe(id, seen("signed", "SIGNED")),
    ]);
    expect(cancelled).toBe(!accepted);
    const row = await repo().require(id);
    expect(row.state.providerPhase).toBe("signed");
    expect(row.state.authorizationState).toBe(accepted ? "authorized" : "refused");
  });

  it("rejects a stale lifecycle CAS after cancellation wins", async () => {
    const id = await pending();
    const old = await repo().require(id);
    await repo().requestCancellation(id, "operator_cancelled");
    expect(
      await db().transaction((tx) =>
        persistCustodyProposalTransition(tx, {
          id,
          ...scope,
          kind: "sign_only",
          expectedVersion: old.version,
          state: old.state,
          event: {
            type: "observed",
            phase: "signed",
            at: now(),
            providerTransactionId: "provider-id",
            providerStatus: "SIGNED",
            providerSubStatus: null,
          },
        })
      )
    ).toBeNull();
    expect((await repo().require(id)).state.authorizationState).toBe("refused");
  });

  it("refuses cross-project reads and writes, and changed provider identity", async () => {
    const id = await pending();
    const before = await repo().require(id);
    const foreign = new FireblocksProposalsRepository(db(), {
      ...scope,
      projectId: "prj_sign_only_prod",
    });
    expect(await foreign.get(id)).toBeNull();
    await expect(foreign.requestCancellation(id, "operator_cancelled")).rejects.toThrow(
      "not found"
    );
    await expect(
      repo().observe(id, { ...seen("signed", "SIGNED"), providerId: "different-provider" })
    ).rejects.toThrow("identity changed");
    expect(
      await runWithTenantDatabaseIdentity({ organizationId: "foreign_org" }, () => repo().get(id))
    ).toBeNull();
    expect(await repo().require(id)).toEqual(before);
  });

  it("lists a wallet's proposals newest first from the offset", async () => {
    const ids = [await create(), await create(), await create()];
    for (const [index, id] of ids.entries()) {
      await db().execute("UPDATE custody_proposals SET created_at = ? WHERE id = ?", [
        `2026-01-0${index + 1}T00:00:00.000Z`,
        id,
      ]);
    }
    expect((await repo().list("wallet_sign_only", 1)).map((row) => row.id)).toEqual([
      ids[1],
      ids[0],
    ]);
    expect(await repo().list("foreign-wallet", 0)).toEqual([]);
  });

  it("enforces kind/payment and sign-only context constraints in PostgreSQL", async () => {
    const id = await create();
    await expect(
      db().execute("UPDATE custody_proposals SET kind = 'transfer' WHERE id = ?", [id])
    ).rejects.toThrow("custody_proposals_kind_check");
    await expect(
      db().execute("UPDATE custody_proposals SET signing_deadline = NULL WHERE id = ?", [id])
    ).rejects.toThrow("custody_proposals_kind_check");
    await expect(
      db().execute("UPDATE custody_proposals SET signing_origin = NULL WHERE id = ?", [id])
    ).rejects.toThrow("custody_proposals_kind_check");
    await expect(
      db().execute("UPDATE custody_proposals SET movement = NULL WHERE id = ?", [id])
    ).rejects.toThrow("custody_proposals_kind_check");
  });
});
