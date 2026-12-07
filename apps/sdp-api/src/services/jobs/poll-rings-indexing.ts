/**
 * Background job: settle rings operations that have already been broadcast.
 *
 * Each tick runs five passes:
 *  1. Signed bytes whose blockhash has expired — they either landed or never
 *     will, so Photon is asked once and, when it has nothing, the chain is
 *     asked before anything becomes `manual_reconciliation_required`.
 *  2. Signed failures (e.g. `submit_failed`) whose blockhash has expired —
 *     Photon is asked once, then the failure code is upgraded so an operator
 *     can void the wallet's blocked slot.
 *  3. A deleted organization's expired signed failures, voided once their
 *     blockhash has expired and neither the chain nor Photon has a record of
 *     them, since no operator can reach them.
 *  4. Signed failures Photon has since indexed, completed from that positive
 *     evidence. Never the reverse: absence from an indexer is not proof.
 *  5. In-flight rows, advanced by `executeOperation`, with `indexing` past the
 *     budget failed so nothing sits in limbo.
 *
 * Ships dormant: its Cron Definition is enabled only when the Helius Rings flag is on.
 */

import { currentClusterScope } from "@sdp/rpc/scope";
import { getDb } from "@/db/client";
import type { HeliusRingsOperationRow } from "@/db/repositories/helius-rings-operation.repository";
import { createHeliusRingsOperationRepository } from "@/db/repositories/repository-factory";
import { getLogger } from "@/runtime/logger";
import {
  type RingsSignatureOutcome,
  readRingsBlockHeight,
  readRingsSignatureStatus,
  readRingsTransactionLive,
} from "@/services/helius-rings/rpc-adapter";
import {
  createHeliusRingsService,
  type HeliusRingsActor,
  type HeliusRingsService,
} from "@/services/helius-rings/service";
import type { Env } from "@/types/env";

/** An operation may sit in `indexing` this long before it times out. */
export const RINGS_INDEXING_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * How long an operation with no durable bytes is left alone before the sweep
 * treats it as abandoned.
 *
 * The request that owns an operation holds no lease the sweep can see, so a
 * row mid-build or mid-signing is indistinguishable from one whose owner
 * crashed. Resuming the former destroys it: `ready_to_sign` without bytes is
 * read as "signing died" when it usually means custody has not answered yet.
 * Waiting costs a sweep or two on a genuine crash; not waiting fails
 * operations out from under the request that is still working on them.
 */
export const RINGS_UNSIGNED_GRACE_MS = 2 * 60 * 1000;

const MAX_PER_RUN = 100;

/**
 * Whether resuming would rebuild or fail the operation rather than rebroadcast
 * it. Recorded bytes make a resume idempotent at any age, so only a row without
 * them has to wait out the grace.
 */
function resumeIsDestructive(operation: HeliusRingsOperationRow): boolean {
  if (operation.signed_transaction !== null) return false;
  return operation.state === "proving" || operation.state === "ready_to_sign";
}

type SignatureStatusReader = (input: {
  signature: string;
}) => Promise<RingsSignatureOutcome | null>;

/**
 * Whether the chain's answer forbids failing a row Photon has stayed silent on.
 *
 * Photon's silence is not evidence. The indexer can sit hours behind the chain,
 * and a shield records only a floor for its expiry, so a row reaches these
 * passes while its transaction may still be valid or already final. Failing on
 * that alone declares a settled payment lost and parks the wallet awaiting a
 * void. A transaction the chain confirms is spared, and so is one the chain
 * could not be asked about — only an RPC that answered and had nothing is
 * grounds to give up.
 */
async function chainForbidsFailure(
  operation: HeliusRingsOperationRow,
  readStatus: SignatureStatusReader
): Promise<boolean> {
  if (operation.outer_tx_signature === null) return false;

  const outcome = await readStatus({ signature: operation.outer_tx_signature });
  return outcome === "landed" || outcome === null;
}

