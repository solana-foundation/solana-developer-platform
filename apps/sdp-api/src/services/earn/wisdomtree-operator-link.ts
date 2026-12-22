import { parseArgs } from "node:util";
import { supportsDepositEligibility } from "@sdp/earn/capabilities";
import { checkWisdomTreeConnectApproval } from "@sdp/earn/providers/wisdomtree/connect";
import { currentClusterScope } from "@sdp/rpc/scope";
import { wisdomTreeFundsForCluster } from "@sdp/types/wisdomtree-programs";
import { isAddress } from "@solana/kit";
import { z } from "zod";
import { getDb } from "@/db/client";
import { isPostgresUniqueViolation } from "@/db/postgres-utils";
import type { EarnOnboardingScope } from "@/db/repositories/earn-onboarding.repository";
import {
  createPostgresEarnOnboardingRepository,
  hasActiveConnectedOnboardingScope,
} from "@/db/repositories/earn-onboarding.repository.postgres";
import { conflict, internalError, notFound, serviceUnavailable } from "@/lib/errors";
import { createSystemAuditService } from "@/services/audit.service";
import type { Env } from "@/types/env";
import { resolveEarnExecutionClient } from "./execution-registry";
import { earnRuntime } from "./runtime";
import { createVaultDeadline } from "./vault-deadline";

const evidenceUrl = z
  .url({ protocol: /^https$/ })
  .max(2_000)
  .refine((value) => {
    const url = URL.parse(value);
    return url !== null && !url.username && !url.password && !url.search && !url.hash;
  }, "Use a durable HTTPS evidence URL without credentials or temporary link parameters");
const linkSchema = z
  .strictObject({
    organizationId: z.string().trim().min(1).max(128),
    projectId: z.string().trim().min(1).max(128),
    environment: z.literal("production"),
    counterpartyId: z.string().trim().min(1).max(128),
    custodyWalletId: z.string().trim().min(1).max(128),
    owner: z.string().refine((value): boolean => isAddress(value), "Expected a Solana address"),
    moderatorGuid: z.uuid().toLowerCase(),
    childGuid: z.uuid().toLowerCase(),
    operator: z.string().trim().min(1).max(128),
    reason: z.string().trim().min(1).max(500),
    ticket: z.string().trim().min(1).max(128),
    evidence: evidenceUrl,
    attestation: z.literal("verified_wisdomtree_portal_kyb_and_wallet"),
  })
  .refine(
    (input) => input.childGuid !== input.moderatorGuid,
    "Expected a distinct Connect child organization"
  );

/** The exact tenant scope and approved issuer evidence recorded by the operator. */
export type WisdomTreeOperatorLinkInput = z.infer<typeof linkSchema>;

interface WisdomTreeOperatorLinkResult {
  counterpartyId: string;
  custodyWalletId: string;
  replayed: boolean;
}

/** Parse the operator command and reject repeated or unknown flags. */
export function parseWisdomTreeOperatorLinkArgs(
  argv: readonly string[]
): WisdomTreeOperatorLinkInput {
  const { values, tokens } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    tokens: true,
    options: {
      "organization-id": { type: "string" },
      "project-id": { type: "string" },
      environment: { type: "string" },
      "counterparty-id": { type: "string" },
      "custody-wallet-id": { type: "string" },
      owner: { type: "string" },
      "moderator-guid": { type: "string" },
      "child-guid": { type: "string" },
      operator: { type: "string" },
      reason: { type: "string" },
      ticket: { type: "string" },
      evidence: { type: "string" },
      attestation: { type: "string" },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`Duplicate argument: --${token.name}`);
    seen.add(token.name);
  }
  const {
    "organization-id": organizationId,
    "project-id": projectId,
    "counterparty-id": counterpartyId,
    "custody-wallet-id": custodyWalletId,
    "moderator-guid": moderatorGuid,
    "child-guid": childGuid,
    ...remaining
  } = values;
  return linkSchema.parse({
    ...remaining,
    organizationId,
    projectId,
    counterpartyId,
    custodyWalletId,
    moderatorGuid,
    childGuid,
  });
}

