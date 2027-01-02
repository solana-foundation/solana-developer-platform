import { cn } from "@sdp/ui/cn";
import { FormHeadline } from "@/components/homepage/form-headline";
import shared from "@/components/homepage/homepage.module.css";
import type { SignupLink } from "@/components/homepage/homepage-links";
import { Rise } from "@/components/homepage/rise";
import type { CloseLook } from "./close-light";
import { LoopGate } from "./loop-gate";
import styles from "./start.module.css";
import { StartDoor } from "./start-door";
import { StartLight } from "./start-light";

/**
 * The section a public page closes on: the last headline with one phrase in a glass pill, the
 * Solana mark in light, and one door across the page.
 */
export function Close({
  look,
  title,
  sub,
  door,
  doorNote,
}: {
  /** The page it closes, which sets its size and its light. */
  look: CloseLook;
  title: { before: string; highlight: string; after: string };
  sub: string;
  door: SignupLink;
  doorNote?: string;
}) {
  const earn = look === "earn";
  return (
    <LoopGate
      id="start"
      data-ground="night"
      className={cn(shared.night, styles.section, earn && styles.earn)}
    >
      <StartLight look={look} />
      <div className={cn(shared.wrap, styles.inner)}>
        <Rise index={0} className={styles.text} data-light-clearing>
          <FormHeadline
            as="h2"
            className={styles.title}
            motion={earn ? "bloom" : "outline"}
            parts={[title.before, { text: title.highlight, className: styles.pill }, title.after]}
          />
          <p className={styles.sub}>{sub}</p>
        </Rise>
        <Rise index={1} className={styles.doorRise}>
          <StartDoor signup={door} note={doorNote} />
        </Rise>
      </div>
    </LoopGate>
  );
}