type OperationRepository = ReturnType<typeof createHeliusRingsOperationRepository>;
type Logger = ReturnType<typeof getLogger>;
type ServiceFor = (tenant: { organizationId: string; projectId: string }) => HeliusRingsService;

export interface PollRingsIndexingDependencies {
  /** Test seam: service per tenant; production builds the real one. */
  createService?: ServiceFor;
  now?: () => Date;
  /** Test seam for the expiry pass's view of the chain. */
  readBlockHeight?: () => Promise<string | null>;
  /** Test seam for the lookup that spares a transaction the chain confirms. */
  readSignatureStatus?: SignatureStatusReader;
  /** Test seam for whether signed bytes' own blockhash is still valid. */
  readTransactionLive?: (input: { signedTransaction: string }) => Promise<boolean | null>;
}

export async function pollRingsIndexing(
  env: Env,
  dependencies: PollRingsIndexingDependencies = {}
): Promise<void> {
  // Rings runs only on devnet, and Sandbox is the one Environment on devnet: every Rings row,
  // whatever its project's Environment, is a devnet operation, so the devnet run sweeps them all.
  if (currentClusterScope().cluster !== "devnet") return;
  const createService: ServiceFor =
    dependencies.createService ?? ((tenant) => createHeliusRingsService(env, tenant));
  const serviceFor = (operation: HeliusRingsOperationRow) =>
    createService({
      organizationId: operation.organization_id,
      projectId: operation.project_id,
    });

  const repository = createHeliusRingsOperationRepository(env);
  const logger = getLogger();

  // Both chain reads judge tenant operations — expiry escalation and
  // manual-reconciliation outcomes — so they must come from the
  // platform-trusted cluster pool (the readers' default), never
  // from a tenant-owned connection. Tenant endpoints serve only the
  // operations pinned to them.
  const readSignatureStatus = dependencies.readSignatureStatus ?? readRingsSignatureStatus;
  const blockHeight = await (dependencies.readBlockHeight ?? readRingsBlockHeight)();
  if (blockHeight === null) {
    logger.warn({}, "rings expiry pass skipped: block height unavailable");
  } else {
    await escalateExpiredSubmissions(repository, serviceFor, logger, blockHeight, {
      readSignatureStatus,
    });
    await escalateExpiredSignedFailures(repository, serviceFor, logger, blockHeight);
    await voidDeletedOrganizationFailures(repository, serviceFor, logger, blockHeight, {
      readSignatureStatus,
      readTransactionLive: dependencies.readTransactionLive ?? readRingsTransactionLive,
    });
  }

  await completeIndexedFailures(repository, serviceFor, logger);
  const sweepNow = dependencies.now?.() ?? (await readDatabaseNow(env));
  await advanceInFlight(repository, serviceFor, logger, sweepNow, { readSignatureStatus });
}

async function readDatabaseNow(env: Env): Promise<Date> {
  const row = await getDb(env).queryOne<{ now: string }>("SELECT sdp_iso_now() AS now");
  return new Date(row?.now ?? Date.now());
}

/** What the two passes that can give up on a signature need to consult the chain. */
interface ChainCheck {
  readSignatureStatus: SignatureStatusReader;
}

/**
 * Closes out operations whose blockhash has passed.
 *
 * Photon is asked first, because the recorded expiry is exact only for a spend:
 * a shield takes its blockhash from the SDK's own builder, so its stored height
 * is a lower bound and the row may be expired only on paper. The chain settles
 * what Photon's silence cannot, so a transaction that landed is never failed
 * here however far behind the indexer has fallen.
 *
 * A signature the chain cannot account for is unresolvable from here and never
 * retryable. A deposit cannot spend a note twice, but it can execute twice, and
 * an owner who asked to shield one amount and had two leave their public
 * balance has lost the difference.
 */
