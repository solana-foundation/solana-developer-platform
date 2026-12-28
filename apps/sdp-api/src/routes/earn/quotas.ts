import type { MeteredQuotaConfig } from "@/middleware/metered-quota";

/** Each name identifies one actor counter and one shared organization counter. */
export const EARN_QUOTAS = {
  positions: {
    name: "earn-chain-read",
    operation: "Earn position reads (list and detail)",
    actorMax: 120,
    orgMax: 600,
  },
  eligibility: {
    name: "earn-deposit-eligibility",
    operation: "Standalone Earn deposit eligibility checks",
    actorMax: 30,
    orgMax: 120,
  },
  deposit: {
    name: "earn-provider-read",
    operation: "Earn deposit preparation and deposit refresh",
    actorMax: 60,
    orgMax: 240,
  },
} as const satisfies Record<string, MeteredQuotaConfig & { operation: string }>;

export type EarnQuota = (typeof EARN_QUOTAS)[keyof typeof EARN_QUOTAS];
