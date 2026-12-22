# Terms of Use updates

> **Maintainers only.**

One admin accepts each version of the SDP Terms of Use for the whole organization. SDP keeps every acceptance (version, person and time) in `organization_terms_acceptances` and in the audit ledger. A mainnet request records one too.

The text is `packages/sdp-types/src/sdp-terms-text.ts`. A new text takes a new `SDP_TERMS.version`, pinned by hash in `apps/sdp-api/src/services/sdp-terms.test.ts`.

## What people see

With the Vercel flag `terms-acceptance-gate` on, the dashboard shows only the terms until an admin accepts them:

- An admin reads to the end and accepts, then continues to the page they opened.
- A member or viewer is told to ask an admin.
- Anyone can switch organization or sign out.

A tab that is already open is held at its next full load. API keys are never blocked. An organization waiting for mainnet on a mainnet-only deployment is not asked: it accepts the terms with its request.

`/accept-terms` takes an acceptance whether or not the flag is on.

## The canary organization is exempt

The production canary signs in as a viewer, who can't accept. If it met the page it would fail and hold production, so the flag serves **Not enforced** to the canary organization. Set this once and keep it: it covers every later version.

In the `sdp-web` Vercel project, under Flags:

- Entity: `organization`, with the string attribute `id`, the Clerk organization ID.
- Flag `terms-acceptance-gate`, **Production**, rules in this order:
  1. `organization.id` is the canary organization: **Not enforced**.
  2. The segment for the team's own email domain, while you check a new version: **Acceptance required**.
  3. No other rule matches: **Not enforced** until launch, then **Acceptance required**.
- **Preview** and **Development**: **Not enforced**. The stage smoke signs in as the same viewer, and Vercel Flags has no stage environment of its own, so leave these off.

The exemption covers the page only. `GET /v1/members/me` still reports `acceptanceRequired` for that organization.

## Roll out a new version

1. Turn rules 2 and 3 to **Not enforced** before merging the new text, so admins hear about it before the page appears.
2. Merge, and wait for the release to reach production.
3. Run **Back office operations** with `terms-notice-check` on `prod`. It prints how many organizations and admins would be emailed, and sends nothing.
4. Run `terms-notice-send` on `prod`. It needs `release-production` approval. Each admin is emailed once per version, so a second run reaches only organizations the first didn't.
5. Turn on rule 2 and open the dashboard. You should see the page. Don't accept yet: that settles it for your whole organization.
6. Check the exemption matches: add your own organization's ID to rule 1 and reload. The page should go away. Remove your ID again. If the page stayed, stop here, because the canary would meet it too.
7. Accept as your organization's admin, then turn on rule 3 for everyone and watch the next canary run.

If the gate causes trouble, turn rules 2 and 3 off. It takes effect without a deploy.
