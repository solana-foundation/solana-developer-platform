# Email

> **Maintainers only.**

SDP sends email through Iterable, the Foundation's sender for its email domains. Today that covers the mainnet access request email to SDP operators (HOO-2427), copied to Slack, admin alerts (HOO-2299) and the updated terms email, sent once per organization and version from the terms' `enforcedFrom` date (Back office operations, `terms-notice-check`, counts who it has yet to reach).

## How it works

- **The content lives in code.** `apps/sdp-api/src/services/email-layout.ts` turns structured content into an HTML card and a plain-text part: a heading, a one-line summary, label and value details, at most one button and a note. It escapes every field. Write a new email as `EmailContent` (see `mainnetAccessRequestEmailContent`) and send it with `sendIterableEmail`. Don't write HTML.
- **Iterable only delivers.** Each environment has one triggered campaign on the Transactional Channel whose template renders our fields as they are:

  | Template field | Value                                                         |
  | -------------- | ------------------------------------------------------------- |
  | Subject        | `{{subject}}`                                                 |
  | HTML version   | `{{{bodyHtml}}}` (nothing else)                               |
  | Plain text     | `{{{body}}}` (custom plain text on)                           |
  | Reply-to       | `{{#if replyTo}}{{replyTo}}{{else}}noreply@solana.org{{/if}}` |
  | Message type   | Transactional Message                                         |

  Never put an SDP email on a marketing message type. A marketing unsubscribe would silently drop it, and Gmail files those under Promotions.
- **Off unless configured.** `iterableEmailConfig` reads `ITERABLE_API_URL`, `ITERABLE_API_KEY` and `ITERABLE_TRANSACTIONAL_CAMPAIGN_ID`. If any is missing or a placeholder, nothing is sent, mainnet access requests answer 503, and alerts are skipped without retrying.
- **No idempotency key.** Iterable has none, so a caller that must not send twice keeps its own record of what it sent. Admin alerts keep one per recipient.

## Slack copies in #sdp-requests

Each mainnet access request email, and each correction or reset, is also posted to #sdp-requests through a Slack incoming webhook (`apps/sdp-api/src/services/slack-webhook.ts`). The posts (`mainnet-access-slack.ts`) carry the email's details laid out for a channel: a colored bar (amber for a request, blue for a correction, red for a reset), who asked and from where, the use case, a warning for a free email domain, and buttons to open Clerk and email the requester. Customer text is escaped, so it can't mention the channel or hide a link.

