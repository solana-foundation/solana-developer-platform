"use client";

import { SOLANA_CLUSTER_LABELS } from "@sdp/types/well-known-tokens";
import { ChevronDownIcon } from "lucide-react";
import { earnProviderLabel } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import type { EarnStrategyAsset } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import type { HoldingsStrategy } from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/holdings-strategy-list";
import { strategyDetailsCopy } from "@/app/(session)/dashboard/[projectId]/markets/earn/strategy-details-copy";
import { RecordBlock } from "@/components/refresh-record";
import type { MessageKey } from "@/i18n/messages";
import { useTranslations } from "@/i18n/provider";
import type { TranslationValues } from "@/i18n/translate";

type Translate = (key: MessageKey, values?: TranslationValues) => string;

interface StrategyQuestion {
  readonly id: string;
  readonly question: string;
  /** One paragraph each. */
  readonly answer: readonly string[];
}

/** The minimum-wait line: a lone hour stays singular. */
function minimumWaitLabel(hours: number, t: Translate): string {
  if (hours === 1) return t("DashboardMarkets.strategyDetails.minimumWaitOne", { hours: 1 });
  return t("DashboardMarkets.strategyDetails.minimumWait", { hours });
}

/**
 * How soon a withdrawal pays: the catalogue's term, the provider's schedule where it reports
 * one, the minimum wait and the withdrawal timing it publishes. A term without a length says
 * the provider has not published one, never a guess.
 */
function timingAnswer(strategy: HoldingsStrategy, t: Translate): string[] {
  const provider = earnProviderLabel(strategy.provider);
  const copy = strategyDetailsCopy(strategy.provider);
  const days = strategy.redemptionDelayDays;
  const answer: string[] = [];
  if (strategy.liquidityTerm === "instant") {
    answer.push(t("DashboardMarkets.strategyRecord.answerTimingInstant"));
  } else if (days !== undefined && Number.isInteger(days) && days > 0) {
    const term =
      days === 1
        ? t("DashboardMarkets.liquidity.delayedDay")
        : t("DashboardMarkets.liquidity.delayedDays", { days });
    answer.push(t("DashboardMarkets.strategyRecord.answerTimingDelayed", { term, provider }));
  } else {
    answer.push(t("DashboardMarkets.strategyRecord.answerTimingUnknown", { provider }));
  }
  if (strategy.composition?.liquiditySchedule) {
    answer.push(t("DashboardMarkets.strategyRecord.answerTimingSchedule", { provider }));
  }
  const minimumHours = strategy.composition?.withdrawalMinimumHours;
  if (minimumHours !== undefined) answer.push(minimumWaitLabel(minimumHours, t));
  if (copy.withdrawalTiming) answer.push(t(copy.withdrawalTiming));
  return answer;
}

/**
 * The questions a depositor asks, answered from the strategy's own data and its provider's
 * published wording (`strategyDetailsCopy`), never from figures it did not carry.
 */
function strategyQuestions(
  strategy: HoldingsStrategy,
  asset: EarnStrategyAsset | undefined,
  t: Translate
): StrategyQuestion[] {
  const provider = earnProviderLabel(strategy.provider);
  const copy = strategyDetailsCopy(strategy.provider);
  const questions: StrategyQuestion[] = [
    {
      id: "timing",
      question: t("DashboardMarkets.strategyRecord.questionTiming"),
      answer: timingAnswer(strategy, t),
    },
  ];
  if (asset) {
    questions.push({
      id: "stablecoins",
      question: t("DashboardMarkets.strategyRecord.questionStablecoins"),
      // A deposit swaps into the strategy's token only on Mainnet.
      answer: [
        strategy.hostCluster === "mainnet-beta"
          ? t("DashboardMarkets.strategyRecord.answerStablecoinsSwap", { symbol: asset.symbol })
          : t("DashboardMarkets.strategyRecord.answerStablecoinsExact", {
              symbol: asset.symbol,
              cluster: SOLANA_CLUSTER_LABELS[strategy.hostCluster],
            }),
      ],
    });
  }
  questions.push(
    {
      id: "shares",
      question: t("DashboardMarkets.strategyRecord.questionShares"),
      answer: [
        strategy.shareMint
          ? t("DashboardMarkets.strategyRecord.answerShares")
          : t("DashboardMarkets.strategyRecord.answerSharesUnpublished", { provider }),
        ...(copy.depositTiming ? [t(copy.depositTiming)] : []),
      ],
    },
    {
      id: "empty",
      question: t("DashboardMarkets.strategyRecord.questionEmpty"),
      answer: [t("DashboardMarkets.strategyRecord.answerEmpty")],
    }
  );
  return questions;
}

/** Questions, each closed until opened, its answer under it. */
export function StrategyRecordQuestions({
  asset,
  strategy,
}: {
  asset: EarnStrategyAsset | undefined;
  strategy: HoldingsStrategy;
}) {
  const t = useTranslations();
  return (
    <RecordBlock title={t("DashboardMarkets.strategyRecord.questions")}>
      <div className="flex flex-col" data-strategy-record-questions>
        {strategyQuestions(strategy, asset, t).map(({ id, question, answer }) => (
          <details
            className="group/question border-b border-border-subtle last:border-b-0 [&:first-child>summary]:min-h-0 [&:first-child>summary]:pt-0"
            key={id}
          >
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-4 rounded-sm py-3 text-body font-medium text-primary marker:content-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-strong [&::-webkit-details-marker]:hidden">
              {question}
              <ChevronDownIcon
                aria-hidden="true"
                className="size-4 shrink-0 text-tertiary transition-transform duration-150 ease-out group-open/question:rotate-180 motion-reduce:transition-none"
              />
            </summary>
            <div className="flex max-w-[40em] flex-col gap-2 pb-4 text-body text-pretty text-secondary">
              {answer.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
            </div>
          </details>
        ))}
      </div>
    </RecordBlock>
  );
}
