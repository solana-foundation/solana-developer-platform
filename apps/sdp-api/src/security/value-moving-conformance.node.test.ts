import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../../../..");

type ValueMovingFamily =
  | "batch"
  | "recurring"
  | "issuance"
  | "payments"
  | "ramps"
  | "custody"
  | "earn"
  | "dvp";

interface OrderedBoundary {
  file: string;
  section: string;
  before: string;
  /** A marker that must sit between `before` and `after`. */
  through?: string;
  after: string;
}

interface ReplayEvidence {
  mode:
    | "idempotency_fingerprint"
    | "claimed_state_machine"
    | "provider_signature_window"
    | "fresh_blockhash_per_attempt";
  file: string;
  evidence: string;
}

interface ValueMovingContract {
  family: ValueMovingFamily;
  trustedContext: { file: string; evidence: string };
  authorization: OrderedBoundary;
  replay: ReplayEvidence[];
}

const contracts: ValueMovingContract[] = [
  {
    family: "batch",
    trustedContext: {
      file: "apps/sdp-api/src/routes/payments/transfer-batches/create.ts",
      evidence: "resolved.scope.auth.organizationId",
    },
    // Access before the key, the row replay before admission (ADR 0009).
    authorization: {
      file: "apps/sdp-api/src/routes/payments/transfer-batches/index.ts",
      section: 'transferBatches.post(\n  "/execute",',
      before:
        'requireAction("transfer_batches.execute"),\n  validateBody(createTransferBatchSchema),\n  authorize(authorizeTransferBatch)',
      through:
        "replayFromRecord(findTransferBatchRecordReplay),\n  // Meters only new sends: a replay, an in-flight poll or a record answer has\n  // exited by now. A 429 is never stored under the key (ADR 0009).\n  meteredQuota(TRANSFER_BATCH_QUOTA),\n  admit(",
      after: "\n  createTransferBatch\n",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/payments/transfer-batches/handlers.test.ts",
        evidence: "replays the original transfer batch for the same idempotency key and payload",
      },
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/payments/transfer-batches/handlers.test.ts",
        evidence: "answers a concurrent duplicate 409 while the first batch holds its key",
      },
    ],
  },
  {
    family: "recurring",
    trustedContext: {
      file: "apps/sdp-api/src/services/payments/recurring-payments/shared.ts",
      evidence: "await resolveProjectSponsorshipScope(input.env, {",
    },
    authorization: {
      file: "apps/sdp-api/src/services/payments/recurring-payments/collection.ts",
      section: "export async function collectRecurringPayment",
      before: "await input.admitStart();",
      after: 'const sourceSigner = await createOrgSignerForCustodyWallet<"recurring_payments">(',
    },
    replay: [
      {
        mode: "claimed_state_machine",
        file: "apps/sdp-api/src/routes/payments.recurring.test.ts",
        evidence:
          "recovers stale authorized recurring payments without re-confirming old signatures",
      },
      {
        mode: "fresh_blockhash_per_attempt",
        file: "apps/sdp-api/src/routes/payments.recurring.test.ts",
        evidence: "journals failed on-chain activation attempts and retries with a fresh signature",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/authority.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/authority/update/execute",',
      before: 'requireAction("issuance.authority")',
      through: "requestGate(",
      after: "executeUpdateAuthority",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "without poisoning the idempotency slot",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/freeze.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/freeze-account",',
      before: 'requireAction("issuance.enforce")',
      after: "freezeAccount",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence:
          "replays freeze from its persisted account without live target or authority lookup",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/freeze.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/unfreeze-account",',
      before: 'requireAction("issuance.enforce")',
      after: "unfreezeAccount",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "replays unfreeze from its persisted account",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/pause.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/pause",',
      before: 'requireAction("issuance.enforce")',
      after: "  pauseToken",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "replays %s only for the original exact wallet",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/pause.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/unpause",',
      before: 'requireAction("issuance.enforce")',
      after: "unpauseToken",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "replays %s only for the original exact wallet",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/seize.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/seize/execute",',
      before: 'requireAction("issuance.enforce")',
      after: "executeSeize",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "replays seize without resolving the current permanent delegate",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/force-burn.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/force-burn/execute",',
      before: 'requireAction("issuance.enforce")',
      after: "executeForceBurn",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "replays force-burn without resolving the current permanent delegate",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/burn.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/burn/execute",',
      before: 'requireAction("issuance.execute")',
      after: "executeBurn",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "replays burn before runtime checks and rejects a different exact wallet",
      },
    ],
  },
  {
    family: "payments",
    trustedContext: {
      file: "apps/sdp-api/src/routes/payments/transfers/handlers.ts",
      evidence: "resolveRequestSponsorshipScope(c),",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/payments/transfers/index.ts",
      section: "transfers.post(",
      before:
        'requireAction("transfers.execute"),\n  validateBody((c) =>\n    isModuleInChannel(c, "ramps") ? createTransferSchema : walletTransferSchema\n  ),\n  authorize(authorizeTransfer)',
      through: "replayFromRecord(findTransferRecordReplay),\n  admit(",
      after: "\n  createTransfer\n",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/payments.transfers.idempotency.test.ts",
        evidence: "replays a transfer when the same Idempotency-Key + body is retried",
      },
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/payments.transfers.idempotency.test.ts",
        evidence: "rejects the same Idempotency-Key with a different body",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/tokens.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId",',
      before: 'requireAction("issuance.execute")',
      after: "  updateToken",
    },
    replay: [
      {
        mode: "claimed_state_machine",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "rejects metadata updates while token deployment is in progress",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/deploy.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/deploy/execute",',
      before: 'requireAction("issuance.execute")',
      after: "  deployToken",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "replays a completed direct deploy by its exact wallet without deploying again",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/allowlist.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/control-list",',
      before: 'requireAction("issuance.enforce")',
      after: "addAllowlistEntry",
    },
    replay: [
      {
        mode: "claimed_state_machine",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "refuses to re-add an address already on the control list",
      },
    ],
  },
  {
    family: "issuance",
    trustedContext: {
      file: "apps/sdp-api/src/routes/issuance/handlers/allowlist.ts",
      evidence: "const { auth, projectId, orgId } = requireProjectScope(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/issuance/index.ts",
      section: '"/tokens/:tokenId/control-list/:entryId",',
      before: 'requireAction("issuance.enforce")',
      after: "removeAllowlistEntry",
    },
    replay: [
      {
        mode: "claimed_state_machine",
        file: "apps/sdp-api/src/routes/issuance.test.ts",
        evidence: "acknowledges removing an already revoked allowlist entry without signing",
      },
    ],
  },
  {
    family: "ramps",
    trustedContext: {
      file: "apps/sdp-api/src/routes/payments/ramps/onramp/handlers.ts",
      evidence: "scope.auth.organizationId",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/payments/ramps/onramp/index.ts",
      section: '"/start",',
      before: 'requireAction("onramp.execute")',
      through: "requestGate(",
      after: "\n  createOnrampQuote\n",
    },
    replay: [
      {
        mode: "provider_signature_window",
        file: "apps/sdp-api/src/routes/webhooks/ramps/stripe.test.ts",
        evidence: "accepts a correctly signed webhook and rejects a forged one",
      },
      {
        mode: "provider_signature_window",
        file: "apps/sdp-api/src/routes/webhooks/ramps/stripe.test.ts",
        evidence: "rejects a correctly signed but stale webhook",
      },
    ],
  },
  {
    /** DvP settle: the route's action is checked before the settlement authority signs. */
    family: "dvp",
    trustedContext: {
      file: "apps/sdp-api/src/routes/dvp/action-context.ts",
      evidence: "const settlement = await readDvpSettlementWallet(c.env, {",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/dvp/index.ts",
      section: '"/trades/:tradeId/settle",',
      before: 'requireAction("dvp.execute")',
      after: "settleTrade",
    },
    replay: [
      {
        mode: "claimed_state_machine",
        file: "apps/sdp-api/src/services/dvp/settle.test.ts",
        evidence: "refuses to settle a trade that is already closed",
      },
      {
        mode: "fresh_blockhash_per_attempt",
        file: "apps/sdp-api/src/services/dvp/settle.test.ts",
        evidence: "fetches a fresh blockhash for every attempt",
      },
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/services/dvp/leg-action-idempotency.test.ts",
        evidence: "answers a retry with the signature the first close sent, without closing again",
      },
    ],
  },
  {
    /** DvP fund: the route's action is checked before a custody wallet's tokens leave. */
    family: "dvp",
    trustedContext: {
      file: "apps/sdp-api/src/routes/dvp/action-context.ts",
      evidence: "const auth = getAuth(c);",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/dvp/index.ts",
      section: '"/trades/:tradeId/fund",',
      before: 'requireAction("dvp.execute")',
      after: "fundTrade",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/services/dvp/leg-action-idempotency.test.ts",
        evidence: "answers a retry with the same key from the first result, without running again",
      },
      {
        mode: "claimed_state_machine",
        file: "apps/sdp-api/src/services/dvp/fund.test.ts",
        evidence: "tops a partly funded leg up by the shortfall, not the full target",
      },
    ],
  },
  {
    family: "custody",
    trustedContext: {
      file: "apps/sdp-api/src/routes/private-channels/transfer-access.ts",
      evidence: "const scope = { organizationId: auth.organizationId, projectId }",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/private-channels/handlers/transfers.ts",
      section: "export async function createPrivateChannelTransfer",
      before: "const context = await resolveTransferCreateContext(",
      after: "const signer = await createPrivateChannelSigner(",
    },
    replay: [
      {
        mode: "fresh_blockhash_per_attempt",
        file: "apps/sdp-api/src/services/private-channels/transfer.node.test.ts",
        evidence: "fetches the blockhash and sends within one gateway unit",
      },
      {
        mode: "claimed_state_machine",
        file: "apps/sdp-api/src/services/private-channels/transfer.node.test.ts",
        evidence: "allows a later retry",
      },
    ],
  },
  {
    family: "earn",
    trustedContext: {
      file: "apps/sdp-api/src/routes/earn/core/prepare.ts",
      evidence: "const auth = getAuth(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/earn/index.ts",
      section: '"/deposit",',
      before:
        'requireAction("earn.execute"),\n  validateBody(prepareEarnDepositSchema),\n  authorize(authorizeEarnDeposit)',
      through:
        'recovery: "record",\n  }),\n  replayFromRecord(findEarnPreparationReplay),\n  meteredQuota(',
      after: "\n  prepareEarnDeposit\n",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/earn/core/operation-flow.test.ts",
        evidence:
          "answers a same-key deposit past the key's retention from its row before quota, and refuses another body",
      },
      {
        mode: "claimed_state_machine",
        file: "apps/sdp-api/src/routes/earn/core/operation-flow.test.ts",
        evidence:
          "replays accepted queued bytes after HTTP key loss without another attempt or audit",
      },
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/earn/core/operation-flow.test.ts",
        evidence: "rejects a different signed message and stale action without queueing money work",
      },
    ],
  },
  {
    family: "earn",
    trustedContext: {
      file: "apps/sdp-api/src/routes/earn/core/prepare.ts",
      evidence: "const auth = getAuth(c)",
    },
    authorization: {
      file: "apps/sdp-api/src/routes/earn/index.ts",
      section: '"/withdraw",',
      before:
        'requireAction("earn.execute"),\n  validateBody(prepareEarnWithdrawalSchema),\n  authorize(authorizeEarnWithdrawal)',
      through: 'recovery: "record",\n  }),\n  replayFromRecord(findEarnPreparationReplay),',
      after: "\n  prepareEarnWithdrawal\n",
    },
    replay: [
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/earn/core/operation-flow.test.ts",
        evidence: "answers a same-key withdrawal past the key's retention from its row",
      },
      {
        mode: "claimed_state_machine",
        file: "apps/sdp-api/src/routes/earn/core/operation-flow.test.ts",
        evidence:
          "prepares an existing legacy custody position withdrawal and queues it without any inline signer",
      },
      {
        mode: "idempotency_fingerprint",
        file: "apps/sdp-api/src/routes/earn/core/operation-flow.test.ts",
        evidence: "rejects a different signed message and stale action without queueing money work",
      },
    ],
  },
];

