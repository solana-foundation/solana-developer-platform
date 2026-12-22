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

The production canary and the stage smoke sign in as a viewer, who can't accept. If they met the page they would fail and hold production, so the flag carries a rule, above every other, that serves **Not enforced** to the canary organization. Set it once per environment and keep it: it covers every later version.

- Entity: `organization`, attribute `id`, the Clerk organization ID of the canary organization.
- Environments: production and stage.

The rule turns off the page only. `GET /v1/members/me` still reports `acceptanceRequired` for that organization.

## Roll out a new version

1. Turn `terms-acceptance-gate` **off** for production and stage before merging the new text, so admins hear about it before the page appears.
2. Merge, and wait for the release to reach production.
3. Run **Back office operations** with `terms-notice-check` on `prod`. It prints how many organizations and admins would be emailed, and sends nothing.
4. Run `terms-notice-send` on `prod`. It needs `release-production` approval. Each admin is emailed once per version, so a second run reaches only organizations the first didn't.
5. Check the canary rule is there in both environments, turn the flag on for stage, and run the stage smoke. A pass shows the rule works.
6. On production, turn the flag on for your own email, check the page, then turn it on for everyone.

If the gate causes trouble, turn the flag off. It takes effect without a deploy.