- **Best-effort.** A request posts only after its email is sent. A post that fails logs `sdp_api_mainnet_access_slack_post_failed` and changes nothing: the request still answers 201, and the email stays the record.
- **Off unless configured.** `SDP_REQUESTS_SLACK_WEBHOOK_URL` must be an `https://hooks.slack.com/…` URL; anything else posts nothing. Prod sets it in Doppler `prd`. Leave it unset in `dev` and stage, so test requests don't reach the channel.
- **Daily growth post.** The Worker cron `slack-daily-growth` (`apps/sdp-api/src/services/daily-growth-summary.ts`) posts the previous UTC day's new organizations (with each one's first admin) and signups to the same channel: each count beside its change from the day before, the last seven days' organizations, signups and mainnet requests, and whether each signup created an organization, joined one or has none yet. Erased accounts are left out, and each list stops at 15 with "and N more". It fires hourly from 15:00 to 20:00 UTC; the first slot claims the day in Redis and posts, and a later slot retries only if that post failed. It is on wherever the webhook is set.
- **The URL is a secret.** Anyone holding it can post to the channel. Rotate it in Slack (the app's Incoming Webhooks page) if it leaks.

## Admin alerts

Every active admin of an organization is emailed when something changes in it (HOO-2299). An admin who is removed or demoted is emailed too, whatever they turned off, so a removal can't be hidden from them. The cron `admin-alert-emails` (`apps/sdp-api/src/services/admin-alerts/`) runs every 15 seconds, so an email follows its event within about a minute. It builds alerts only from rows that already record each event, so no request or money path calls it:
- **Configuration changes**, read from the audit ledger: invitations, joins, role changes, removals, API key creation, rotation and revocation, custody connections and wallets, the IP allowlist and mainnet access.
- **Payments**, read from the payment tables: one summary per project per minute, counting transfers, batch payouts (once each), recurring collections, payment-request settlements, deposits and ramps. The email names what started ("New transfer", "3 new deposits"), or reads "New payment activity" when kinds are mixed and lists each count. Counts are taken as payments start, so the email never says one completed. A payment that failed before reaching the chain isn't counted. Only deposits SDP records are counted: funds sent straight to a project wallet from outside SDP aren't stored, so they don't alert yet (HOO-2479).

Alerts about a project (money, API keys, custody) cover mainnet projects only. Organization-wide changes always alert.
- **Per-admin opt-out.** Each admin turns off, for themselves, the topics `ALERT_EMAIL_TOPICS` (`@sdp/types/admin-alerts`) names: API keys, custody wallets and custody policy refusals. The dashboard's organization settings set them with `PUT /v1/members/me/alert-emails`, which stores only the muted topics on the admin's `organization_members` row; API keys can never call it. Membership, money movement, mainnet access, custody connections and the IP allowlist are always sent. `ADMIN_ALERT_KIND_TOPICS` maps each kind to its topic.
- **No resends.** Each alert is stored once per source event in `admin_alerts`, with one `admin_alert_deliveries` row per admin. A send claims its row, and its status becomes `sent` once Iterable accepts it, so a retry never emails that admin again. Each send also rechecks that the recipient is still an admin and still wants the alert's topic, and marks the row `suppressed` otherwise. Failed sends retry with backoff, and a row is `abandoned` after 8 attempts or a day.

## Configuration

| Key                                  | Prod (Doppler `prd`, mounted by sdp-infra) | Local development (Doppler `dev`)                | CI (Doppler `dev_ci`) |
| ------------------------------------ | ------------------------------------------ | ------------------------------------------------ | --------------------- |
| `ITERABLE_API_URL`                   | `https://api.iterable.com` (Terraform)     | `https://api.iterable.com`                       | inherited             |
| `ITERABLE_API_KEY`                   | prod key                                   | dev key                                          | empty: CI never sends |
| `ITERABLE_TRANSACTIONAL_CAMPAIGN_ID` | prod campaign                              | dev campaign ("SDP Dev" sender)                  | inherited             |
| `SDP_OPERATOR_EMAIL`                 | the operator alias                         | unset; set your own in `apps/sdp-api/.env.local` | unset                 |
| `SDP_REQUESTS_SLACK_WEBHOOK_URL`     | the #sdp-requests webhook                  | unset                                            | unset                 |

Stage has no Iterable key, so it sends nothing.

## Get SDP email locally

1. Run the API with Doppler as usual (`pnpm dev:api`). `dev` already holds the dev key and campaign.
2. To receive mainnet access request emails, add your own address to `apps/sdp-api/.env.local`:

   ```bash
   SDP_OPERATOR_EMAIL=you@solana.org
   ```

3. Admin alerts go to the org admins in your local database, so sign in with your own address. Their dashboard link uses `FRONTEND_URL`. The layout allows `http` only for localhost, so `http://localhost:3000` works.

Dev emails come from "SDP Dev" and only reach real inboxes you put in front of them. Use your own address, not a customer's.

## When an email doesn't arrive

Iterable accepts a send before trying to deliver it, so a `Success` answer doesn't mean the email arrived. Read the recipient's events, with the key injected by Doppler so it never prints:

```bash
doppler run --config dev -- sh -c 'curl -sS "https://api.iterable.com/api/events/you@solana.org?limit=10" -H "Api-Key: $ITERABLE_API_KEY"'
```

| Event                                      | Meaning                                                                                                                                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `emailSend`                                | Delivered to the recipient's mail server. Check spam, and search Gmail with `in:anywhere`.                                                                                                                 |
| `emailSendSkip` with `MessageServiceError` | Iterable couldn't hand it to its mail service. Check that the campaign's channel has a sending platform (Iterable: Settings, Email subscription channels). The Transactional Channel had none until 10/30. |
| `emailSendSkip` with another reason        | The recipient is unsubscribed or suppressed, or the message type blocks them.                                                                                                                              |
| `emailBounce`                              | The recipient's server refused it.                                                                                                                                                                         |
