import { OrganizationDetails } from "./organization-details";
import { loadOrganizationName } from "./organization-settings-load";

/**
 * The organization's name and ID. Admins rename it here: the name is SDP's, read from the API,
 * and Clerk's copy follows the save.
 *
 * @param props - The section props.
 * @param props.canRename - Whether the viewer holds `organizations.manage`.
 */
export async function OrganizationDetailsSection({ canRename }: { canRename: boolean }) {
  const loaded = canRename ? await loadOrganizationName() : null;
  return (
    <OrganizationDetails
      rename={loaded?.ok ? { organizationId: loaded.organizationId, name: loaded.name } : null}
    />
  );
}
