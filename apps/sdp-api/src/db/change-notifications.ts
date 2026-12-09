import { SDP_ENVIRONMENTS } from "@sdp/types/api-keys";
import { z } from "zod";
import type { DatabaseExecutor } from "./client";

/**
 * Project-scoped change hints: a row a dashboard page shows changed outside the page's own
 * request (a worker moved an operation, the reconciler settled a payment request). A hint is
 * only a hint: it carries no state, tenant authority or permission. The API's change stream
 * forwards `{ kind, id }` to tabs open on the hint's project, and the page re-reads the row
 * through its normal, authorized read. A hint that is lost costs only latency: every page keeps
 * its poll.
 *
 * Writers send the hint inside the transaction that changes the row, so it is delivered on
 * commit and never for a write that rolled back.
 */
export const CHANGES_CHANNEL = "sdp_changes";

export const CHANGE_KINDS = ["operation", "payment_request"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export const changeHintSchema = z.object({
  environment: z.enum(SDP_ENVIRONMENTS),
  projectId: z.string().min(1).max(128),
  kind: z.enum(CHANGE_KINDS),
  id: z.string().min(1).max(128),
});
export type ChangeHint = z.infer<typeof changeHintSchema>;

/**
 * Send `hint` on the writer's open transaction; Postgres delivers it when that commits.
 *
 * @param tx - The transaction that wrote the row.
 * @param hint - The changed row's project and identity.
 */
export async function notifyChangeWithin(tx: DatabaseExecutor, hint: ChangeHint): Promise<void> {
  await tx.execute("SELECT pg_notify(?, ?)", [CHANGES_CHANNEL, JSON.stringify(hint)]);
}

/**
 * Wrap an `UPDATE payment_requests ... RETURNING` so the same statement sends one
 * `payment_request` hint per row it changed, committing with it. The project's environment comes
 * from `projects`; a row with no project sends none. The select-list subquery runs once per
 * returned row, and adds a `change_hinted` column the row mappers ignore.
 *
 * @param update - The UPDATE statement, returning at least `id` and `project_id`.
 * @returns The statement to run in its place, returning the same rows.
 */
export function withPaymentRequestChangeHint(update: string): string {
  return `WITH changed AS (${update})
    SELECT changed.*, (
      SELECT true FROM projects p
        CROSS JOIN LATERAL pg_notify('${CHANGES_CHANNEL}', json_build_object(
          'environment', p.environment, 'projectId', changed.project_id,
          'kind', 'payment_request', 'id', changed.id)::text)
       WHERE p.id = changed.project_id
    ) AS change_hinted
    FROM changed`;
}
