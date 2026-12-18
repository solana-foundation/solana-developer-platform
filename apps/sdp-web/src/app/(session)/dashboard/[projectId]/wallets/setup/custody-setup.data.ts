import { z } from "zod";
import { parseErrorMessage } from "@/lib/api-error";
import { dashboardRequest } from "@/lib/dashboard-fetch";

const setupEnvelope = z.object({
  data: z.object({ egressAddresses: z.array(z.ipv4()).min(1) }),
});

export async function fetchCustodySetup() {
  const response = await dashboardRequest("/api/dashboard/custody/setup", {
    method: "GET",
    cache: "no-store",
  });
  if (!response.ok) throw new Error(parseErrorMessage(await response.text()));
  return setupEnvelope.parse(await response.json()).data;
}