const signingSinkInventory: Record<string, string[]> = {
  // The custody signer check is deliberately absent: it partially signs and
  // SIMULATES its memo transaction — verified locally, never broadcast — so it
  // has no signing sink and cannot spend sponsorship.
  "apps/sdp-api/src/services/earn/strategy-transactions.service.ts": ["signAsFeePayer"],
  // DvP create, fund, settle/cancel and payments share the owned sponsorship
  // submission sink, which signs and persists before broadcasting; fund and
  // settle only partially sign as authorities and are not sinks of their own.
  "apps/sdp-api/src/services/payments/payment-request-sponsorship.ts": ["signAsFeePayer"],
  "apps/sdp-api/src/services/sponsorship-submission.ts": ["prepareOwnedSubmission"],
  "apps/sdp-api/src/services/private-channels/deposit.ts": ["signTransactionMessageWithSigners"],
  "apps/sdp-api/src/services/private-channels/transfer.ts": ["signTransactionMessageWithSigners"],
  "apps/sdp-api/src/services/private-channels/withdraw.ts": ["signTransactionMessageWithSigners"],
  "packages/sdp-issuance/src/mosaic/service.ts": ["signTransactionMessageWithSigners"],
  "packages/sdp-solana/src/token-2022.ts": ["signTransactionMessageWithSigners"],
};

