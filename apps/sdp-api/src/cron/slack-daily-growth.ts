import { dailyGrowthSummaryEnabled, postDailyGrowthSummary } from "@/services/daily-growth-summary";
import { defineCron } from "./define-cron";

/**
 * The daily #sdp-requests post covers the previous UTC day's new organizations
 * and signups. The 15:00 UTC slot posts, and hourly slots through 20:00 UTC
 * retry only if the post failed. This runs globally because organizations and
 * users have no Environment. Off where the requests webhook is unset.
 */
export const slackDailyGrowthCron = defineCron({
  name: "slack-daily-growth",
  schedule: "0 0 15-20 * * *",
  scope: "global",
  effect: "observes",
  enabled: dailyGrowthSummaryEnabled,
  run: async (env) => {
    await postDailyGrowthSummary(env);
  },
});
