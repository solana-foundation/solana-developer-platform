# Embedded Yield demo

[`examples/embedded-yield-bank`](../../examples/embedded-yield-bank/README.md)
is the public reference app. Its README runs it against SDP's devnet API. This
page covers the local SDP stack and the hosted demo.

## Run it against the local stack

You need Docker and the team Doppler development configuration described in
[`doppler-secrets.md`](./doppler-secrets.md).

1. Install the repository and the example from the repository root:

   ```bash
   pnpm install --frozen-lockfile
   pnpm -C examples/embedded-yield-bank install --frozen-lockfile
   ```

2. Start the local SDP stack:

   ```bash
   pnpm dev
   ```

   The stack defaults to local Postgres, Redis and the `experimental` release
   channel. Use the dashboard and API URLs printed at startup. The usual API
   URL is `http://127.0.0.1:8787`. Wait for the worker to populate discovery on
   a fresh database.

3. Select a sandbox project in that dashboard and create an API key with
   **Earn Execute**, which includes Read.

4. Fund a wallet and set the environment as the example's README describes.
   Inject the secrets from your secret store, and set `SDP_API_BASE_URL` to the
   API URL from step 2. Start Northstar from the repository root:

   ```bash
   pnpm dev:example:embedded-yield
   ```

## Update the hosted demo

The hosted demo is the `earn-embedded-demo` project in the `solana-foundation`
Vercel team. **It is not on CI/CD.** Git is disconnected, so pushes and merges
never build or deploy it and post no PR check. Deploy updates by hand with the
Vercel CLI. You need access to that Vercel project, where its environment
variables already live.

From a clean checkout of the commit you want live, at the repository root (the
project's root directory setting already points at the example):

```bash
pnpm dlx vercel@60.1.3 login
pnpm dlx vercel@60.1.3 link --scope solana-foundation --project earn-embedded-demo --yes
pnpm dlx vercel@60.1.3 deploy
pnpm dlx vercel@60.1.3 deploy --prod
```

`link` runs once per checkout and writes the gitignored `.vercel/`. Plain
`deploy` gives a preview URL to check first. `deploy --prod` is a separate
production build from the same tree, not a promotion of that preview, and uses
the Production environment variables. The CLI uploads your working tree, so
uncommitted changes ship too. Run the example's
[validation](../../examples/embedded-yield-bank/README.md#validation) commands
before deploying.
