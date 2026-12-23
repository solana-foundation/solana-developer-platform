import { clerkClient } from "@clerk/nextjs/server";

export async function hasOrganizationChoices({
  userId,
  refusedOrganizationId,
}: {
  userId: string;
  refusedOrganizationId: string | null;
}): Promise<boolean> {
  const { users } = await clerkClient();
  const [memberships, invitations] = await Promise.all([
    users.getOrganizationMembershipList({ userId, limit: 2 }),
    users.getOrganizationInvitationList({ userId, status: "pending", limit: 1 }),
  ]);
  return (
    invitations.data.length > 0 ||
    memberships.data.some(({ organization }) => organization.id !== refusedOrganizationId)
  );
}
