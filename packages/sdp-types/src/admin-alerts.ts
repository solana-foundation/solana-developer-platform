/**
 * Who an admin alert delivery goes to:
 *
 * - `admin`: an active admin of the organization, told of a change in it.
 * - `affected`: the person a removal or demotion took admin access from. They are no longer an
 *   admin, so only this delivery can tell them; it is sent whatever the alert-email setting says.
 */
export const ADMIN_ALERT_AUDIENCES = ["admin", "affected"] as const;

export type AdminAlertAudience = (typeof ADMIN_ALERT_AUDIENCES)[number];

/**
 * Admin alert email deliveries (HOO-2299): one row per admin an alert goes to.
 *
 * - `pending`: not sent yet; the Worker claims and sends it, and retries a failed send.
 * - `queued`: as `pending`, for a kind not every serving revision renders; only a revision that
 *   renders every kind claims it, so one before that kind never does.
 * - `sent`: Iterable accepted it.
 * - `abandoned`: given up after repeated failures, or a day old.
 * - `suppressed`: not sent on purpose: the recipient is no longer an active admin, or the
 *   organization turned alert emails off before it went out (an `affected` delivery is suppressed
 *   only when its recipient's account is no longer active).
 */
export const ADMIN_ALERT_DELIVERY_STATUSES = [
  "pending",
  "queued",
  "sent",
  "abandoned",
  "suppressed",
] as const;

export type AdminAlertDeliveryStatus = (typeof ADMIN_ALERT_DELIVERY_STATUSES)[number];

/** The deliveries still to send: those the Worker claims, retries and abandons. */
export const ADMIN_ALERT_UNSENT_STATUSES = [
  "pending",
  "queued",
] as const satisfies readonly AdminAlertDeliveryStatus[];

export type AdminAlertUnsentStatus = (typeof ADMIN_ALERT_UNSENT_STATUSES)[number];

/**
 * The alert emails each admin can turn off for themselves, per organization. Every other alert
 * (membership, money movement, mainnet access, custody connections, the IP allowlist) is always
 * sent. A membership stores only the topics its admin turned off, so the default stores nothing.
 *
 * - `api_keys`: an API key was created, rotated or revoked.
 * - `custody_wallets`: a custody wallet was created or removed.
 * - `custody_policy`: a custody provider's policy refused a payment, a recurring collection or an
 *   Earn operation.
 */
export const ALERT_EMAIL_TOPICS = ["api_keys", "custody_wallets", "custody_policy"] as const;

export type AlertEmailTopic = (typeof ALERT_EMAIL_TOPICS)[number];