async function escalateExpiredSubmissions(
  repository: OperationRepository,
  serviceFor: (operation: HeliusRingsOperationRow) => HeliusRingsService,
  logger: Logger,
  blockHeight: string,
  chain: ChainCheck
): Promise<void> {
  const expired = await repository.listExpiredSubmissions({ blockHeight, limit: MAX_PER_RUN });

  for (const operation of expired) {
    try {
      const settled = await serviceFor(operation).executeOperation(operation.id);
      if (settled.state === "completed") continue;
      if (await chainForbidsFailure(operation, chain.readSignatureStatus)) continue;

      await repository.failOperation({
        organizationId: operation.organization_id,
        projectId: operation.project_id,
        id: operation.id,
        expectedState: operation.state as "submitted" | "indexing",
        code: "manual_reconciliation_required",
        message: `signed transaction ${operation.outer_tx_signature} expired and neither the indexer nor the chain has any record of it; reconcile it on chain before starting another`,
        retryable: false,
      });
    } catch (error) {
      logger.warn({ operationId: operation.id, err: error }, "rings expiry pass failed");
    }
  }
}

/**
 * Escalates a signed failure whose blockhash has passed.
 *
 * A row failed during broadcast (submit_failed, gateway_unavailable) but
 * with signed bytes on it holds the wallet's spend slot forever: void requires
 * `manual_reconciliation_required`. This pass upgrades the code once the
 * blockhash has expired, so the operator can reconcile against the chain.
 */
async function escalateExpiredSignedFailures(
  repository: OperationRepository,
  serviceFor: (operation: HeliusRingsOperationRow) => HeliusRingsService,
  logger: Logger,
  blockHeight: string
): Promise<void> {
  const expired = await repository.listExpiredSignedFailures({ blockHeight, limit: MAX_PER_RUN });
  for (const operation of expired) {
    try {
      await serviceFor(operation).escalateToManualReconciliation(operation.id);
    } catch (error) {
      logger.warn(
        { operationId: operation.id, err: error },
        "rings signed-failure escalation failed"
      );
    }
  }
}

/** Recorded as the actor on a void the poll makes for a deleted organization. */
const DELETED_ORGANIZATION_VOID_ACTOR: HeliusRingsActor = {
  apiKeyId: null,
  actor: { type: "system", id: "deleted_organization_reconciliation" },
};

/**
 * Voids a deleted organization's expired signed failures.
 *
 * Deletion revokes every route into the organization, so the void an operator
 * would make never comes, and the operation would keep the organization's
 * Rings Connection, and every other secret it holds, from being retired. The
 * The recorded height has passed and the cluster no longer accepts the
 * blockhash the signed bytes carry, so the transaction can no longer land; the
 * chain is asked whether it already did, and `voidOperation` asks Photon again
 * and completes the operation instead if Photon holds it. Anything the chain
 * cannot answer about is left for the next tick.
 */
async function voidDeletedOrganizationFailures(
  repository: OperationRepository,
  serviceFor: (operation: HeliusRingsOperationRow) => HeliusRingsService,
  logger: Logger,
  blockHeight: string,
  chain: ChainCheck & Required<Pick<PollRingsIndexingDependencies, "readTransactionLive">>
): Promise<void> {
  const failures = await repository.listDeletedOrganizationExpiredFailures({
    blockHeight,
    limit: MAX_PER_RUN,
  });
  for (const operation of failures) {
    const signature = operation.outer_tx_signature;
    const signedTransaction = operation.signed_transaction;
    if (signature === null || signedTransaction === null) continue;
    try {
      // The recorded height is only a floor for a shield; the blockhash in the
      // bytes must have expired too, or the transaction may still land.
      if ((await chain.readTransactionLive({ signedTransaction })) !== false) continue;
      if (await chainForbidsFailure(operation, chain.readSignatureStatus)) continue;
      await serviceFor(operation).voidOperation(
        operation.id,
        signature,
        DELETED_ORGANIZATION_VOID_ACTOR
      );
    } catch (error) {
      logger.warn(
        { operationId: operation.id, err: error },
        "rings deleted-organization void failed"
      );
    }
  }
}

/**
 * Completes a signed failure Photon turns out to hold.
 *
 * Safe without a human because Photon holding a transaction is positive
 * evidence from the same authority the happy path already trusts. The opposite
 * conclusion is not symmetric, so this pass never voids anything — that stays
 * with the operator, on the void route, except for a deleted organization
 * (see voidDeletedOrganizationFailures).
 */