const valueMovingSourceRoots = [
  "apps/sdp-api/src/routes",
  "apps/sdp-api/src/services/payments",
  "apps/sdp-api/src/services/private-channels",
  // Earn's vault-direct path signs and broadcasts from a custody wallet. It was
  // missing here, which is why the inventory below did not notice a whole
  // money-moving surface — the omission the `earn` contract above now pins.
  "apps/sdp-api/src/services/earn",
  // DvP settles and cancels sign from the project's settlement-authority
  // custody wallet, so it is a money-moving sink like the ones above.
  "apps/sdp-api/src/services/dvp",
  "apps/sdp-api/src/services/sponsorship-submission.ts",
  "packages/sdp-issuance/src",
  "packages/sdp-solana/src",
];

function readSource(relativePath: string): string {
  return readFileSync(path.join(repositoryRoot, relativePath), "utf8");
}

/**
 * The string literals of every `it`/`test` call in a test file's source — its
 * title, and for an `it.each` the case labels beside it. Replay evidence must
 * sit inside one of these calls: a phrase that survives only in a comment names
 * no test, which is exactly what this check exists to catch.
 */
function testCallStrings(source: string): string[] {
  // Line comments first (only ones opening a line, so a URL inside a literal
  // survives), then walk each call's paren groups — `it.each([...])("title")`
  // has two — collecting their string literals.
  const code = source.replace(/^[ \t]*\/\/.*$/gm, "");
  const strings: string[] = [];
  for (const token of code.matchAll(/(^|[^\w.])(?:it|test)(\s*\.\s*\w+)*/g)) {
    let cursor = (token.index ?? 0) + token[0].length;
    for (;;) {
      cursor += /^\s*/.exec(code.slice(cursor))?.[0].length ?? 0;
      if (code[cursor] !== "(") break;
      let depth = 1;
      cursor += 1;
      while (cursor < code.length && depth > 0) {
        const char = code[cursor];
        if (char === '"' || char === "'" || char === "`") {
          let end = cursor + 1;
          while (end < code.length && code[end] !== char) end += code[end] === "\\" ? 2 : 1;
          strings.push(code.slice(cursor + 1, end));
          cursor = end + 1;
          continue;
        }
        if (char === "(") depth += 1;
        if (char === ")") depth -= 1;
        cursor += 1;
      }
    }
  }
  return strings;
}

