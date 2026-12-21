# Public docs discovery on Vercel

The public web project receives discovery requests before the [docs proxy](../../apps/sdp-web/src/lib/docs-proxy.ts)
can forward them. A [Vercel Bot Protection](https://vercel.com/docs/bot-management)
challenge here returns 429 even for a healthy docs deployment.
[Project firewall rules](https://vercel.com/docs/vercel-firewall/vercel-waf/custom-rules)
support the required bypass action. `vercel.json` does not. Merging or deploying
the app leaves the live firewall unchanged.

## Roll out one host at a time

Use an authenticated [Vercel CLI](https://vercel.com/docs/cli/firewall) in the
team that owns the domain. Start with stage. Repeat for devnet and production
after the previous host passes.

| Deployment   | Public host                  | Web project    |
| ------------ | ---------------------------- | -------------- |
| `stage`      | `app-preview.solana.com`     | `sdp-web`      |
| `devnet`     | `platform-devnet.solana.com` | `sdp-web-beta` |
| `production` | `platform.solana.com`        | `sdp-web`      |

From the repository root, check the target, the existing rules and the proposed
JSON. Confirm in Firewall → Traffic that Bot Protection issued the challenge.
Stop if there are unrelated draft changes.

```sh
deployment=stage
project=sdp-web
vercel firewall status --project "$project"
vercel firewall diff --project "$project"
node scripts/docs-discovery-firewall.mjs "$deployment"
```

**Keep the exception last.** A [custom bypass](https://vercel.com/docs/vercel-firewall/firewall-concepts)
skips all subsequent rules, including later team rules and managed rulesets.
Check that applicable deny rules and rate limits run first. If another required
abuse control would be skipped, stop and arrange equivalent enforcement before
the exception. Keep system protection, deployment protection, Bot Protection
and the authenticated canary rule in place.

Stage the project rule. Decline any prompt to publish until the diff is reviewed.
For an existing rule, use `rules update "$name"` in place of `rules add`.

```sh
name="Public docs discovery ($deployment)"
rule=$(node scripts/docs-discovery-firewall.mjs "$deployment")
vercel firewall rules add --project "$project" --data "$rule"
vercel firewall rules move "$name" --project "$project" --last
vercel firewall diff --project "$project"
```

Verify the diff limits GET and HEAD to the selected host, the skill, both llms
files and aliases, the Markdown index and page slugs. For extensionless pages,
Markdown must come first in `Accept` with the default weight or `q=1`. This covers
`Accept: text/markdown, text/html, */*`. Ordinary HTML, search, assets, dashboard and API traffic
keep their existing controls. The docs app still returns 404 for pages outside
its release channel. Leave preview aliases and internal origins unchanged.

## Publish and verify

```sh
vercel firewall publish --project "$project"
node scripts/smoke-docs-discovery.mjs "$deployment"
```

The [smoke check](../../.github/workflows/docs-discovery-smoke.yml) uses no session or bypass header.
Each response must be a direct 200 with the correct media type and document
content. Check Firewall → Traffic for unexpected matches. If a challenge persists,
identify which project issued it before changing anything else.

Once all three hosts pass a manual run, set the GitHub Actions repository
variable `DOCS_DISCOVERY_READY` to `true`. This enables checks every six hours
and one Slack alert per failed scheduled run. Manual runs never send alerts.

## Roll back one host

Choose the deployment and project from the table above. Disable just that
host's rule and review the diff before publishing.

```sh
deployment=stage
project=sdp-web
name="Public docs discovery ($deployment)"
vercel firewall rules disable "$name" --project "$project"
vercel firewall diff --project "$project"
vercel firewall publish --project "$project"
```
