import type {
  AvailableCustodyModes,
  ProjectCustodyAvailability,
} from "@/lib/provider-availability";
import { CUSTODY_PROVIDER_CATALOG, type CustodyProviderCatalogEntry } from "./provider-catalog";

export interface CustodyProviderAvailability {
  entry: CustodyProviderCatalogEntry;
  /** The custody modes the project may use this provider in. */
  modes: AvailableCustodyModes;
}

/**
 * The custody providers the project can use, in catalog order, each with the
 * modes it may be used in. A provider missing from `custodyAvailability`, or
 * the catalog does not display, gets no row: an unavailable provider is
 * hidden, not shown disabled.
 *
 * @param custodyAvailability - The project's custody provider availability entries.
 * @returns One row per custody provider the project can use.
 */
export function resolveCustodyProviderAvailability(
  custodyAvailability: readonly ProjectCustodyAvailability[]
): CustodyProviderAvailability[] {
  const modesByProvider = new Map(
    custodyAvailability.map((availability) => [availability.provider, availability.modes])
  );

  return CUSTODY_PROVIDER_CATALOG.flatMap((entry): CustodyProviderAvailability[] => {
    const modes = modesByProvider.get(entry.id);
    if (!entry.visible || modes === undefined) {
      return [];
    }
    return [{ entry, modes }];
  });
}
