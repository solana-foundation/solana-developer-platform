import * as connectApi from "@sdp/earn/providers/wisdomtree/connect";
import { runInClusterScope } from "@sdp/rpc/scope";
import { WISDOMTREE_FUNDS } from "@sdp/types/wisdomtree-programs";
import { WisdomTreeVaultDirectClient } from "@sdp/wisdomtree/client";
import { generateKeyPairSigner } from "@solana/kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asTransactionalClient, getDb } from "@/db/client";
import { createPostgresEarnOnboardingRepository } from "@/db/repositories/earn-onboarding.repository.postgres";
import * as auditServices from "@/services/audit.service";
import { seedUnreadPrivyWallet } from "@/test/helpers/custody-connections";
import { env } from "@/test/helpers/env";
import { seedDefaultProjects } from "@/test/helpers/projects";
import { seedTestDatabase } from "@/test/mocks/db";
import {
  linkWisdomTreeWallet,
  parseWisdomTreeOperatorLinkArgs,
  type WisdomTreeOperatorLinkInput,
} from "./wisdomtree-operator-link";

const scope = {
  organizationId: "org_wtgxx_operator",
  projectId: "prj_org_wtgxx_operator_production",
  environment: "production",
  provider: "wisdomtree",
  counterpartyId: "cp_wtgxx_operator",
} as const;
const sibling = { ...scope, counterpartyId: "cp_wtgxx_other" };
const db = getDb(env);
const repository = createPostgresEarnOnboardingRepository(db);
const run = <T>(work: () => T): T => runInClusterScope(scope, work);
const approved = async () => true;
let input: WisdomTreeOperatorLinkInput;

beforeEach(async () => {
  await seedTestDatabase(env);
  await db.execute(
    "INSERT INTO organizations (id, name, slug, tier, status) VALUES (?, ?, ?, 'individual', 'active')",
    [scope.organizationId, scope.organizationId, scope.organizationId]
  );
  await db.execute(
    "INSERT INTO users (id, email, status) VALUES ('user_wtgxx', 'operator@example.com', 'active')"
  );
  await seedDefaultProjects(db, {
    organizationId: scope.organizationId,
    createdBy: "user_wtgxx",
    members: [],
  });
  for (const customer of [scope, sibling]) {
    await db.execute(
      "INSERT INTO counterparties (id, organization_id, project_id, entity_type, display_name, status) VALUES (?, ?, ?, 'business', 'Example', 'active')",
      [customer.counterpartyId, customer.organizationId, customer.projectId]
    );
  }
  const custodyWalletId = "cwlt_wtgxx_operator";
  const { address: owner } = await generateKeyPairSigner();
  await seedUnreadPrivyWallet(db, {
    ...scope,
    createdBy: "user_wtgxx",
    custodyWalletId,
    walletId: "wal_wtgxx_operator",
    publicKey: owner,
  });
  input = {
    organizationId: scope.organizationId,
    projectId: scope.projectId,
    environment: scope.environment,
    counterpartyId: scope.counterpartyId,
    custodyWalletId,
    owner,
    moderatorGuid: "a3c9d5b7-8a4d-4e35-9c1e-417cba654e2c",
    childGuid: "8b6f0d3e-2c71-4f5a-a1d9-3e4c7b2f9a10",
    operator: "operator-wtgxx",
    reason: "Issuer evidence matches the connected test wallet",
    ticket: "PRO-2687",
    evidence: "https://example.com/controlled-evidence",
    attestation: "verified_wisdomtree_portal_kyb_and_wallet",
  };
});
afterEach(() => vi.restoreAllMocks());

function auditRows() {
  return db.queryMany<{ metadata: Record<string, unknown> }>(
    "SELECT metadata::jsonb AS metadata FROM audit_logs WHERE resource_type = 'counterparty' AND resource_id = ?",
    [scope.counterpartyId]
  );
}

