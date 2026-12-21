# Maintainer Documentation Index

> **Maintainers only.** External contributors should use the main [`README.md`](../../README.md) and [`CONTRIBUTING.md`](../../CONTRIBUTING.md).

This directory contains the operational guidance for releases, Cloud Run deployments, runtime configuration, and CI/CD.

## Documentation

### [Release Operations](./release-operations.md)

How the API moves from `main` to the dev and production Cloud Run services, how release commits and tags relate to deployment, and how to roll back safely.

Read this before deploying, approving a release, troubleshooting a failed Cloud Run rollout, or rolling production back.

### [Public Docs Discovery](./docs-discovery.md)

How to roll out the Vercel firewall exception for machine-readable docs, run the unauthenticated smoke check and roll back one host.

### [Doppler Secrets Operations](./doppler-secrets.md)

How Doppler is used for local development, secret-aware CI, and Vercel configuration, plus the boundary between Doppler and the API's GCP runtime configuration.

Read this when setting up local development, configuring CI, rotating secrets, or investigating environment drift.

### [Email](./email.md)

How SDP sends email through Iterable, where each environment's settings live, how to get SDP email locally, and what to check when an email doesn't arrive.

## Common Tasks

### Deploy a change to dev

Merging to `main` deploys stage, not dev. Two paths reach dev:
1. **From a pull request:** add the `deploy-dev` label. `deploy-dev-on-label.yml` deploys the PR head and redeploys on every later push while the label stays on; remove the label when you are done so the next PR can take dev.
2. **From `main`:** run the `Deploy sdp-api to Cloud Run (dev)` workflow by hand (`gh workflow run deploy-sdp-api-gcp.yml --ref main`).

Then verify `https://sdp-api-dev.solana.com/health` and the affected API behavior. Dev holds one deployment at a time, so say in the PR or channel that you have it.

### Publish a production release

1. Follow [Release Operations](./release-operations.md).
2. Review and approve the generated release pull request when it is ready.
3. Monitor both the production Cloud Run deployment and the release publication after it merges.

### Access secrets locally

1. Follow [Doppler Secrets Operations](./doppler-secrets.md).
2. Run `doppler login`, select a personal config cloned from `dev`, and use the root `pnpm` commands.

### Troubleshoot a failed deployment

1. Inspect the failing GitHub Actions step.
2. Inspect the Cloud Run service or job execution in the matching GCP project.
3. Use [Release Operations](./release-operations.md) for deployment and rollback failures.
4. Use [Doppler Secrets Operations](./doppler-secrets.md) for CI or local-secret failures.

## Quick Reference

### Hosted API targets

| Environment | GCP project                     | Service               | Cron service    | Trigger                                                                                                                                                                                                        |
| ----------- | ------------------------------- | --------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dev         | `solana-developer-platform-dev` | `sdp-dev-api-public`  | `sdp-dev-cron`  | Push to `main`, or manual dispatch                                                                                                                                                                             |
| Production  | `solana-developer-platform`     | `sdp-prod-api-public` | `sdp-prod-cron` | Push to `main` with `CONTINUOUS_PROD_DEPLOY=true`, an approved `Apply pending migrations to prod` run, manual dispatch of an existing SHA image from `main`, or `Roll back sdp-api prod to the previous build` |

The migration jobs are `sdp-dev-api-public-migrate` and `sdp-prod-api-public-migrate`.

### Doppler configs

| Config   | Purpose                                               |
| -------- | ----------------------------------------------------- |
| `dev`    | Team development and personal-config source           |
| `dev_ci` | Secret-aware GitHub Actions jobs                      |
| `stg`    | Preview/staging web and docs configuration            |
| `prd`    | Production web/docs configuration and operator access |

Cloud Run image deployment does not fetch Doppler. The API service and jobs receive runtime configuration from GCP-managed service/job configuration and secret references.

### Required GitHub configuration

| Name                      | Kind              | Purpose                                                                         |
| ------------------------- | ----------------- | ------------------------------------------------------------------------------- |
| `DEPLOY_WIF_PROVIDER`     | Variable          | Google Workload Identity provider used by Cloud Run deploy workflows            |
| `DEPLOY_SA`               | Variable          | Google service account used by Cloud Run deploy workflows                       |
| `DOPPLER_CI_IDENTITY_ID`  | Variable          | Doppler service-account identity for OIDC access to `dev_ci` in secret-aware CI |
| `RELEASE_APP_ID`          | Repository secret | GitHub App used by release automation and the ramp-rails refresh PR             |
| `RELEASE_APP_PRIVATE_KEY` | Repository secret | GitHub App private key used by release automation and the ramp-rails refresh PR |

The production deploy job uses the `production` GitHub environment. The generated release pull request is the release approval gate.

## Support

- Deployment and rollback: [Release Operations](./release-operations.md)
- Secrets and environment configuration: [Doppler Secrets Operations](./doppler-secrets.md)
- Repository-level problems: open a GitHub issue or contact the maintainers

**Last updated:** July 2026
