"use client";

import { useEffect, useMemo } from "react";
import useSWR from "swr";
import { type EarnActivityOwners, rememberActivityOwners } from "./earn-activity-wallets";
import { earnQueryKeys } from "./earn-query-key";

const NO_OWNERS: EarnActivityOwners = new Map();

/**
 * The customer wallets Activity's rows have named in this project. The dashboard's cache keeps
 * them, so Back to a list filtered to one customer still offers the others.
 *
 * @param rows - Activity's rows, newest first, the same array until they change.
 * @returns The wallets known, these rows' included.
 */
export function useEarnActivityOwners(
  rows: Parameters<typeof rememberActivityOwners>[1]
): EarnActivityOwners {
  const { data: known = NO_OWNERS, mutate } = useSWR<EarnActivityOwners>(
    earnQueryKeys.activityOwners(),
    null,
    // Maps have no enumerable keys, so SWR's own comparison would call any two equal.
    { compare: Object.is }
  );
  const owners = useMemo(() => rememberActivityOwners(known, rows), [known, rows]);
  useEffect(() => {
    if (owners !== known) void mutate(owners, { revalidate: false });
  }, [known, mutate, owners]);
  return owners;
}
