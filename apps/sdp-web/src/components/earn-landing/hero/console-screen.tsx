import { getTranslations } from "@/i18n/server";
import styles from "./console-screen.module.css";

/** The example's open positions, largest first; the shares are of the whole and add up to 100. */
const POSITIONS = [
  {
    name: "Steakhouse USDG High Yield",
    color: "#9945ff",
    amount: "$3,319.78",
    share: 49.7,
    wallets: [
      { wallet: "operations", amount: "$804.12" },
      { wallet: "treasury", amount: "$2,013.35" },
      { wallet: "payouts", amount: "$502.31" },
    ],
  },
  {
    name: "WisdomTree WTGXX",
    color: "#c287ff",
    amount: "$1,845.99",
    share: 27.7,
    wallets: [
      { wallet: "treasury", amount: "$642.07" },
      { wallet: "payouts", amount: "$1,203.92" },
    ],
  },
  { name: "Jupiter Lend USDT", color: "#e8ccff", amount: "$1,509.60", share: 22.6, wallets: [] },
] as const;

const STRATEGIES = [
  {
    name: "Jupiter Lend USDT",
    provider: "Jupiter",
    kind: "lending",
    position: "1,509.60",
    usAccess: "excluded",
  },
  {
    name: "Steakhouse USDG High Yield",
    provider: "Kamino",
    kind: "lending",
    position: "3,319.78",
    usAccess: "excluded",
  },
  {
    name: "WisdomTree WTGXX",
    provider: "WisdomTree",
    kind: "tokenizedAssets",
    position: "1,845.99",
    usAccess: "notReviewed",
  },
] as const;

const TOTAL = "$6,675.37";

/** A radius whose circle is 100 long, so a share is its own arc length. */
const RING_RADIUS = 15.9155;
/** The dash offset that starts the ring at its top, a quarter turn back. */
const RING_TOP = 25;
const RING_GAP = 0.6;

/** Each position's arc, one after another from the top of the ring. */
function ringArcs() {
  let offset = RING_TOP;
  return POSITIONS.map(({ name, color, share }) => {
    const length = share - RING_GAP;
    const arc = { name, color, dashes: `${length} ${100 - length}`, offset };
    offset -= share;
    return arc;
  });
}

/**
 * The product's Earn screen on its Strategies tab, with three positions open. An example drawn for
 * the hero, which hides it from screen readers.
 */
export async function ConsoleScreen() {
  const t = await getTranslations();

  return (
    <div className={styles.console}>
      <b className={styles.name}>{t("EarnLanding.console.title")}</b>
      <div className={styles.tabs}>
        <span className={styles.tabOn}>{t("EarnLanding.console.tabs.strategies")}</span>
        <span>{t("EarnLanding.console.tabs.activity")}</span>
        <span>{t("EarnLanding.console.tabs.customers")}</span>
        <span>{t("EarnLanding.console.tabs.embed")}</span>
        <span className={styles.updated}>{t("EarnLanding.console.updated")}</span>
      </div>
      <div className={styles.totals}>
        <div>
          <span>{t("EarnLanding.console.totals.positions")}</span>
          <b>{TOTAL}</b>
        </div>
        <div>
          <span>{t("EarnLanding.console.totals.earned")}</span>
          <b>{"$35.37"}</b>
        </div>
        <div>
          <span>{t("EarnLanding.console.totals.available")}</span>
          <b>{"$7,260.34"}</b>
        </div>
      </div>

      <div className={styles.heading}>
        <b>{t("EarnLanding.console.positions.title")}</b>
        <div className={styles.views}>
          <span>{t("EarnLanding.console.positions.list")}</span>
          <span className={styles.viewOn}>{t("EarnLanding.console.positions.breakdown")}</span>
        </div>
      </div>
      <div className={styles.positions}>
        <div className={styles.ring}>
          <svg viewBox="0 0 42 42" aria-hidden="true">
            {ringArcs().map((arc) => (
              <circle
                key={arc.name}
                cx="21"
                cy="21"
                r={RING_RADIUS}
                stroke={arc.color}
                strokeDasharray={arc.dashes}
                strokeDashoffset={arc.offset}
              />
            ))}
          </svg>
          <b>{TOTAL}</b>
        </div>
        <ul>
          {POSITIONS.map((position) => (
            <li key={position.name}>
              <div className={styles.position}>
                <i style={{ background: position.color }} />
                <b>{position.name}</b>
                <span>{position.amount}</span>
                <span>{`${position.share}%`}</span>
              </div>
              {position.wallets.length > 0 ? (
                <dl className={styles.wallets}>
                  {position.wallets.map(({ wallet, amount }) => (
                    <div key={wallet}>
                      <dt>{t(`EarnLanding.console.wallets.${wallet}`)}</dt>
                      <dd>{amount}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </li>
          ))}
        </ul>
      </div>

      <div className={styles.heading}>
        <b>{t("EarnLanding.console.strategies.title")}</b>
      </div>
      <div className={styles.tools}>
        <span className={styles.filter}>{t("EarnLanding.console.strategies.filter")}</span>
        <span className={styles.sort}>{t("EarnLanding.console.strategies.sort")}</span>
        <span className={styles.search}>{t("EarnLanding.console.strategies.search")}</span>
      </div>
      <table className={styles.strategies}>
        <thead>
          <tr>
            <th>{t("EarnLanding.console.strategies.columns.strategy")}</th>
            <th>{t("EarnLanding.console.strategies.columns.position")}</th>
            <th>{t("EarnLanding.console.strategies.columns.tvl")}</th>
            <th>{t("EarnLanding.console.strategies.columns.liquidity")}</th>
            <th>{t("EarnLanding.console.strategies.columns.usAccess")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {STRATEGIES.map((strategy) => (
            <tr key={strategy.name}>
              <td>
                <b>{strategy.name}</b>
                <small>{`${strategy.provider} · ${t(`EarnLanding.kinds.${strategy.kind}`)}`}</small>
              </td>
              <td>{strategy.position}</td>
              <td>{"–"}</td>
              <td>{"–"}</td>
              <td>{t(`EarnLanding.console.strategies.usAccess.${strategy.usAccess}`)}</td>
              <td>
                <span className={styles.deposit}>
                  {t("EarnLanding.console.strategies.deposit")}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
