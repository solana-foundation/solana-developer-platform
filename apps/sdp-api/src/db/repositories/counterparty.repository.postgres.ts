import type { CounterpartyRow } from "@sdp/payments/counterparty";
import { generateCounterpartyId } from "@sdp/payments/counterparty";
import { readRecord } from "@sdp/payments/json";
import type { CounterpartyProviderData, CounterpartyStatus } from "@sdp/types/counterparties";
import type { DatabaseClient as AppDb, DatabaseExecutor } from "@/db/client";
import { rowColumns } from "@/db/row-columns";
import { internalError } from "@/lib/errors";
import type {
  ArchiveCounterpartyInput,
  CounterpartiesRepository,
  CreateCounterpartyInput,
  ListCounterpartiesInput,
  ListCounterpartiesResult,
  MutateCounterpartyProviderDataInput,
  UpdateCounterpartyInput,
} from "./counterparty.repository";

function assertString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw internalError(`Counterparty ${field} is missing`);
  }
  return value;
}

function assertNullableString(value: unknown, field: string): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw internalError(`Counterparty ${field} is invalid`);
  }
  return value;
}

function assertStatus(value: unknown): CounterpartyStatus {
  if (value !== "active" && value !== "archived") {
    throw internalError(`Counterparty status is invalid: ${String(value)}`);
  }
  return value;
}

function assertProviderData(value: unknown): CounterpartyProviderData {
  const providerData = readRecord(value);
  if (providerData === undefined) {
    throw internalError("Counterparty provider_data is invalid");
  }
  return providerData;
}

function mapCounterpartyRow(row: Record<string, unknown>): CounterpartyRow {
  const entityType = assertString(row.entity_type, "entity_type");
  if (entityType !== "individual" && entityType !== "business") {
    throw internalError(`Counterparty entity_type is invalid: ${entityType}`);
  }
  return {
    id: assertString(row.id, "id"),
    organization_id: assertString(row.organization_id, "organization_id"),
    project_id: assertString(row.project_id, "project_id"),
    external_id: assertNullableString(row.external_id, "external_id"),
    entity_type: entityType,
    display_name: assertString(row.display_name, "display_name"),
    provider_data: assertProviderData(row.provider_data),
    status: assertStatus(row.status),
    created_by: assertNullableString(row.created_by, "created_by"),
    created_at: assertString(row.created_at, "created_at"),
    updated_at: assertString(row.updated_at, "updated_at"),
  };
}

async function updateProviderData(
  db: DatabaseExecutor,
  current: CounterpartyRow,
  providerData: CounterpartyProviderData
): Promise<CounterpartyRow | null> {
  const row = await db
    .prepare(
      `UPDATE counterparties
          SET provider_data = ?,
              updated_at = sdp_iso_now()
        WHERE id = ?
      RETURNING ${rowColumns("counterparties")}`
    )
    .bind(providerData, current.id)
    .first<Record<string, unknown>>();
  return row ? mapCounterpartyRow(row) : null;
}

async function mutateProviderDataLocked(
  db: AppDb,
  params: MutateCounterpartyProviderDataInput
): Promise<CounterpartyRow | null> {
  return db.transaction(async (tx) => {
    const row = await tx
      .prepare(
        `SELECT ${rowColumns("counterparties")} FROM counterparties
          WHERE id = ?
            AND organization_id = ?
            AND project_id = ?
            AND status = 'active'
          FOR UPDATE`
      )
      .bind(params.counterpartyId, params.organizationId, params.projectId)
      .first<Record<string, unknown>>();
    if (!row) {
      return null;
    }
    const current = mapCounterpartyRow(row);
    return updateProviderData(tx, current, params.mutate(current.provider_data));
  });
}

