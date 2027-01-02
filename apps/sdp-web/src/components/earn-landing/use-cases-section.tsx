import { cn } from "@sdp/ui/cn";
import shared from "@/components/homepage/homepage.module.css";
import { externalLinkProps, type SignupLink } from "@/components/homepage/homepage-links";
import { getRequestLocale, getTranslations } from "@/i18n/server";
import { formatDollars, formatNumber } from "@/lib/number-format";
import page from "./earn-landing.module.css";
import { SectionTitle } from "./section-title";
import { STRATEGIES } from "./strategies";
import {
  ActivityScreen,
  AppScreen,
  CustomersScreen,
  PrepareScreen,
  WalletScreen,
} from "./use-cases/deposit-screens";
import { DepositSteps } from "./use-cases/deposit-steps";
import styles from "./use-cases/use-cases.module.css";

/** The two ways in, each with an example of what it has earned, in US dollars. */
const USE_CASES = [
  {
    id: "treasury",
    copy: "treasury",
    total: 38_240,
    rows: [
      { name: STRATEGIES.hastraPrime.name, earned: 9420 },
      { name: STRATEGIES.steakhouseUsdc.name, earned: 21_610 },
      { name: STRATEGIES.jupiterUsdc.name, earned: 7210 },
    ],
  },
  {
    id: "embedded-yield",
    copy: "embeddedYield",
    total: 312_460,
    rows: [
      { name: "7xKX…9fGa", earned: 41.2 },
      { name: "Bq3M…t7Pw", earned: 18.05 },
      { name: "F2nA…kQ8d", earned: 96.71 },
    ],
  },
] as const;

/** How many customers earned the second one's total. */
const CUSTOMERS = 1284;

/** A deposit from the customer's choice to the position it opens, and the screen each step is on. */
const DEPOSIT_STEPS = [
  { id: "choose", Screen: AppScreen },
  { id: "prepare", Screen: PrepareScreen },
  { id: "sign", Screen: WalletScreen },
  { id: "submit", Screen: ActivityScreen },
  { id: "track", Screen: CustomersScreen },
] as const;

/** The two ways to use Solana Earn, and how a deposit runs from the app to the position. */
export async function UseCasesSection({ sandbox }: { sandbox: SignupLink }) {
  const [t, locale] = await Promise.all([getTranslations(), getRequestLocale()]);
  const customers = formatNumber(locale, CUSTOMERS);
  const gain = (amount: number) =>
    `+${formatDollars(locale, amount, Number.isInteger(amount) ? 0 : 2)}`;

  return (
    <section id="use-cases" data-ground="paper" className={styles.section}>
      <div className={shared.wrap}>
        <SectionTitle>{t("EarnLanding.useCases.title")}</SectionTitle>
        <div className={styles.cards}>
          {USE_CASES.map(({ id, copy, total, rows }) => (
            <article key={id} id={id} className={cn(page.card, styles.card)}>
              <div className={page.cardVisual}>
                <div className={page.panel} aria-hidden="true">
                  <div className={styles.total}>
                    <span>{t(`EarnLanding.useCases.${copy}.earned`, { customers })}</span>
                    <b>{gain(total)}</b>
                  </div>
                  {rows.map(({ name, earned }) => (
                    <div key={name} className={page.panelRow}>
                      <b>{name}</b>
                      <span>{gain(earned)}</span>
                    </div>
                  ))}
                </div>
              </div>
              <div className={page.cardText}>
                <h3 className={page.itemTitle}>{t(`EarnLanding.useCases.${copy}.title`)}</h3>
                <p className={page.text}>{t(`EarnLanding.useCases.${copy}.body`)}</p>
                <a
                  className={cn(page.text, styles.link)}
                  href={sandbox.href}
                  {...externalLinkProps(sandbox.external)}
                >
                  {sandbox.kind === "waitlist"
                    ? sandbox.label
                    : t(`EarnLanding.useCases.${copy}.link`)}
                </a>
              </div>
            </article>
          ))}
        </div>
        <DepositSteps
          title={t("EarnLanding.deposit.title")}
          steps={DEPOSIT_STEPS.map(({ id, Screen }) => ({
            id,
            lead: t(`EarnLanding.deposit.steps.${id}.lead`),
            rest: t(`EarnLanding.deposit.steps.${id}.rest`),
            caption: t(`EarnLanding.deposit.steps.${id}.caption`),
            screen: <Screen />,
          }))}
        />
      </div>
    </section>
  );
}
