import type { DatabaseClient } from "@/db/client";
import type { ProviderConfigRecorder } from "@/services/stores/custody-config.store";

/** Runs a config write in a transaction of its own and records no audit entry. */
export function unauditedConfigRecorder(db: DatabaseClient): ProviderConfigRecorder {
  return (save) => db.transaction(save);
}
