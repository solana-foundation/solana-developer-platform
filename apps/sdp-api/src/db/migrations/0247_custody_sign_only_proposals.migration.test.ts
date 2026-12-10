import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CUSTODY_PROPOSAL_PROVIDER_PHASE_PROPERTIES,
  CUSTODY_PROPOSAL_PROVIDER_TRANSITIONS_BY_KIND,
  CUSTODY_PROPOSAL_VALID_AUTHORIZATION_STATES_BY_PHASE,
  type CustodyProposalAuthorizationState,
  type CustodyProposalKind,
  type CustodyProposalProviderPhase,
} from "@sdp/types/custody-proposals";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adminDatabaseUrl } from "@/test/helpers/env";

const directory = path.join(path.dirname(fileURLToPath(import.meta.url)), "postgres");
const baseSql = readFileSync(path.join(directory, "0231_custody_proposals.sql"), "utf8");
const baseValidateSql = readFileSync(
  path.join(directory, "0232_custody_proposals_validate.sql"),
  "utf8"
);
const signOnlySql = readFileSync(
  path.join(directory, "0247_custody_sign_only_proposals.sql"),
  "utf8"
);
const signOnlyValidateSql = readFileSync(
  path.join(directory, "0248_custody_sign_only_validate.sql"),
  "utf8"
);
let client: Client;

beforeAll(async () => {
  client = new Client({ connectionString: adminDatabaseUrl });
  await client.connect();
});
afterAll(async () => {
  await client.end();
});
beforeEach(async () => {
  await client.query("BEGIN");
  await client.query(
    "CREATE TEMP TABLE projects (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, UNIQUE(id, organization_id)) ON COMMIT DROP"
  );
  await client.query("CREATE TEMP TABLE custody_wallets (id TEXT PRIMARY KEY) ON COMMIT DROP");
  await client.query(
    "CREATE TEMP TABLE payment_transfers (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, UNIQUE(id, organization_id, project_id)) ON COMMIT DROP"
  );
  await client.query("INSERT INTO projects VALUES ('project', 'org')");
  await client.query(
    "INSERT INTO payment_transfers VALUES ('payment', 'org', 'project', 'processing')"
  );
  await client.query("INSERT INTO custody_wallets VALUES ('wallet')");
  await client.query(
    baseSql.replace("CREATE TABLE custody_proposals", "CREATE TEMP TABLE custody_proposals")
  );
  await client.query(baseValidateSql);
  // The migration also rewrites the legacy status check; shadow the legacy table so the
  // temp chain stays self-contained and the real rollout schema is never touched.
  await client.query(
    `CREATE TEMP TABLE fireblocks_signing_proposals
       (id TEXT PRIMARY KEY, status TEXT NOT NULL,
        CONSTRAINT fireblocks_signing_proposals_status_check CHECK (length(status) > 0)) ON COMMIT DROP`
  );
  await client.query(signOnlySql);
  await client.query(signOnlyValidateSql);
});
afterEach(async () => {
  await client.query("ROLLBACK");
});

interface ProposalOverrides {
  id?: string;
  payment?: string | null;
  signingDeadline?: string | null;
  phase?: string;
  authorization?: string;
  refusedAt?: string | null;
  cancelAttempt?: number;
  cancelRequestedAt?: string | null;
  cancelDeclinedAt?: string | null;
  cancelAcknowledgedAt?: string | null;
  alertedAt?: string | null;
  providerTransactionId?: string | null;
  firstMissingAt?: string | null;
}

const NOW = "2026-11-11T00:00:00.000Z";
let nextProposalId = 0;

