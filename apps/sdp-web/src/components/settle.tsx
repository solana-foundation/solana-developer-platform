import type { CSSProperties, ReactNode } from "react";
import styles from "./settle.module.css";

const SETTLE_INDEX = "--settle-index";

function settleAt(index: number): CSSProperties {
  // SAFETY: CSSProperties has no entry for custom properties; settle.module.css reads this one.
  return { [SETTLE_INDEX]: index } as CSSProperties;
}

export function SettleWords({ text }: { text: string }) {
  let position = 0;
  const words = text.split(" ").map((word, index) => {
    const key = position;
    position += word.length + 1;
    return { key, index, word };
  });
  return (
    <>
      <span aria-hidden="true">
        {words.map(({ key, index, word }) => (
          <span key={key}>
            {index === 0 ? null : " "}
            <span className={styles.word} style={settleAt(index)}>
              {word}
            </span>
          </span>
        ))}
      </span>
      <span className="sr-only">{text}</span>
    </>
  );
}

export function SettleBlock({ index, children }: { index: number; children: ReactNode }) {
  return (
    <div className={styles.block} style={settleAt(index)}>
      {children}
    </div>
  );
}