function sourceFiles(directory: string): string[] {
  // A root may name a single module: the owned sponsorship submission helper
  // lives beside the sponsorship services rather than in a directory of its own.
  if (statSync(directory).isFile()) {
    return [directory];
  }
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(entryPath);
    }
    if (
      !entry.isFile() ||
      !entry.name.endsWith(".ts") ||
      entry.name.endsWith(".test.ts") ||
      entry.name.endsWith(".spec.ts")
    ) {
      return [];
    }
    return [entryPath];
  });
}

function discoverSigningSinks(): Record<string, string[]> {
  const sinkPattern =
    /\.(signAsFeePayer|prepareOwnedSubmission)\(|\b(signTransactionMessageWithSigners)\(/g;
  const inventory: Record<string, string[]> = {};

  for (const root of valueMovingSourceRoots) {
    for (const file of sourceFiles(path.join(repositoryRoot, root))) {
      const sinks = [...readFileSync(file, "utf8").matchAll(sinkPattern)].map(
        (match) => match[1] ?? match[2]
      );
      if (sinks.length > 0) {
        inventory[path.relative(repositoryRoot, file)] = sinks;
      }
    }
  }

  return inventory;
}

function sectionSource(boundary: OrderedBoundary): string {
  const source = readSource(boundary.file);
  const start = source.indexOf(boundary.section);
  expect(start, `${boundary.file} must retain section ${boundary.section}`).toBeGreaterThanOrEqual(
    0
  );
  return source.slice(start);
}

describe("value-moving authorization and replay conformance", () => {
  it("covers every required value-moving family", () => {
    // `earn` appears twice: money-in (vault deposits) and money-out (vault
    // withdrawals) are separately gated routes, and each carries its own
    // authorization boundary and replay evidence. `issuance` repeats for the
    // same reason: authority updates, seize, force-burn, burn, freeze,
    // unfreeze, pause, unpause, deploy, allowlist add and allowlist remove
    // are separately gated execute routes. `dvp` appears twice for fund and
    // settle, the two actions that commit value; reclaim and cancel are the
    // recovery paths and are deliberately ungated.
    expect(contracts.map((contract) => contract.family).sort()).toEqual([
      "batch",
      "custody",
      "dvp",
      "dvp",
      "earn",
      "earn",
      "issuance",
      "issuance",
      "issuance",
      "issuance",
      "issuance",
      "issuance",
      "issuance",
      "issuance",
      "issuance",
      "issuance",
      "issuance",
      "issuance",
      "payments",
      "ramps",
      "recurring",
    ]);
  });

  it.each(contracts)("authorizes $family from trusted context before signing", (contract) => {
    expect(readSource(contract.trustedContext.file)).toContain(contract.trustedContext.evidence);

    const source = sectionSource(contract.authorization);
    const authorizationIndex = source.indexOf(contract.authorization.before);
    expect(authorizationIndex, `${contract.family} authorization marker`).toBeGreaterThanOrEqual(0);
    let cursor = authorizationIndex + contract.authorization.before.length;
    if (contract.authorization.through !== undefined) {
      const gateIndex = source.indexOf(contract.authorization.through, cursor);
      expect(
        gateIndex,
        `${contract.family} gate marker after authorization`
      ).toBeGreaterThanOrEqual(cursor);
      cursor = gateIndex + contract.authorization.through.length;
    }
    const signerIndex = source.indexOf(contract.authorization.after, cursor);
    expect(signerIndex, `${contract.family} signing marker after the gate`).toBeGreaterThanOrEqual(
      cursor
    );
  });

  it.each(contracts)("keeps explicit replay evidence for $family", (contract) => {
    expect(contract.replay.length).toBeGreaterThan(0);
    for (const replay of contract.replay) {
      const strings = testCallStrings(readSource(replay.file));
      expect(
        strings.some((title) => title.includes(replay.evidence)),
        `${contract.family}: ${replay.mode} must name a real test in ${replay.file}`
      ).toBe(true);
    }
  });

  it.each<OrderedBoundary>([
    {
      file: "apps/sdp-api/src/services/earn/strategy-transactions.service.ts",
      section: "export async function signPreparedStrategyTransaction",
      before: 'await createOrgSignerForCustodyWallet<"earn">(',
      after: "await partiallySignTransactionWithSigners([signer], transaction)",
    },
    {
      file: "apps/sdp-api/src/services/earn/strategy-operations.service.ts",
      section: "async function readCustodyProposal(",
      before: "await admitDeposit(env, scope, claim.operation)",
      through: "await service.recordProposalBinding(scope, claim, binding)",
      after: "await proposer.propose({",
    },
    {
      file: "apps/sdp-api/src/services/earn/strategy-operations.service.ts",
      section: "async function prepareCustodySignature()",
      before: "await service.recordSignedAttempt(scope, claim, {",
      through: "await admitRecordedCustodyBroadcast(",
      after: "await submit(signedTransaction, broadcast)",
    },
  ])("retains Earn's admitted signing and broadcast boundary in $section", (boundary) => {
    const source = sectionSource(boundary);
    const markers = [boundary.before, boundary.through, boundary.after].filter(
      (marker): marker is string => marker !== undefined
    );
    let cursor = 0;
    for (const marker of markers) {
      const index = source.indexOf(marker, cursor);
      expect(index, `Earn must retain ${marker} in order`).toBeGreaterThanOrEqual(cursor);
      cursor = index + marker.length;
    }
  });

  it("acknowledges Earn execution without signing or broadcasting on the HTTP path", () => {
    const source = readSource("apps/sdp-api/src/services/earn/strategy-operations.service.ts");
    const execution = source.slice(source.indexOf("export async function submitEarnOperation("));
    expect(execution).toContain("await acceptOperationExecution(c, scope, claim, verifiedSigned)");
    expect(execution).toContain('status: "queued"');
    expect(execution).not.toMatch(/\b(?:advanceEarnOperation|signPreparedStrategyTransaction)\(/);
    expect(execution).not.toMatch(/\.propose\(|\.send\(/);
  });

  it("runs extraction, replay and admission inside the request gate before the handler", () => {
    const gateSource = readSource("apps/sdp-api/src/middleware/request-gate.ts");
    const start = gateSource.indexOf("export function requestGate");
    expect(start, "request gate middleware must exist").toBeGreaterThanOrEqual(0);
    const source = gateSource.slice(start);
    const orderedMarkers = [
      "await config.extract(c)",
      "findIdempotentKeyReplay",
      "await config.admit?.(c, extraction)",
      "return next()",
    ];
    let cursor = 0;
    for (const marker of orderedMarkers) {
      const index = source.indexOf(marker, cursor);
      expect(index, `request gate must retain ${marker} in order`).toBeGreaterThanOrEqual(cursor);
      cursor = index + marker.length;
    }
  });

  it("declares an action on every value-moving issuance route", () => {
    const issuanceContracts = contracts.filter((contract) => contract.family === "issuance");
    expect(issuanceContracts).toHaveLength(12);
    for (const contract of issuanceContracts) {
      expect(contract.authorization.before).toContain("requireAction(");
    }
  });

  it("gates only the issuance routes whose handler reads the gate context", () => {
    // Authority and mint replay an Idempotency-Key and admit new work through the
    // gate. No other issuance handler reads the gate context, so no other
    // issuance route mounts it.
    const gated = readSource("apps/sdp-api/src/routes/issuance/index.ts").match(/requestGate\(/g);
    expect(gated).toHaveLength(2);
  });

  it("pins the action and the gate on payments, batch and ramp routes", () => {
    for (const family of ["payments", "batch", "ramps"] as const) {
      for (const contract of contracts.filter((candidate) => candidate.family === family)) {
        expect(contract.authorization.before).toContain("requireAction(");
      }
    }
    // Ramps still admit through the request gate. Transfers and batches run
    // authorize -> idempotent -> replayFromRecord -> admit instead (ADR 0009):
    // access before the key is claimed, a replay before admission.
    for (const contract of contracts.filter((candidate) => candidate.family === "ramps")) {
      expect(contract.authorization.through).toBe("requestGate(");
    }
    for (const family of ["payments", "batch"] as const) {
      for (const contract of contracts.filter((candidate) => candidate.family === family)) {
        expect(contract.authorization.before).toContain("authorize(");
        expect(contract.authorization.through).toMatch(/^replayFromRecord\(.*\n {2}admit\($/s);
      }
    }
  });

  it("catalogs every production signing sink", () => {
    expect(discoverSigningSinks()).toEqual(signingSinkInventory);
  });

  it("refuses platform-held signing keys in a managed deployment", async () => {
    const { assertSigningProviderAllowed } = await import("@/services/adapters/signing");

    for (const env of [
      { SDP_DEPLOYMENT_MODE: "managed", SIGNING_PROVIDER: "local", CUSTODY_PRIVATE_KEY: "k" },
      { SDP_DEPLOYMENT_MODE: "managed", CUSTODY_PRIVATE_KEY: "k" },
      { CUSTODY_PRIVATE_KEY: "k" },
    ]) {
      expect(() => assertSigningProviderAllowed(env as never)).toThrow(/Local signing/);
    }

    expect(() =>
      assertSigningProviderAllowed({
        SDP_DEPLOYMENT_MODE: "managed",
        SIGNING_PROVIDER: "coinbase_cdp",
      } as never)
    ).not.toThrow();
    expect(() =>
      assertSigningProviderAllowed({
        SDP_DEPLOYMENT_MODE: "self_hosted",
        SIGNING_PROVIDER: "local",
      } as never)
    ).not.toThrow();
  });

  it("never loads or creates a stored local signing key in a managed deployment", async () => {
    const { createSignerFromEncryptedConfig } = await import(
      "@/services/custody/signing/provider-adapter-factory"
    );
    const localRecord = {
      id: "cfg_local",
      organizationId: "org_1",
      projectId: "prj_1",
      provider: "local",
      config: JSON.stringify({ provider: "local", encryptedPrivateKey: "ciphertext" }),
      encryptionVersion: "v2",
      status: "active",
      createdAt: "2026-10-02T00:00:00.000Z",
      updatedAt: "2026-10-02T00:00:00.000Z",
    } as const;
    const decrypt = vi.fn().mockRejectedValue(new Error("decrypt reached"));
    // SAFETY: the guards read only SDP_RELEASE_CHANNEL and SDP_DEPLOYMENT_MODE, and
    // decrypt is the one cipher method these paths can reach; the fakes implement exactly that.
    const managedEnv = {
      SDP_RELEASE_CHANNEL: "beta",
      SDP_DEPLOYMENT_MODE: "managed",
      DATABASE_URL: "postgres://unused",
    } as never;
    const selfHostedEnv = {
      SDP_RELEASE_CHANNEL: "beta",
      SDP_DEPLOYMENT_MODE: "self_hosted",
    } as never;
    const cipher = { decrypt } as never;

    await expect(
      createSignerFromEncryptedConfig(managedEnv, "org_1", localRecord, cipher)
    ).rejects.toThrow(/Local signing/);
    expect(decrypt).not.toHaveBeenCalled();

    await expect(
      createSignerFromEncryptedConfig(selfHostedEnv, "org_1", localRecord, cipher)
    ).rejects.toThrow("decrypt reached");

    const { SigningService } = await import("@/services/custody/signing.service");
    const configStore = { findActiveByProvider: vi.fn() };
    // SAFETY: initializeLocalSigning must refuse before its first store call;
    // the fake only records whether that call happened.
    const service = new SigningService(configStore as never, managedEnv);
    await expect(service.initializeLocalSigning("org_1", "prj_1")).rejects.toThrow(/Local signing/);
    expect(configStore.findActiveByProvider).not.toHaveBeenCalled();
  });

  it("keeps the local custody provider unavailable in a managed deployment", async () => {
    const { isProviderConfigured } = await import("@/services/provider-availability.service");

    expect(
      isProviderConfigured(
        { SDP_DEPLOYMENT_MODE: "managed", CUSTODY_PRIVATE_KEY: "k" } as never,
        "custody",
        "local"
      )
    ).toBe(false);
    expect(
      isProviderConfigured(
        { SDP_DEPLOYMENT_MODE: "self_hosted", CUSTODY_PRIVATE_KEY: "k" } as never,
        "custody",
        "local"
      )
    ).toBe(true);
  });

  it("keeps durable nonce lifetimes disabled", () => {
    const productionSource = valueMovingSourceRoots
      .flatMap((root) => sourceFiles(path.join(repositoryRoot, root)))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    expect(productionSource).not.toMatch(
      /durable.?nonce|nonce.?account|advance.?nonce|setTransactionMessageLifetimeUsingDurableNonce/i
    );
  });
});
