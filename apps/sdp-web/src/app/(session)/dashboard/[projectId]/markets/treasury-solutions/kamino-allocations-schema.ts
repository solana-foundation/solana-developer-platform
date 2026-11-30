import { z } from "zod";

/** Dashboard projection of the database-cached composition returned by SDP discovery.
 * Percent strings use percent units ("90" = 90%). Old responses may lack timestamps.
 */
const decimalString = z.string();

const kaminoVaultAllocationSchema = z.object({
  reserve: z.string().min(1),
  marketName: z.string().min(1),
  actualPct: decimalString,
});

export const kaminoVaultAllocationsSchema = z.object({
  asOf: z.string().optional(),
  fetchedAt: z.string().optional(),
  allocations: z.array(kaminoVaultAllocationSchema),
  unallocated: z
    .object({
      pct: decimalString.optional(),
    })
    .optional(),
});

/** The most vaults one batched read names (one catalogue page); the hook splits a longer list. */
export const KAMINO_ALLOCATIONS_MAX_VAULTS = 100;

/**
 * The batched BFF body: one parsed read per vault, keyed by vault address. A
 * vault the catalogue does not front, or whose upstream read failed, is simply
 * absent, so a refusal and an outage look the same to the browser and every
 * absent vault renders the placeholder.
 */
export const kaminoVaultAllocationsBatchSchema = z.object({
  vaults: z.record(z.string(), kaminoVaultAllocationsSchema),
});

export type KaminoVaultAllocation = z.infer<typeof kaminoVaultAllocationSchema>;
export type KaminoVaultAllocations = z.infer<typeof kaminoVaultAllocationsSchema>;
export type KaminoVaultAllocationsBatch = z.infer<typeof kaminoVaultAllocationsBatchSchema>;
