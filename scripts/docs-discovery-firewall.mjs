import { docsOrigin } from "./lib/docs-deployments.mjs";

// A Vercel project rule for "firewall rules add --data". Keep it last, after abuse
// controls. vercel.json cannot express this action. See docs/ops/docs-discovery.md.
export function discoveryRule(deployment) {
  const host = new URL(docsOrigin(deployment)).hostname;
  const reads = [
    { type: "host", op: "eq", value: host },
    { type: "method", op: "inc", value: ["GET", "HEAD"] },
  ];
  // Only page slugs. The docs app still resolves each one against its channel's
  // published source. Exclude non-page namespaces even for Markdown requests.
  const pages = [
    ...reads,
    { type: "path", op: "re", value: "^/docs/(api|ai|images|postman)([./]|$)", neg: true },
  ];
  const slug = "/[a-z0-9][a-z0-9-]*";
  return {
    name: `Public docs discovery (${deployment})`,
    active: true,
    conditionGroup: [
      {
        conditions: [
          ...reads,
          {
            type: "path",
            op: "inc",
            value: [
              "/SKILL.md",
              "/llms.txt",
              "/llms-full.txt",
              "/docs/ai/llms.txt",
              "/docs/ai/llms-full.txt",
              "/docs.md",
            ],
          },
        ],
      },
      { conditions: [...pages, { type: "path", op: "re", value: `^/docs(${slug})+\\.md$` }] },
      {
        conditions: [
          ...pages,
          { type: "path", op: "re", value: `^/docs(${slug})*$` },
          // Markdown first at full quality (implicit or q=1) wins even a tie
          // with HTML or */* in the docs middleware. A later entry can't outrank it.
          {
            type: "header",
            key: "accept",
            op: "re",
            value: "^\\s*text/markdown\\s*(;\\s*q=1(\\.0{0,3})?\\s*)?(,.*)?$",
          },
          // The docs middleware skips content negotiation for React navigation.
          { type: "header", key: "rsc", op: "ex", neg: true },
          { type: "header", key: "next-router-prefetch", op: "ex", neg: true },
        ],
      },
    ],
    action: { mitigate: { action: "bypass", bypassSystem: false } },
  };
}

if (import.meta.main) {
  console.log(JSON.stringify(discoveryRule(process.argv[2]), null, 2));
}
