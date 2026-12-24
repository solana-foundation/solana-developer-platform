"use client";

import { useInView } from "motion/react";
import { type CSSProperties, type ReactNode, useRef, useState } from "react";
import page from "@/components/earn-landing/earn-landing.module.css";
import { useLocale, usePublicTranslations } from "@/i18n/provider";
import { formatCompactDollars, formatDollars, formatPercent } from "@/lib/number-format";
import { EXAMPLE_BALANCE, mixRate, yearlyYield } from "./example-yield";
import styles from "./sources.module.css";

const SHARE_STEP = 5;
const FIRST_SHARE = 40;

/** How far into the year each column stands, after today's. */
const MONTHS = [3, 6, 12] as const;

/** The tallest a column gets: a whole year with everything in lending. */
const MOST = yearlyYield(0);

/**
 * An example balance split between tokenized assets and lending: the slider sets the mix, and the
 * year's yield, its columns and the strategies under them (`children`, dimmed by `--mix`) follow.
 */
export function YieldMix({ title, children }: { title: ReactNode; children: ReactNode }) {
  const t = usePublicTranslations();
  const locale = useLocale();
  const [share, setShare] = useState(FIRST_SHARE);
  const columns = useRef<HTMLDivElement>(null);
  const shown = useInView(columns, { once: true, amount: 0.35 });

  const dollars = (amount: number) => formatDollars(locale, amount);
  const percent = (value: number) => formatPercent(locale, value, Number.isInteger(value) ? 0 : 1);
  const balance = formatCompactDollars(locale, EXAMPLE_BALANCE, 2);
  const mix = { tokenizedAssets: percent(share), lending: percent(100 - share) };
  const year = yearlyYield(share);
  const rate = percent(mixRate(share));

  return (
    // SAFETY: CSSProperties has no entry for custom properties; the module CSS reads --mix.
    <div style={{ "--mix": share / 100 } as CSSProperties}>
      <div className={styles.head}>
        {title}
        <div className={styles.year}>
          <b>{`+${dollars(year)}`}</b>
          <span className={styles.label}>
            {t("EarnLanding.sources.year", { balance })}{" "}
            <i>{share === 0 ? t("EarnLanding.sources.rateUpTo", { rate }) : `~${rate}`}</i>
          </span>
        </div>
      </div>
      <div className={styles.mix}>
        <div className={styles.halves}>
          <div>
            <span className={styles.label}>{t("EarnLanding.sources.mix.tokenizedAssets")}</span>
            <p>
              <b className={page.itemTitle}>{mix.tokenizedAssets}</b>
              <span className={page.text}>{dollars((EXAMPLE_BALANCE * share) / 100)}</span>
            </p>
          </div>
          <div className={styles.right}>
            <span className={styles.label}>{t("EarnLanding.sources.mix.lending")}</span>
            <p>
              <b className={page.itemTitle}>{mix.lending}</b>
              <span className={page.text}>{dollars((EXAMPLE_BALANCE * (100 - share)) / 100)}</span>
            </p>
          </div>
        </div>
        <input
          className={styles.slider}
          type="range"
          min={0}
          max={100}
          step={SHARE_STEP}
          value={share}
          onChange={(event) => setShare(event.target.valueAsNumber)}
          aria-label={t("EarnLanding.sources.mix.label")}
          aria-valuetext={t("EarnLanding.sources.mix.value", { ...mix, year: dollars(year) })}
        />
      </div>
      <div ref={columns} className={styles.columns} data-shown={shown} aria-hidden="true">
        <Column label={t("EarnLanding.sources.columns.today")} height={0} className={styles.today}>
          {t("EarnLanding.sources.columns.idle", { balance })}
        </Column>
        {MONTHS.map((months) => {
          const earned = (year * months) / 12;
          return (
            <Column
              key={months}
              label={t("EarnLanding.sources.columns.month", { months })}
              height={earned / MOST}
              className={months === 12 ? styles.last : undefined}
            >
              {`+${dollars(earned)}`}
            </Column>
          );
        })}
      </div>
      <p className={styles.note}>{t("EarnLanding.sources.note")}</p>
      {children}
    </div>
  );
}

function Column({
  label,
  height,
  className,
  children,
}: {
  label: string;
  /** From 0, a column that only holds its figure, to 1, as tall as they get. */
  height: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    // SAFETY: CSSProperties has no entry for custom properties; the module CSS reads --height.
    <div className={className} style={{ "--height": height } as CSSProperties}>
      <span>{label}</span>
      <p>
        <b>{children}</b>
      </p>
    </div>
  );
}
