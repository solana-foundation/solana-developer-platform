import { loadOperations } from "@server/embedded-yield";
import { apiErrorResponse, apiSuccessResponse, readInput } from "@server/http";
import { z } from "zod";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const idsSchema = z
  .string()
  .transform((value) => [...new Set(value.split(","))])
  .pipe(z.array(z.string().min(1).max(256).regex(/^\S+$/)).min(1).max(100));

/** Operations in flight, read without the rest of the dashboard. */
export async function GET(request: Request) {
  try {
    const ids = readInput(
      idsSchema.safeParse(new URL(request.url).searchParams.get("ids"))
    );
    return apiSuccessResponse({ operations: await loadOperations(ids) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
