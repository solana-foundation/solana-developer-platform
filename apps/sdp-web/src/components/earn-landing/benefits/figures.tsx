import { cn } from "@sdp/ui/cn";
import Image from "next/image";
import { EXAMPLE_BALANCE } from "@/components/earn-landing/sources/example-yield";
import { PROVIDERS, type ProviderName, STRATEGIES } from "@/components/earn-landing/strategies";
import { getRequestLocale, getTranslations } from "@/i18n/server";
import { formatCompactDollars, formatDollars } from "@/lib/number-format";
import styles from "./figures.module.css";

/*
 * The five drawings of the benefits' grid: examples of the product, hidden from assistive tech,
 * which has the words over them. Names and amounts are the example's own.
 */

const MARKS: Partial<Record<ProviderName, string>> = {
  Jupiter: "/earn-landing/providers/jupiter.png",
  Kamino: "/earn-landing/providers/kamino.png",
};

/** A provider's mark, or its letter where it has no small one. */
function ProviderMark({ provider }: { provider: ProviderName }) {
  const mark = MARKS[provider];
  return mark ? (
    <Image className={styles.mark} src={mark} alt="" width={28} height={28} unoptimized />
  ) : (
    <span className={cn(styles.mark, styles.letter)}>{provider.charAt(0)}</span>
  );
}

const EXIT_TIMES = ["instant", "delayed"] as const;

/** Each strategy's one way out: up to an amount at once, or a request that waits in a queue. */
const EXITS = [
  { ...STRATEGIES.jupiterUsdt, instant: 4_200_000 },
  { ...STRATEGIES.steakhouseUsdg, instant: 250_000 },
  { ...STRATEGIES.primeOusd, instant: null },
] as const;

