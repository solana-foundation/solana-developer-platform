import {
  getFireblocksVault as getFireblocksVaultInCustody,
  listFireblocksVaults as listFireblocksVaultsInCustody,
} from "@sdp/custody/providers/fireblocks/vaults";
import { createProvisioningRuntime } from "@sdp/custody/shared/runtime";

export function listFireblocksVaults(
  access: Parameters<typeof listFireblocksVaultsInCustody>[1],
  options: { after?: string; namePrefix?: string }
) {
  return listFireblocksVaultsInCustody(createProvisioningRuntime(), access, options);
}
export function getFireblocksVault(
  access: Parameters<typeof getFireblocksVaultInCustody>[0],
  id: string
) {
  return getFireblocksVaultInCustody(access, id);
}
