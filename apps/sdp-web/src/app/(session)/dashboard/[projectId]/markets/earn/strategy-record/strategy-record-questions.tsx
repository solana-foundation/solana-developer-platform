"use client";

import { ChevronDownIcon } from "lucide-react";
import {
  earnProviderLabel,
  tokenSymbol,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-format";
import type { EarnStrategyAsset } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-strategy";
import type { HoldingsStrategy } from "@/app/(session)/dashboard/[projectId]/markets/earn/holdings/holdings-strategy-list";
import {
  type StrategyDetailsCopy,
  strategyDetailsCopy,
} from "@/app/(session)/dashboard/[projectId]/markets/earn/strategy-details-copy";
import { RecordBlock } from "@/components/refresh-record";
import type { MessageKey } from "@/i18n/messages";
import { useLocale, useTranslations } from "@/i18n/provider";
import type { TranslationValues } from "@/i18n/translate";

type Translate = (key: MessageKey, values?: TranslationValues) => string;

interface StrategyQuestion {
  readonly id: string;
  readonly question: string;
  /** One paragraph each. */
  readonly answer: readonly string[];
}

/** The tokens a deposit can be paid in, as one phrase ("USDC or USDT"). */
function formatTokenList(symbols: readonly string[], locale: string): string {
  return new Intl.ListFormat(locale, { type: "disjunction" }).format(symbols);
}

/** The minimum-wait line: a lone hour stays singular. */
function minimumWaitLabel(hours: number, t: Translate): string {
  if (hours === 1) return t("DashboardMarkets.strategyDetails.minimumWaitOne", { hours: 1 });
  return t("DashboardMarkets.strategyDetails.minimumWait", { hours });
}

/**
 * The provider's `redemptionDelayDays` in words: a share lock where its copy says the figure is
 * one (Veda's), else the redemption delay it states. A lone day stays singular.
 */
function delayLabel(days: number, provider: string, copy: StrategyDetailsCopy, t: Translate) {
  if (copy.shareLock) {
    return days === 1 ? t(copy.shareLock.one) : t(copy.shareLock.other, { days });
  }
  return days === 1
    ? t("DashboardMarkets.strategyRecord.answerTimingDelayOne", { provider })
    : t("DashboardMarkets.strategyRecord.answerTimingDelay", { days, provider });
}

/**
 * How soon a withdrawal pays: in the same transaction for an instant strategy, else the delay
 * the provider states; then its schedule and minimum wait where it reports them, and the
 * withdrawal timing it publishes. A share lock says when shares can leave, not when a withdrawal
 * pays, so a delayed strategy with neither a stated delay nor published timing says so, never a
 * guess.
 */
function timingAnswer(strategy: HoldingsStrategy, t: Translate): string[] {
  const provider = earnProviderLabel(strategy.provider);
  const copy = strategyDetailsCopy(strategy.provider);
  const instant = strategy.liquidityTerm === "instant";
  const days = strategy.redemptionDelayDays;
  const delayed = !instant && days !== undefined && Number.isInteger(days) && days > 0;
  const answer: string[] = [];
  if (instant) answer.push(t("DashboardMarkets.strategyRecord.answerTimingInstant"));
  else if (delayed) answer.push(delayLabel(days, provider, copy, t));
  if (strategy.composition?.liquiditySchedule) {
    answer.push(t("DashboardMarkets.strategyRecord.answerTimingSchedule", { provider }));
  }
  const minimumHours = strategy.composition?.withdrawalMinimumHours;
  if (minimumHours !== undefined) answer.push(minimumWaitLabel(minimumHours, t));
  const statesPayment = delayed && !copy.shareLock;
  if (copy.withdrawalTiming) answer.push(t(copy.withdrawalTiming));
  else if (!instant && !statesPayment) {
    answer.push(t("DashboardMarkets.strategyRecord.answerTimingUnknown", { provider }));
  }
  return answer;
}

/**
 * The questions a depositor asks, answered from the strategy's own data and its provider's
 * published wording (`strategyDetailsCopy`), never from figures it did not carry.
 */
function strategyQuestions(
  strategy: HoldingsStrategy,
  asset: EarnStrategyAsset | undefined,
  locale: string,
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
      // Deposit lists the strategy's own tokens only, so the answer promises no swap.
      answer: [
        t("DashboardMarkets.strategyRecord.answerStablecoins", {
          tokens: formatTokenList(
            strategy.depositMints.map((mint) => tokenSymbol(mint)),
            locale
          ),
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
  const locale = useLocale();
  return (
    <RecordBlock title={t("DashboardMarkets.strategyRecord.questions")}>
      <div className="flex flex-col" data-strategy-record-questions>
        {strategyQuestions(strategy, asset, locale, t).map(({ id, question, answer }) => (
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
