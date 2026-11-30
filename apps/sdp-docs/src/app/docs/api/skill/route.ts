import { readAiResourceResponse } from "@/lib/ai-resources";

export const runtime = "nodejs";

/** `/SKILL.md`, by a rewrite in next.config.mjs: the docs skill with this deployment's URLs. */
export async function GET() {
  return readAiResourceResponse("skill");
}
