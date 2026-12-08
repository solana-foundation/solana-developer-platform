import { OrganizationDetails } from "./organization-details";
import { loadOrganizationName } from "./organization-settings-load";

/** Admins rename here: the name is SDP's, read from the API; Clerk's copy follows the save. */
export async function OrganizationDetailsSection({ canRename }: { canRename: boolean }) {
  return <OrganizationDetails rename={canRename ? await loadOrganizationName() : null} />;
}
