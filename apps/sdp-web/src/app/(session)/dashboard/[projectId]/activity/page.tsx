import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { TransactionsWorkspaceData } from "./transactions-workspace-data";

interface ActivityPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** Activity: the ledger across every module the dashboard shows. */
export default async function ActivityPage({ searchParams }: ActivityPageProps) {
  const { orgId } = await auth();
  if (!orgId) redirect("/dashboard");
  return <TransactionsWorkspaceData params={await searchParams} />;
}