async function completeIndexedFailures(
  repository: OperationRepository,
  serviceFor: (operation: HeliusRingsOperationRow) => HeliusRingsService,
  logger: Logger
): Promise<void> {
  const signedFailures = await repository.listSignedFailures({ limit: MAX_PER_RUN });

  for (const operation of signedFailures) {
    try {
      await serviceFor(operation).completeIfIndexed(operation.id);
    } catch (error) {
      logger.warn({ operationId: operation.id, err: error }, "rings signed-failure sweep failed");
    }
  }
}

/**
 * Drives in-flight operations forward, failing `indexing` past the budget.
 *
 * Deliberately sequential: `executeOperation` makes one Photon call each, so
 * fanning MAX_PER_RUN out would put 100 unthrottled requests at the indexer
 * every tick, and the 10-connection pool would serialize them anyway. Serial
 * also keeps the repository's oldest-first ordering meaningful under a backlog.
 */
async function advanceInFlight(
  repository: OperationRepository,
  serviceFor: (operation: HeliusRingsOperationRow) => HeliusRingsService,
  logger: Logger,
  now: Date,
  chain: ChainCheck
): Promise<void> {
  const inFlight = await repository.listInFlightOperations({
    // `updated_at` and the application clock both have millisecond precision.
    // Include rows written in this exact millisecond; the destructive paths
    // below still enforce their own grace period.
    staleBefore: new Date(now.getTime() + 1).toISOString(),
    limit: MAX_PER_RUN,
  });
  const timeoutCutoff = now.getTime() - RINGS_INDEXING_TIMEOUT_MS;
  const graceCutoff = now.getTime() - RINGS_UNSIGNED_GRACE_MS;

  // `proving`, `ready_to_sign` and `submitted` ride along with `indexing`: a
  // crash leaves an operation in one of them holding its wallet's slot, and
  // nothing else would look at it again. The budget below still applies only to
  // `indexing`, the only state measuring how long Photon has been asked.
  for (const operation of inFlight) {
    if (resumeIsDestructive(operation) && Date.parse(operation.updated_at) > graceCutoff) continue;
    try {
      // Photon first, even past the budget. Being over it says the indexer has
      // been slow, not that it has nothing, and failing a row that would have
      // completed this same tick manufactures operator work.
      const settled = await serviceFor(operation).executeOperation(operation.id);
      if (settled.state === "completed") continue;

      if (operation.state === "indexing" && Date.parse(operation.updated_at) < timeoutCutoff) {
        if (await chainForbidsFailure(operation, chain.readSignatureStatus)) continue;
        await failIndexingTimeout(repository, operation);
      }
    } catch (error) {
      // One stuck operation must not starve the rest of the sweep.
      logger.warn({ operationId: operation.id, err: error }, "rings indexing poll failed");
    }
  }
}

/**
 * The backstop for an operation neither Photon nor the chain answers about.
 *
 * Signed bytes are never retryable here: the caller has already ruled out a
 * transaction the chain confirms, so reaching this point means nothing
 * established whether they landed and a human has to look. `indexing_timeout`
 * survives only for a row with no bytes behind it, which the pipeline no longer
 * produces but older rows may still be sitting in.
 */
async function failIndexingTimeout(
  repository: OperationRepository,
  operation: HeliusRingsOperationRow
): Promise<void> {
  const unresolvable = operation.signed_transaction !== null;

  await repository.failOperation({
    organizationId: operation.organization_id,
    projectId: operation.project_id,
    id: operation.id,
    expectedState: "indexing",
    code: unresolvable ? "manual_reconciliation_required" : "indexing_timeout",
    message: unresolvable
      ? `the indexer has no record of ${operation.outer_tx_signature} within the budget, and neither does the chain; reconcile it on chain before starting another`
      : "the indexer did not record the transaction within the budget",
    retryable: !unresolvable,
  });
}