function signingDeadlineFor(
  kind: CustodyProposalKind,
  overrides: ProposalOverrides
): string | null {
  switch (kind) {
    case "sign_only": {
      const deadline = overrides.signingDeadline;
      return deadline === undefined ? NOW : deadline;
    }
    case "transfer":
      return overrides.signingDeadline ?? null;
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

async function insertProposal(
  kind: CustodyProposalKind,
  overrides: ProposalOverrides = {}
): Promise<void> {
  const refusedAt = overrides.refusedAt ?? null;
  const id = overrides.id ?? `proposal_${(nextProposalId++).toString().padStart(3, "0")}`;
  const payment =
    kind === "transfer" ? ("payment" in overrides ? overrides.payment : `payment_${id}`) : null;
  if (payment !== null)
    await client.query(
      "INSERT INTO payment_transfers VALUES ($1, 'org', 'project', 'processing') ON CONFLICT (id) DO NOTHING",
      [payment]
    );
  await client.query(
    `INSERT INTO custody_proposals
       (id, organization_id, project_id, payment_transfer_id, custody_wallet_id, kind,
        signing_deadline, movement, signing_origin, provider, binding,
        provider_phase, authorization_state, refused_at, refusal_reason, refusal_message,
        cancel_attempt, cancel_requested_at, cancel_declined_at, cancel_acknowledged_at,
        alerted_at, provider_transaction_id, first_missing_at, next_check_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'fireblocks', '{}',
             $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $22, $22)`,
    [
      id,
      "org",
      "project",
      payment,
      kind === "sign_only" ? "wallet" : null,
      kind,
      signingDeadlineFor(kind, overrides),
      kind === "sign_only" ? "transfer_sol" : null,
      kind === "sign_only" ? "request" : null,
      overrides.phase ?? "unsent",
      overrides.authorization ?? "authorized",
      refusedAt,
      refusedAt === null ? null : "principal_revoked",
      refusedAt === null ? null : "The key was revoked",
      overrides.cancelAttempt ?? 0,
      overrides.cancelRequestedAt ?? null,
      overrides.cancelDeclinedAt ?? null,
      overrides.cancelAcknowledgedAt ?? null,
      overrides.alertedAt ?? null,
      overrides.providerTransactionId ?? null,
      overrides.firstMissingAt ?? null,
      NOW,
    ]
  );
}

function productOverrides(
  phase: CustodyProposalProviderPhase,
  authorization: CustodyProposalAuthorizationState
): ProposalOverrides {
  const overrides: ProposalOverrides = { phase, authorization };
  if (CUSTODY_PROPOSAL_PROVIDER_PHASE_PROPERTIES[phase].identity === "required")
    overrides.providerTransactionId = "provider-transaction";
  if (phase === "absent") overrides.firstMissingAt = NOW;
  if (authorization !== "authorized") overrides.refusedAt = NOW;
  switch (authorization) {
    case "authorized":
    case "refused":
    case "committed_after_refusal":
      break;
    case "cancel_requested":
    case "cancel_ambiguous":
      overrides.cancelAttempt = 1;
      overrides.cancelRequestedAt = NOW;
      break;
    case "cancel_declined":
    case "cancel_retry_requested":
    case "cancel_retry_ambiguous":
      overrides.cancelAttempt = 2;
      overrides.cancelRequestedAt = NOW;
      overrides.cancelDeclinedAt = NOW;
      break;
    case "cancel_acknowledged":
      overrides.cancelAttempt = 1;
      overrides.cancelRequestedAt = NOW;
      overrides.cancelAcknowledgedAt = NOW;
      break;
    case "refusal_alerted":
      overrides.alertedAt = NOW;
      break;
    default: {
      const exhaustive: never = authorization;
      throw new Error(`Unexpected authorization state: ${String(exhaustive)}`);
    }
  }
  return overrides;
}

async function expectRejectedWith(
  operation: () => Promise<void>,
  error: { code: string; constraint?: string }
): Promise<void> {
  await client.query("SAVEPOINT rejected_write");
  try {
    await expect(operation()).rejects.toMatchObject(error);
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT rejected_write");
  }
}

describe("0247 custody sign-only proposals", () => {
  it("accepts every state product each kind's transition table can hold", async () => {
    const inserted: string[] = [];
    for (const [kind, transitions] of Object.entries(
      CUSTODY_PROPOSAL_PROVIDER_TRANSITIONS_BY_KIND
    )) {
      // SAFETY: the map is keyed by the custody proposal kinds.
      const proposalKind = kind as CustodyProposalKind;
      for (const phase of Object.keys(transitions)) {
        // SAFETY: each kind's table is keyed by the provider phases it can hold.
        const providerPhase = phase as CustodyProposalProviderPhase;
        for (const authorization of CUSTODY_PROPOSAL_VALID_AUTHORIZATION_STATES_BY_PHASE[
          providerPhase
        ]) {
          const id = `${kind}_${phase}_${authorization}`;
          inserted.push(id);
          await insertProposal(proposalKind, {
            ...productOverrides(providerPhase, authorization),
            id,
          });
        }
      }
    }
    // The inserts above only prove nothing threw. Read the rows back so a
    // silently-dropped row (a stray ON CONFLICT DO NOTHING, a trigger that
    // deletes one) fails here instead of hiding behind a green transaction.
    const { rows } = await client.query<{ id: string }>("SELECT id FROM custody_proposals");
    expect(rows.map((row) => row.id).sort()).toEqual([...inserted].sort());
  });

  it("rejects a stored outcome the proposal kind does not own", async () => {
    await expectRejectedWith(
      () => insertProposal("transfer", productOverrides("signed", "authorized")),
      { code: "23514", constraint: "custody_proposals_phase_kind_check" }
    );
    await expectRejectedWith(
      () => insertProposal("sign_only", productOverrides("completed", "authorized")),
      { code: "23514", constraint: "custody_proposals_phase_kind_check" }
    );
  });

  it("keeps each kind's rollout shape intact", async () => {
    await expectRejectedWith(() => insertProposal("transfer", { payment: null }), {
      code: "23514",
      constraint: "custody_proposals_kind_check",
    });
    await expectRejectedWith(() => insertProposal("sign_only", { signingDeadline: null }), {
      code: "23514",
      constraint: "custody_proposals_kind_check",
    });
    await expectRejectedWith(() => insertProposal("transfer", { signingDeadline: NOW }), {
      code: "23514",
      constraint: "custody_proposals_kind_check",
    });
  });
});
