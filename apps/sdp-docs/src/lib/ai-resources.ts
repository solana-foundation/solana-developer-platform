import { readFile } from "node:fs/promises";
import path from "node:path";
import { toThisDeployment } from "@/lib/site";

type AiResourceName = "llms" | "llmsFull" | "skill";

const aiResourceMap: Record<
  AiResourceName,
  {
    fileName: string;
    contentType: string;
    unavailableCode: string;
    unavailableMessage: string;
  }
> = {
  llms: {
    fileName: "llms.txt",
    contentType: "text/plain; charset=utf-8",
    unavailableCode: "LLMS_RESOURCE_UNAVAILABLE",
    unavailableMessage: "The generated llms.txt resource is not available.",
  },
  llmsFull: {
    fileName: "llms-full.txt",
    contentType: "text/plain; charset=utf-8",
    unavailableCode: "LLMS_FULL_RESOURCE_UNAVAILABLE",
    unavailableMessage: "The generated llms-full.txt resource is not available.",
  },
  skill: {
    fileName: "SKILL.md",
    contentType: "text/markdown; charset=utf-8",
    unavailableCode: "SKILL_RESOURCE_UNAVAILABLE",
    unavailableMessage: "The generated SKILL.md resource is not available.",
  },
};

function getAiResourcePath(resourceName: AiResourceName): string {
  return path.join(process.cwd(), "public", aiResourceMap[resourceName].fileName);
}

export async function readAiResourceResponse(resourceName: AiResourceName) {
  const resource = aiResourceMap[resourceName];

  try {
    // The committed file names production; this deployment serves it with its own URLs.
    const body = toThisDeployment(await readFile(getAiResourcePath(resourceName), "utf8"));

    return new Response(body, {
      headers: {
        "content-type": resource.contentType,
        "cache-control": "public, max-age=300",
        "content-disposition": `inline; filename="${resource.fileName}"`,
      },
    });
  } catch {
    return Response.json(
      {
        error: {
          code: resource.unavailableCode,
          message: resource.unavailableMessage,
        },
      },
      { status: 503 }
    );
  }
}
