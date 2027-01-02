import { cn } from "@sdp/ui/cn";
import type { ReactNode } from "react";
import { STRATEGIES } from "@/components/earn-landing/strategies";
import { getRequestLocale, getTranslations } from "@/i18n/server";
import { formatDollars, formatNumber } from "@/lib/number-format";
import styles from "./deposit-screens.module.css";

/** The example the five screens follow: this much USDC into the first of three strategies. */
const DEPOSIT = 250;
const CHOICES = [
  { name: STRATEGIES.steakhouseUsdc.name, runBy: "Steakhouse" },
  { name: STRATEGIES.jupiterUsdc.name, runBy: "Jupiter" },
  { name: STRATEGIES.hastraPrime.name, runBy: "Hastra" },
] as const;
const [PICKED, OTHER] = CHOICES;

const CHECKS = ["strategy", "policy", "deposit"] as const;

const DEPOSITS = [
  { id: "now", strategy: PICKED.name, amount: DEPOSIT },
  { id: "earlier", strategy: PICKED.name, amount: 500 },
  { id: "first", strategy: OTHER.name, amount: 640 },
] as const;

const TABS = ["strategies", "activity", "customers", "embed"] as const;

/** One small screen of the walk-through: a picture, so assistive tech hears its one label. */
function Screen({
  label,
  title,
  className,
  children,
}: {
  label: string;
  title: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn(styles.screen, className)} role="img" aria-label={label}>
      <b className={styles.title}>{title}</b>
      {children}
    </div>
  );
}

/** The customer picks a strategy in the partner's app. */
export async function AppScreen() {
  const t = await getTranslations();

  return (
    <Screen
      label={t("EarnLanding.deposit.screens.app.label")}
      title={t("EarnLanding.deposit.screens.app.title")}
    >
      <span className={styles.hint}>{t("EarnLanding.deposit.screens.app.hint")}</span>
      <div className={cn(styles.rows, styles.options)}>
        {CHOICES.map(({ name, runBy }) => (
          <div key={name}>
            <i data-on={name === PICKED.name} />
            <div>
              <b>{name}</b>
              <span>{t("EarnLanding.deposit.screens.app.provider", { provider: runBy })}</span>
            </div>
          </div>
        ))}
      </div>
      <em className={styles.button}>{t("EarnLanding.deposit.screens.app.action")}</em>
    </Screen>
  );
}

function CheckMark({ done }: { done: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      {done ? (
        <path d="m9 12 2 2 4-4" />
      ) : (
        <circle className={styles.waiting} cx="12" cy="12" r="4" />
      )}
    </svg>
  );
}

/** Solana Earn checks the deposit and builds it, up to the signature. */
export async function PrepareScreen() {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);
  const amount = formatNumber(locale, DEPOSIT, 2);

  return (
    <Screen
      label={t("EarnLanding.deposit.screens.prepare.label", { amount })}
      title={t("EarnLanding.deposit.screens.prepare.title")}
    >
      <span className={styles.hint}>
        {t("EarnLanding.deposit.screens.prepare.hint", { amount })}
      </span>
      <div className={cn(styles.rows, styles.checks)}>
        {CHECKS.map((check) => (
          <div key={check}>
            <CheckMark done />
            <b>{t(`EarnLanding.deposit.screens.prepare.checks.${check}.label`)}</b>
            <span>
              {t(`EarnLanding.deposit.screens.prepare.checks.${check}.value`, {
                strategy: PICKED.name,
              })}
            </span>
          </div>
        ))}
        <div data-now>
          <CheckMark done={false} />
          <b>{t("EarnLanding.deposit.screens.prepare.checks.signature.label")}</b>
          <span>{t("EarnLanding.deposit.screens.prepare.checks.signature.value")}</span>
        </div>
      </div>
    </Screen>
  );
}

function Coin() {
  return <i className={styles.coin}>{"$"}</i>;
}

/** The customer approves it in their own wallet. */
export async function WalletScreen() {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);
  const amount = formatNumber(locale, DEPOSIT, 2);

  return (
    <Screen
      label={t("EarnLanding.deposit.screens.wallet.label", { amount, strategy: PICKED.name })}
      title={t("EarnLanding.deposit.screens.wallet.title")}
    >
      <div className={styles.request}>
        <span>{t("EarnLanding.deposit.screens.wallet.action")}</span>
        <b className={styles.amount}>
          <Coin />
          {t("EarnLanding.deposit.screens.wallet.amount", { amount })}
        </b>
        <dl>
          <div>
            <dt>{t("EarnLanding.deposit.screens.wallet.into")}</dt>
            <dd>{PICKED.name}</dd>
          </div>
          <div>
            <dt>{t("EarnLanding.deposit.screens.wallet.requestedBy")}</dt>
            <dd>{t("EarnLanding.deposit.screens.app.title")}</dd>
          </div>
        </dl>
        <em className={styles.button}>{t("EarnLanding.deposit.screens.wallet.approve")}</em>
      </div>
    </Screen>
  );
}

/** The deposit has settled, at the top of the activity. */
export async function ActivityScreen() {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);

  return (
    <Screen
      label={t("EarnLanding.deposit.screens.activity.label", {
        amount: formatNumber(locale, DEPOSIT, 2),
        strategy: PICKED.name,
      })}
      title={t("EarnLanding.deposit.screens.activity.title")}
    >
      <div className={cn(styles.rows, styles.activity)}>
        {DEPOSITS.map(({ id, strategy, amount }) => (
          <div key={id}>
            <Coin />
            <div>
              <b>{strategy}</b>
              <span>{t(`EarnLanding.deposit.screens.activity.deposits.${id}`)}</span>
            </div>
            <em>{formatDollars(locale, amount, 2)}</em>
          </div>
        ))}
      </div>
    </Screen>
  );
}

/** Every customer's position in one place, and the network fees of a month, as the product has them. */
export async function CustomersScreen() {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);
  const totals = [
    { id: "wallets", value: formatNumber(locale, 300) },
    { id: "positions", value: formatNumber(locale, 303) },
    { id: "held", value: formatDollars(locale, 96_184.37, 2) },
    { id: "fees", value: `${formatNumber(locale, 0.0048, 4)} SOL` },
  ] as const;

  return (
    <Screen
      className={styles.customers}
      label={t("EarnLanding.deposit.screens.customers.label")}
      title={t("EarnLanding.console.title")}
    >
      <div className={styles.tabs}>
        {TABS.map((tab) => (
          <span key={tab} data-on={tab === "customers"}>
            {t(`EarnLanding.console.tabs.${tab}`)}
          </span>
        ))}
      </div>
      <dl className={styles.totals}>
        {totals.map(({ id, value }) => (
          <div key={id}>
            <dt>{t(`EarnLanding.deposit.screens.customers.totals.${id}`)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </Screen>
  );
}