describe("operator linking of an externally approved WisdomTree wallet", () => {
  it("checks the Connect customer and the wallet's credential, records both links once and replays the same pair", async () => {
    const approval = vi
      .spyOn(connectApi, "checkWisdomTreeConnectApproval")
      .mockResolvedValue({ eligible: true });
    const credential = vi
      .spyOn(WisdomTreeVaultDirectClient.prototype, "checkDepositEligibility")
      .mockResolvedValue({ eligible: true });
    const detail = vi.spyOn(WisdomTreeVaultDirectClient.prototype, "getOnboardingCustomerDetail");
    await expect(run(() => linkWisdomTreeWallet(env, input))).resolves.toMatchObject({
      replayed: false,
    });
    const production = expect.objectContaining({ environment: "production" });
    expect(approval).toHaveBeenCalledWith(production, {
      address: input.owner,
      fund: WISDOMTREE_FUNDS[0],
      customer: { moderatorReference: input.moderatorGuid, customerReference: input.childGuid },
    });
    expect(credential).toHaveBeenCalledWith(production, {
      providerReference: WISDOMTREE_FUNDS[0]?.mint,
      owner: input.owner,
    });
    expect(detail).not.toHaveBeenCalled();
    expect(await repository.findByWallet(scope, input.owner)).toMatchObject({
      counterparty_id: scope.counterpartyId,
      status: "linked",
      organization_guid: input.childGuid,
    });
    await expect(run(() => linkWisdomTreeWallet(env, input))).resolves.toMatchObject({
      replayed: true,
    });
    const audits = await auditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toMatchObject({
      operation: "link_wisdomtree_wallet",
      projectId: input.projectId,
      custodyWalletId: input.custodyWalletId,
      owner: input.owner,
      moderatorGuid: input.moderatorGuid,
      childGuid: input.childGuid,
      operator: input.operator,
      ticket: input.ticket,
      reason: input.reason,
      evidence: input.evidence,
      attestation: input.attestation,
    });
  });

  it("refuses a missing approval, a missing credential or an outage before writing a claim", async () => {
    const approval = vi
      .spyOn(connectApi, "checkWisdomTreeConnectApproval")
      .mockResolvedValue({ eligible: false });
    const credential = vi
      .spyOn(WisdomTreeVaultDirectClient.prototype, "checkDepositEligibility")
      .mockResolvedValue({ eligible: false });
    await expect(run(() => linkWisdomTreeWallet(env, input))).rejects.toThrow("not approved");
    expect(credential).not.toHaveBeenCalled();
    approval.mockResolvedValue({ eligible: true });
    await expect(run(() => linkWisdomTreeWallet(env, input))).rejects.toThrow("not approved");
    expect(credential).toHaveBeenCalledOnce();
    approval.mockRejectedValue(new Error("Upstream details"));
    await expect(run(() => linkWisdomTreeWallet(env, input))).rejects.toThrow(
      "WisdomTree trading eligibility could not be verified"
    );
    expect(await repository.get(scope)).toBeNull();
    expect(await auditRows()).toEqual([]);
  });

  it("serializes concurrent copies of the same approved pair with one audit entry", async () => {
    const results = await run(() =>
      Promise.all([
        linkWisdomTreeWallet(env, input, approved),
        linkWisdomTreeWallet(env, input, approved),
      ])
    );
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(await auditRows()).toHaveLength(1);
  });

  it("refuses a cross-scope or mismatched active wallet before reading provider state", async () => {
    const verify = vi.fn(approved);
    for (const change of [
      { organizationId: "org_other" },
      { custodyWalletId: "cwlt_other" },
      { owner: "11111111111111111111111111111111" },
    ]) {
      await expect(
        run(() => linkWisdomTreeWallet(env, { ...input, ...change }, verify))
      ).rejects.toThrow("not found");
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it("preserves unresolved wallet claims and rolls back an attempted duplicate child link", async () => {
    await repository.claimWallet(sibling, input.owner);
    await expect(run(() => linkWisdomTreeWallet(env, input, approved))).rejects.toThrow(
      "unresolved WisdomTree customer link"
    );
    expect(await repository.get(scope)).toBeNull();
    await repository.releaseWallet(sibling, input.owner);
    await repository.claim(sibling, { entityType: "business", moderatorGuid: input.moderatorGuid });
    await repository.link(sibling, {
      moderatorGuid: input.moderatorGuid,
      organizationGuid: input.childGuid,
      personGuid: null,
    });
    await expect(run(() => linkWisdomTreeWallet(env, input, approved))).rejects.toThrow(
      "already linked"
    );
    expect(await repository.get(scope)).toBeNull();
    expect(await repository.claimWallet(sibling, input.owner)).toBe(true);
    expect(await auditRows()).toEqual([]);
  });

  it("rechecks the active wallet after external verification", async () => {
    await expect(
      run(() =>
        linkWisdomTreeWallet(env, input, async () => {
          await db.execute("UPDATE custody_wallets SET status = 'inactive' WHERE id = ?", [
            input.custodyWalletId,
          ]);
          return true;
        })
      )
    ).rejects.toThrow("changed during verification");
    expect(await repository.get(scope)).toBeNull();
  });

  it("rolls back both links if the audit cannot commit", async () => {
    const audit = auditServices.createSystemAuditService(env);
    vi.spyOn(auditServices, "createSystemAuditService").mockReturnValue(audit);
    vi.spyOn(audit, "logSystemWithin").mockImplementation(async (work) =>
      db.transaction(async (tx) => {
        await work(asTransactionalClient(tx));
        throw new Error("audit persistence failed");
      })
    );
    await expect(run(() => linkWisdomTreeWallet(env, input, approved))).rejects.toThrow(
      "audit persistence failed"
    );
    expect(await repository.get(scope)).toBeNull();
    expect(await repository.claimWallet(sibling, input.owner)).toBe(true);
    expect(await auditRows()).toEqual([]);
  });

  it("requires a production scope, explicit attestation and a durable evidence reference", () => {
    const argv = [
      "--organization-id",
      input.organizationId,
      "--project-id",
      input.projectId,
      "--environment",
      input.environment,
      "--counterparty-id",
      input.counterpartyId,
      "--custody-wallet-id",
      input.custodyWalletId,
      "--owner",
      input.owner,
      "--moderator-guid",
      input.moderatorGuid,
      "--child-guid",
      input.childGuid,
      "--operator",
      input.operator,
      "--reason",
      input.reason,
      "--ticket",
      input.ticket,
      "--attestation",
      input.attestation,
      "--evidence",
      input.evidence,
    ];
    expect(parseWisdomTreeOperatorLinkArgs(argv)).toEqual(input);
    expect(() => parseWisdomTreeOperatorLinkArgs([...argv, "--owner", input.owner])).toThrow(
      "Duplicate argument"
    );
    expect(() =>
      parseWisdomTreeOperatorLinkArgs(
        argv.map((arg) =>
          arg === input.attestation ? "verified_wisdomtree_business_and_wallet" : arg
        )
      )
    ).toThrow("verified_wisdomtree_portal_kyb_and_wallet");
    expect(() =>
      parseWisdomTreeOperatorLinkArgs([...argv.slice(0, -1), `${input.evidence}?temporary=secret`])
    ).toThrow("durable HTTPS evidence URL");
  });
});
