/** The merchant's own actions on a subscription; the subscriber's are signed in their wallet. */
export const SUBSCRIPTION_MERCHANT_ACTIONS = ["collect", "cancel", "unpause"] as const;
export type SubscriptionMerchantAction = (typeof SUBSCRIPTION_MERCHANT_ACTIONS)[number];
