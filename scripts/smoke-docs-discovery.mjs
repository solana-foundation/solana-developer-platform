import { SDP_AI_GUIDE_DOCS_SLUG } from "../packages/sdp-types/src/site.ts";
import { docsOrigin } from "./docs-discovery-firewall.mjs";

const guide = `/docs/${SDP_AI_GUIDE_DOCS_SLUG}`;
const markdown = "text/markdown";
const plain = "text/plain";
const page = "> Solana Developer Platform docs, served as Markdown.";
const title = "# Solana Developer Platform\n";
const index = [page, `](${guide})`];
const aiGuide = [page, "\n# AI resources\n"];

// Exercise both entry points for each resource through the public web proxy.
// Only the extensionless forms need an explicit Accept header.
export const probes = [
  { path: "/SKILL.md", type: markdown, markers: ["---\nname: sdp-docs\n", "/docs.md)"] },
  ...["/docs/ai", ""].flatMap((prefix) => [
    { path: `${prefix}/llms.txt`, type: plain, markers: [title, "## Public endpoint families"] },
    {
      path: `${prefix}/llms-full.txt`,
      type: plain,
      markers: [title, "### AI resources\nSource: "],
    },
  ]),
  { path: "/docs.md", type: markdown, markers: index },
  { path: "/docs", accept: markdown, type: markdown, markers: index },
  { path: `${guide}.md`, type: markdown, markers: aiGuide },
  { path: guide, accept: markdown, type: markdown, markers: aiGuide },
  { path: guide, accept: "text/markdown, text/html, */*", type: markdown, markers: aiGuide },
];

export async function checkResource(origin, { path, type, markers: [start, content], accept }) {
  const response = await fetch(new URL(path, origin), {
    headers: accept ? { accept } : {},
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const mitigation = response.headers.get("x-vercel-mitigated");
  if (response.status !== 200 || mime !== type || mitigation) {
    await response.body?.cancel();
    throw new Error(
      `expected 200 ${type}, got ${response.status} ${mime}${mitigation ? ` (${mitigation})` : ""}`
    );
  }
  const body = await response.text();
  if (!body.startsWith(start) || !body.includes(content)) {
    throw new Error("unexpected document content");
  }
  return body;
}

async function probe(origin, check) {
  const label = `${origin}${check.path}${check.accept ? ` (Accept: ${check.accept})` : ""}`;
  try {
    const body = await checkResource(origin, check);
    console.log(`PASS ${label}`);
    return body;
  } catch (error) {
    console.error(`FAIL ${label} — ${error.message}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  const origin = docsOrigin(process.argv[2]);
  for (const check of probes) {
    const body = await probe(origin, check);
    // Reproduce the reported page wherever the deployment publishes it.
    if (check.path === "/docs.md" && body?.includes("](/docs/earn/balances)")) {
      await probe(origin, {
        path: "/docs/earn/balances.md",
        type: markdown,
        markers: [page, "\n# Balances and earnings\n"],
      });
    }
  }
}
