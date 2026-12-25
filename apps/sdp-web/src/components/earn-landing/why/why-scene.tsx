"use client";

import { cn } from "@sdp/ui/cn";
import Image from "next/image";
import { type CSSProperties, useRef } from "react";
import page from "@/components/earn-landing/earn-landing.module.css";
import type { Coin } from "@/components/earn-landing/strategies";
import { useTurns } from "@/components/earn-landing/use-turns";
import { usePublicTranslations } from "@/i18n/provider";
import { useActive } from "@/lib/use-scene-active";
import { FlowLines } from "./flow-lines";
import styles from "./why.module.css";

/** Four of the stablecoins, each with its mark if it has one. */
const DRAWN_COINS: readonly { name: Coin; src: string | null }[] = [
  { name: "USDC", src: "/token-logos/usdc.svg" },
  { name: "USDT", src: "/token-logos/usdt.svg" },
  { name: "PYUSD", src: "/token-logos/pyusd.svg" },
  { name: "OUSD", src: null },
];

const MARKETS = ["tokenizedAssets", "lending", "vaults", "custom"] as const;

/** What each reason lights up in the drawing, in reading order. */
const REASONS = ["coins", "hub", "markets"] as const;

const TURN_MS = 5000;

/** The middles of four even boxes across the drawing, and of one across all of it. */
const FOUR_ACROSS = [0.125, 0.375, 0.625, 0.875];
const ONE_ACROSS = [0.5];

/** The dots run as one wave: the second half leaves as the first arrives. */
const SECOND_HALF_MS = 1700;

/**
 * Three reasons beside one drawing: coins run into Solana Earn and on to the markets. The reasons
 * take turns, each lighting its part, until the reader points at one or clicks it.
 *
 * @param props.coins - The stablecoins' names in a row, as a reason has them.
 * @param props.providers - The providers' names in a row, the same way.
 */
export function WhyScene({ coins, providers }: { coins: string; providers: string }) {
  const t = usePublicTranslations();
  const drawing = useRef<HTMLDivElement>(null);
  const running = useActive(drawing);
  const { current, playing, pick } = useTurns(drawing, {
    count: REASONS.length,
    turnMs: TURN_MS,
    threshold: 0.4,
  });

  return (
    <div className={styles.row}>
      <div ref={drawing} className={styles.drawing} data-lit={REASONS[current]}>
        <ul className={styles.coins}>
          {DRAWN_COINS.map(({ name, src }) => (
            <li key={name}>
              {src ? (
                <Image src={src} alt="" width={24} height={24} unoptimized />
              ) : (
                <i aria-hidden="true">{name.charAt(0)}</i>
              )}
              <b>{name}</b>
            </li>
          ))}
        </ul>
        <FlowLines
          className={styles.toHub}
          boxes={FOUR_ACROSS}
          into="hub"
          startMs={0}
          running={running}
        />
        <div className={styles.hub}>
          <b className={page.itemTitle}>{t("EarnLanding.why.hub.title")}</b>
          <span>{t("EarnLanding.why.hub.body")}</span>
        </div>
        <FlowLines
          className={styles.toMarkets}
          boxes={FOUR_ACROSS}
          into="boxes"
          startMs={SECOND_HALF_MS}
          running={running}
        />
        <FlowLines
          className={styles.toMarketsColumn}
          boxes={ONE_ACROSS}
          into="boxes"
          startMs={SECOND_HALF_MS}
          running={running}
        />
        <ul className={styles.markets}>
          {MARKETS.map((market) => (
            <li key={market}>
              <b>{t(`EarnLanding.why.markets.${market}`)}</b>
            </li>
          ))}
        </ul>
      </div>
      <ol
        className={cn(page.turns, styles.reasons)}
        data-playing={playing}
        // SAFETY: CSSProperties has no entry for custom properties; --turn times the filling line.
        style={{ "--turn": `${TURN_MS}ms` } as CSSProperties}
      >
        {REASONS.map((reason, index) => (
          <li key={reason}>
            <button
              type="button"
              aria-current={index === current || undefined}
              onClick={() => pick(index)}
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") pick(index);
              }}
            >
              <b className={page.itemTitle}>{t(`EarnLanding.why.reasons.${reason}.title`)}</b>
              <span className={page.text}>
                {t(`EarnLanding.why.reasons.${reason}.body`, { coins, providers })}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