async function verifyIssuerApproval(
  env: Env,
  input: WisdomTreeOperatorLinkInput
): Promise<boolean> {
  const { cluster } = currentClusterScope();
  const fund = wisdomTreeFundsForCluster(cluster).find(
    (candidate) => candidate.exchangeCode === "WTGXX"
  );
  const deadline = createVaultDeadline();
  const client = resolveEarnExecutionClient(env, "wisdomtree", deadline);
  if (!fund || !client || !supportsDepositEligibility(client)) {
    throw internalError("WisdomTree mainnet trading eligibility is unavailable");
  }
  const runtime = earnRuntime(env);
  try {
    // The deposit gate only proves the wallet's credential. This link also names the Connect
    // customer that owns the wallet, and only Connect can confirm that pair.
    const approval = await deadline.run("Checking WisdomTree Connect approval", () =>
      checkWisdomTreeConnectApproval(runtime, {
        address: input.owner,
        fund,
        customer: { moderatorReference: input.moderatorGuid, customerReference: input.childGuid },
      })
    );
    if (!approval.eligible) return false;
    const credential = await client.checkDepositEligibility(runtime, {
      providerReference: fund.mint,
      owner: input.owner,
    });
    return credential.eligible;
  } catch {
    throw serviceUnavailable("WisdomTree trading eligibility could not be verified");
  }
}

/** Link an externally approved WTGXX business and wallet with one atomic audit record. */
export async function linkWisdomTreeWallet(
  env: Env,
  rawInput: WisdomTreeOperatorLinkInput,
  verify: typeof verifyIssuerApproval = verifyIssuerApproval
): Promise<WisdomTreeOperatorLinkResult> {
  const input = linkSchema.parse(rawInput);
  const { organizationId, projectId, environment, counterpartyId, custodyWalletId, owner } = input;
  const cluster = currentClusterScope();
  if (
    cluster.environment !== environment ||
    (cluster.projectId !== null && cluster.projectId !== projectId)
  ) {
    throw internalError("WisdomTree linking requires the exact project cluster scope");
  }
  const scope: EarnOnboardingScope = {
    organizationId,
    projectId,
    environment,
    counterpartyId,
    provider: "wisdomtree",
  };
  if (!(await hasActiveConnectedOnboardingScope(getDb(env), scope, input, false))) {
    throw notFound(
      "Active business counterparty and connected custody wallet in the named project"
    );
  }
  if (!(await verify(env, input))) {
    throw conflict("WisdomTree business or wallet is not approved to trade WTGXX");
  }

  return createSystemAuditService(env).logSystemWithin<WisdomTreeOperatorLinkResult>(async (db) => {
    if (!(await hasActiveConnectedOnboardingScope(db, scope, input, true))) {
      throw conflict(
        "Counterparty, project or connected custody wallet changed during verification"
      );
    }
    const repository = createPostgresEarnOnboardingRepository(db);
    const existing = await repository.get(scope);
    if (
      existing !== null &&
      (existing.status !== "linked" ||
        existing.entity_type !== "business" ||
        existing.moderator_guid !== input.moderatorGuid ||
        existing.organization_guid !== input.childGuid)
    ) {
      throw conflict("Counterparty already has a different or unresolved WisdomTree customer link");
    }
    const linkedWallet = await repository.findByWallet(scope, owner);
    if (existing !== null && linkedWallet?.id === existing.id) {
      return { entry: null, result: { counterpartyId, custodyWalletId, replayed: true } };
    }
    if (linkedWallet !== null || !(await repository.claimWallet(scope, owner))) {
      throw conflict("Wallet already has a different or unresolved WisdomTree customer link");
    }
    if (existing === null) {
      const claimed = await repository.claim(scope, {
        moderatorGuid: input.moderatorGuid,
        entityType: "business",
      });
      if (claimed === null) throw conflict("Counterparty onboarding was claimed concurrently");
      try {
        const linked = await repository.link(scope, {
          moderatorGuid: input.moderatorGuid,
          organizationGuid: input.childGuid,
          personGuid: null,
        });
        if (linked === null) throw conflict("Counterparty onboarding changed during linking");
      } catch (error) {
        if (isPostgresUniqueViolation(error))
          throw conflict("WisdomTree business is already linked");
        throw error;
      }
    }
    if (!(await repository.linkWallet(scope, owner)))
      throw conflict("Wallet onboarding changed during linking");
    return {
      entry: {
        action: "maintenance",
        resourceType: "counterparty",
        resourceId: counterpartyId,
        organizationId,
        status: "success",
        metadata: {
          operation: "link_wisdomtree_wallet",
          projectId,
          environment,
          custodyWalletId,
          owner,
          moderatorGuid: input.moderatorGuid,
          childGuid: input.childGuid,
          operator: input.operator,
          reason: input.reason,
          ticket: input.ticket,
          evidence: input.evidence,
          attestation: input.attestation,
        },
      },
      result: { counterpartyId, custodyWalletId, replayed: false },
    };
  });
}
