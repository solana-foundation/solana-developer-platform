"use client";

import { cn } from "@sdp/ui/cn";
import { useInView, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import page from "@/components/earn-landing/earn-landing.module.css";
import { usePublicTranslations } from "@/i18n/provider";
import styles from "./integration.module.css";

const ENVIRONMENTS = ["sandbox", "production"] as const;
type Environment = (typeof ENVIRONMENTS)[number];

/** What an integration keeps when it goes live, and what it swaps. */
const SAME_PARTS = ["routes", "flows", "data"] as const;
const SWAPPED_PARTS = ["key", "network", "balances"] as const;

/** How long the card shows the sandbox before it goes live on its own. */
const GO_LIVE_MS = 1800;

/** One of two values, the other waiting out of sight in the same place. */
function Swap({
  current,
  render,
  className,
}: {
  current: Environment;
  render: (environment: Environment) => ReactNode;
  className: string;
}) {
  return (
    <div className={cn(styles.swap, className)}>
      {ENVIRONMENTS.map((environment) => (
        <div key={environment} data-current={environment === current}>
          {render(environment)}
        </div>
      ))}
    </div>
  );
}

/**
 * An integration in the sandbox and in production: the switch flips the parts that change and the
 * words beside them. It goes live once by itself after the card is on screen, unless the reader
 * switched first or asked for less motion.
 */
export function EnvironmentCard({ title }: { title: ReactNode }) {
  const t = usePublicTranslations();
  const card = useRef<HTMLElement>(null);
  const onScreen = useInView(card, { once: true, amount: 0.6 });
  const reducedMotion = useReducedMotion();
  const [current, setCurrent] = useState<Environment>("sandbox");
  const [picked, setPicked] = useState(false);

  useEffect(() => {
    if (!onScreen || picked || reducedMotion) return;
    const timer = window.setTimeout(() => setCurrent("production"), GO_LIVE_MS);
    return () => window.clearTimeout(timer);
  }, [onScreen, picked, reducedMotion]);

  return (
    <>
      <div className={styles.head}>
        {title}
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own box. */}
        <div
          className={styles.switch}
          role="group"
          aria-label={t("EarnLanding.integration.environment")}
        >
          {ENVIRONMENTS.map((environment) => (
            <button
              key={environment}
              type="button"
              aria-pressed={environment === current}
              onClick={() => {
                setPicked(true);
                setCurrent(environment);
              }}
            >
              {t(`EarnLanding.integration.${environment}.name`)}
            </button>
          ))}
        </div>
      </div>
      <article ref={card} className={cn(page.card, styles.card)} data-environment={current}>
        <div className={page.cardVisual}>
          <div className={page.panel}>
            <p className={styles.name}>{t("EarnLanding.integration.parts.title")}</p>
            <div className={styles.columns}>
              <span>{t("EarnLanding.integration.parts.part")}</span>
              <Swap
                className={styles.value}
                current={current}
                render={(environment) => t(`EarnLanding.integration.${environment}.column`)}
              />
            </div>
            <dl>
              {SAME_PARTS.map((part) => (
                <div key={part} className={page.panelRow}>
                  <dt>{t(`EarnLanding.integration.parts.${part}`)}</dt>
                  <dd className={styles.same}>{t("EarnLanding.integration.parts.same")}</dd>
                </div>
              ))}
              {SWAPPED_PARTS.map((part) => (
                <div key={part} className={page.panelRow}>
                  <dt>{t(`EarnLanding.integration.parts.${part}`)}</dt>
                  <dd>
                    <Swap
                      className={cn(styles.value, styles.chip)}
                      current={current}
                      render={(environment) => t(`EarnLanding.integration.${environment}.${part}`)}
                    />
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
        <Swap
          className={page.cardText}
          current={current}
          render={(environment) => (
            <>
              <h3 className={page.itemTitle}>
                {t(`EarnLanding.integration.${environment}.title`)}
              </h3>
              <p className={page.text}>{t(`EarnLanding.integration.${environment}.body`)}</p>
            </>
          )}
        />
      </article>
    </>
  );
}