/** How fast three strategies pay out: a line from each one to the time its money is out. */
export async function ExitFigure() {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);

  return (
    <div className={cn(styles.figure, styles.exits)} aria-hidden="true">
      <div className={styles.times}>
        {EXIT_TIMES.map((time) => (
          <span key={time}>{t(`EarnLanding.benefits.exit.times.${time}`)}</span>
        ))}
      </div>
      <ul>
        {EXITS.map(({ name, provider, instant }) => (
          <li key={name}>
            <b>
              <ProviderMark provider={PROVIDERS[provider]} />
              {name}
            </b>
            <div className={styles.track} data-out={instant ? "instant" : "delayed"}>
              {instant ? (
                <span className={styles.now}>
                  {t("EarnLanding.benefits.exit.upTo", {
                    amount: formatCompactDollars(locale, instant),
                  })}
                </span>
              ) : (
                <span className={styles.later}>{t("EarnLanding.benefits.exit.queued")}</span>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const CUSTOMER_BALANCES = [4120, 1805.5, 9671];

/** One treasury wallet at the left, every customer's at the right, SDP between them. */
export async function WalletsFigure() {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);

  return (
    <div className={cn(styles.figure, styles.wallets)} aria-hidden="true">
      <div className={cn(styles.box, styles.treasury)}>
        <span>{t("EarnLanding.benefits.wallets.treasury")}</span>
        <b>{formatDollars(locale, EXAMPLE_BALANCE)}</b>
      </div>
      <div className={styles.link}>
        <svg
          viewBox="0 0 150 220"
          preserveAspectRatio="none"
          stroke="url(#earn-wallets)"
          aria-hidden="true"
        >
          <linearGradient id="earn-wallets" gradientUnits="userSpaceOnUse" x2="150" y2="0">
            <stop stopColor="#0f0f13" stopOpacity=".14" />
            <stop offset=".3" stopColor="#a75aff" />
            <stop offset=".7" stopColor="#a75aff" />
            <stop offset="1" stopColor="#0f0f13" stopOpacity=".14" />
          </linearGradient>
          <path d="M0 110H150M95 99H106C130 99 124 32 150 32M95 121H106C130 121 124 188 150 188" />
        </svg>
        <span>
          <Image src="/homepage/logos/sdp-mark.svg" alt="" width={26} height={23} unoptimized />
        </span>
      </div>
      <div className={styles.customers}>
        {CUSTOMER_BALANCES.map((balance, index) => (
          <div key={balance} className={styles.box}>
            <span>{t("EarnLanding.benefits.wallets.customer", { number: index + 1 })}</span>
            <b>{formatDollars(locale, balance, 2)}</b>
          </div>
        ))}
      </div>
    </div>
  );
}

function MixPart({
  share,
  provider,
  name = provider,
  className,
}: {
  /** Percent of the whole, which sets its size. */
  share: number;
  provider: ProviderName;
  name?: string;
  className: string;
}) {
  return (
    <div className={cn(styles.part, className)} style={{ flexGrow: share }}>
      <strong>{`${share}%`}</strong>
      <ProviderMark provider={provider} />
      <span>{name}</span>
    </div>
  );
}

/** A balance split between three strategies, each part as large as its share. */
export function MixFigure() {
  return (
    <div className={cn(styles.figure, styles.mix)} aria-hidden="true">
      <MixPart share={50} provider="Hastra" className={styles.assets} />
      <div className={styles.lending}>
        <MixPart share={30} provider="Kamino" className={styles.kamino} />
        <MixPart share={20} provider="Jupiter" name="Jupiter Lend" className={styles.jupiter} />
      </div>
    </div>
  );
}

/** A partner's own products stacked up: savings on top, investments under it, room for the next. */
export async function ProductsFigure() {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);

  return (
    <div className={cn(styles.figure, styles.products)} aria-hidden="true">
      <div className={styles.next} />
      <div className={cn(styles.box, styles.investments)}>
        <b>{t("EarnLanding.benefits.products.investments")}</b>
      </div>
      <div className={cn(styles.box, styles.savings)}>
        <b>{t("EarnLanding.benefits.products.savings")}</b>
        <strong>{formatDollars(locale, 1240, 2)}</strong>
        <span>
          {t("EarnLanding.benefits.products.earned", {
            amount: `+${formatDollars(locale, 12.48, 2)}`,
          })}
        </span>
        <svg viewBox="0 0 244 148" aria-hidden="true">
          <linearGradient id="earn-savings">
            <stop stopColor="#0f0f13" stopOpacity="0" />
            <stop offset=".35" stopColor="#0f0f13" stopOpacity=".2" />
            <stop offset="1" stopColor="#a75aff" />
          </linearGradient>
          <path d="M1 131C94 128 165 98 228 50" stroke="url(#earn-savings)" />
          <circle cx="228" cy="50" r="7" fill="#9945ff26" />
          <circle cx="228" cy="50" r="3" fill="#a75aff" />
        </svg>
      </div>
    </div>
  );
}

/** A team's daily limit: a transfer under it goes through, one over it waits for an admin. */
export async function PolicyFigure() {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);

  return (
    <div className={cn(styles.figure, styles.policy)} aria-hidden="true">
      <svg
        viewBox="0 0 342 225"
        preserveAspectRatio="none"
        stroke="url(#earn-policy)"
        aria-hidden="true"
      >
        <linearGradient id="earn-policy" gradientUnits="userSpaceOnUse" x2="0" y1="48" y2="161">
          <stop stopColor="#0f0f13" stopOpacity=".14" />
          <stop offset=".25" stopColor="#a75aff" />
          <stop offset=".55" stopColor="#a75aff" />
          <stop offset="1" stopColor="#0f0f13" stopOpacity=".2" />
        </linearGradient>
        <path d="M171 48V80M155 95V106C155 142 82 124 82 161" />
        <path d="M187 95V106C187 142 260 124 260 161" strokeDasharray="6 5" />
      </svg>
      <b className={cn(styles.box, styles.team)}>{t("EarnLanding.benefits.policies.team")}</b>
      <span className={styles.limit}>
        {t("EarnLanding.benefits.policies.limit", { amount: formatDollars(locale, 250_000) })}
      </span>
      <div className={styles.box}>
        <span>{t("EarnLanding.benefits.policies.through")}</span>
        <b>{formatDollars(locale, 80_000)}</b>
      </div>
      <div className={styles.box}>
        <span>{t("EarnLanding.benefits.policies.approval")}</span>
        <b>{formatDollars(locale, 400_000)}</b>
      </div>
    </div>
  );
}
