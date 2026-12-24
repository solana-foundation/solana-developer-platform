import { cn } from "@sdp/ui/cn";
import Image from "next/image";
import { STRATEGIES, type Strategy } from "@/components/earn-landing/strategies";
import { getTranslations } from "@/i18n/server";
import styles from "./figures.module.css";

/*
 * The five drawings of the benefits' grid: examples of the product, hidden from assistive tech,
 * which has the words over them. Names and amounts are the example's own.
 */

type Provider = Strategy["provider"];

const MARKS: Partial<Record<Provider, string>> = {
  Jupiter: "/earn-landing/providers/jupiter.png",
  Kamino: "/earn-landing/providers/kamino.png",
};

/** A provider's mark, or its letter where it has no small one. */
function ProviderMark({ provider }: { provider: Provider }) {
  const mark = MARKS[provider];
  return mark ? (
    <Image className={styles.mark} src={mark} alt="" width={28} height={28} unoptimized />
  ) : (
    <span className={cn(styles.mark, styles.letter)}>{provider.charAt(0)}</span>
  );
}

const EXIT_TIMES = ["instant", "nextDay", "twoDays"] as const;

/** Each strategy's way out: what can leave at once, and when the rest, or all of it, can. */
const EXITS = [
  { ...STRATEGIES.jupiterUsdt, instant: "$4.2M", later: null },
  { ...STRATEGIES.steakhouseUsdg, instant: "$250K", later: { at: "twoDays", amount: "rest" } },
  { ...STRATEGIES.primeOusd, instant: null, later: { at: "nextDay", amount: "full" } },
] as const;

/** How fast three strategies pay out: a line from each one to the day its money is out. */
export async function ExitFigure() {
  const t = await getTranslations();

  return (
    <div className={cn(styles.figure, styles.exits)} aria-hidden="true">
      <div className={styles.times}>
        {EXIT_TIMES.map((time) => (
          <span key={time}>{t(`EarnLanding.benefits.exit.times.${time}`)}</span>
        ))}
      </div>
      <ul>
        {EXITS.map(({ name, provider, instant, later }) => (
          <li key={name}>
            <b>
              <ProviderMark provider={provider} />
              {name}
            </b>
            <div
              className={styles.track}
              data-instant={instant !== null}
              data-out={later?.at ?? "instant"}
            >
              {instant ? (
                <span className={styles.now}>
                  {t("EarnLanding.benefits.exit.upTo", { amount: instant })}
                </span>
              ) : null}
              {later ? (
                <span className={styles.later}>
                  {t(`EarnLanding.benefits.exit.${later.amount}`)}
                </span>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const CUSTOMERS = [
  { number: "1", balance: "$4,120.00" },
  { number: "2", balance: "$1,805.50" },
  { number: "3", balance: "$9,671.00" },
] as const;

/** One treasury wallet at the left, every customer's at the right, SDP between them. */
export async function WalletsFigure() {
  const t = await getTranslations();

  return (
    <div className={cn(styles.figure, styles.wallets)} aria-hidden="true">
      <div className={cn(styles.box, styles.treasury)}>
        <span>{t("EarnLanding.benefits.wallets.treasury")}</span>
        <b>{"$2,750,000"}</b>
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
        {CUSTOMERS.map(({ number, balance }) => (
          <div key={number} className={styles.box}>
            <span>{t("EarnLanding.benefits.wallets.customer", { number })}</span>
            <b>{balance}</b>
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
  provider: Provider;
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
  const t = await getTranslations();

  return (
    <div className={cn(styles.figure, styles.products)} aria-hidden="true">
      <div className={styles.next} />
      <div className={cn(styles.box, styles.investments)}>
        <b>{t("EarnLanding.benefits.products.investments")}</b>
      </div>
      <div className={cn(styles.box, styles.savings)}>
        <b>{t("EarnLanding.benefits.products.savings")}</b>
        <strong>{"$1,240.00"}</strong>
        <span>{t("EarnLanding.benefits.products.earned", { amount: "+$12.48" })}</span>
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
  const t = await getTranslations();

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
        {t("EarnLanding.benefits.policies.limit", { amount: "$250,000" })}
      </span>
      <div className={styles.box}>
        <span>{t("EarnLanding.benefits.policies.through")}</span>
        <b>{"$80,000"}</b>
      </div>
      <div className={styles.box}>
        <span>{t("EarnLanding.benefits.policies.approval")}</span>
        <b>{"$400,000"}</b>
      </div>
    </div>
  );
}