export function createPostgresCounterpartiesRepository(db: AppDb): CounterpartiesRepository {
  return {
    async createCounterparty(input: CreateCounterpartyInput) {
      const id = generateCounterpartyId();

      const row = await db
        .prepare(
          `INSERT INTO counterparties (
             id, organization_id, project_id, external_id, entity_type,
             display_name, provider_data, status, created_by
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
           RETURNING ${rowColumns("counterparties")}`
        )
        .bind(
          id,
          input.organizationId,
          input.projectId,
          input.externalId,
          input.entityType,
          input.displayName,
          input.providerData,
          input.createdBy
        )
        .first<Record<string, unknown>>();

      return row ? mapCounterpartyRow(row) : null;
    },

    async updateCounterparty(input: UpdateCounterpartyInput) {
      return db.transaction(async (tx) => {
        const row = await tx
          .prepare(
            `SELECT ${rowColumns("counterparties")} FROM counterparties
              WHERE id = ?
                AND organization_id = ?
                AND project_id = ?
                AND status = 'active'
              FOR UPDATE`
          )
          .bind(input.counterpartyId, input.organizationId, input.projectId)
          .first<Record<string, unknown>>();
        if (!row) {
          return null;
        }
        const current = mapCounterpartyRow(row);

        const updated = await tx
          .prepare(
            `UPDATE counterparties
                SET external_id = CASE WHEN ?::boolean THEN ? ELSE external_id END,
                    entity_type = ?,
                    display_name = ?,
                    provider_data = ?,
                    updated_at = sdp_iso_now()
              WHERE id = ?
            RETURNING ${rowColumns("counterparties")}`
          )
          .bind(
            input.externalId !== undefined,
            input.externalId ?? null,
            input.entityType ?? current.entity_type,
            input.displayName ?? current.display_name,
            input.providerData ?? current.provider_data,
            current.id
          )
          .first<Record<string, unknown>>();

        return updated ? mapCounterpartyRow(updated) : null;
      });
    },

    async archiveCounterparty(input: ArchiveCounterpartyInput) {
      // Accounts and provider links must stop resolving with their parent.
      // Keep all three writes atomic so archived contacts cannot stay payable.
      const row = await db
        .prepare(
          `WITH archived AS (
             UPDATE counterparties
                SET status = 'archived',
                    updated_at = sdp_iso_now()
              WHERE id = ?
                AND organization_id = ?
                AND project_id = ?
                AND status = 'active'
            RETURNING ${rowColumns("counterparties")}
           ),
           archived_accounts AS (
             UPDATE counterparty_accounts ca
                SET status = 'archived',
                    updated_at = sdp_iso_now()
               FROM archived a
              WHERE ca.counterparty_id = a.id
                AND ca.organization_id = a.organization_id
                AND ca.project_id = a.project_id
                AND ca.status = 'active'
           ),
           archived_links AS (
             UPDATE counterparty_provider_accounts cpa
                SET status = 'archived',
                    updated_at = sdp_iso_now()
               FROM archived a
              WHERE cpa.counterparty_id = a.id
                AND cpa.status = 'active'
           )
           SELECT * FROM archived`
        )
        .bind(input.counterpartyId, input.organizationId, input.projectId)
        .first<Record<string, unknown>>();
      return row ? mapCounterpartyRow(row) : null;
    },

    async getCounterpartyById(params) {
      const row = await db
        .prepare(
          `SELECT ${rowColumns("counterparties")} FROM counterparties
            WHERE id = ?
              AND organization_id = ?
              AND project_id = ?
              ${params.status === "any" ? "" : "AND status = 'active'"}`
        )
        .bind(params.counterpartyId, params.organizationId, params.projectId)
        .first<Record<string, unknown>>();
      return row ? mapCounterpartyRow(row) : null;
    },

    async getCounterpartyByExternalId(params) {
      const row = await db
        .prepare(
          `SELECT ${rowColumns("counterparties")} FROM counterparties
            WHERE organization_id = ?
              AND project_id = ?
              AND external_id = ?
              AND status = 'active'`
        )
        .bind(params.organizationId, params.projectId, params.externalId)
        .first<Record<string, unknown>>();
      return row ? mapCounterpartyRow(row) : null;
    },

    async findActiveCounterpartyById(params) {
      const row = await db
        .prepare(
          `SELECT ${rowColumns("counterparties", "c")}
             FROM counterparties c
             JOIN projects prj ON prj.id = c.project_id
            WHERE c.id = ?
              AND c.status = 'active'
              AND prj.environment = ?
            LIMIT 1`
        )
        .bind(params.counterpartyId, params.environment)
        .first<Record<string, unknown>>();
      return row ? mapCounterpartyRow(row) : null;
    },

    async findActiveCounterpartyByProviderCustomerReference(params) {
      const rows = await db
        .prepare(
          `SELECT ${rowColumns("counterparties", "c")}
             FROM counterparties c
             JOIN counterparty_provider_accounts cpa
               ON cpa.counterparty_id = c.id
              AND cpa.organization_id = c.organization_id
              AND cpa.project_id = c.project_id
             JOIN projects prj ON prj.id = c.project_id
            WHERE c.status = 'active'
              AND cpa.provider = ?
              AND cpa.provider_customer_reference = ?
              AND cpa.kind = 'customer_link'
              AND cpa.status = 'active'
              AND prj.environment = ?
            ORDER BY c.id
            LIMIT 2`
        )
        .bind(params.provider, params.providerCustomerReference, params.environment)
        .all<Record<string, unknown>>();
      if (rows.results.length !== 1) {
        return null;
      }
      return mapCounterpartyRow(rows.results[0]);
    },

    async mutateProviderData(params) {
      return mutateProviderDataLocked(db, params);
    },

    async listCounterparties(params: ListCounterpartiesInput): Promise<ListCounterpartiesResult> {
      const [rowsResult, countRow] = await Promise.all([
        db
          .prepare(
            `SELECT ${rowColumns("counterparties")}
               FROM counterparties
              WHERE organization_id = ?
                AND project_id = ?
                AND (?::boolean OR status = 'active')
              ORDER BY created_at DESC
              LIMIT ? OFFSET ?`
          )
          .bind(
            params.organizationId,
            params.projectId,
            params.includeArchived,
            params.limit,
            params.offset
          )
          .all<Record<string, unknown>>(),
        db
          .prepare(
            `SELECT COUNT(*)::int AS total
               FROM counterparties
              WHERE organization_id = ?
                AND project_id = ?
                AND (?::boolean OR status = 'active')`
          )
          .bind(params.organizationId, params.projectId, params.includeArchived)
          .first<{ total: number }>(),
      ]);

      if (countRow === null) {
        throw internalError("Counterparty count query returned no row");
      }
      return {
        rows: rowsResult.results.map((row) => mapCounterpartyRow(row)),
        total: countRow.total,
      };
    },
  };
}
