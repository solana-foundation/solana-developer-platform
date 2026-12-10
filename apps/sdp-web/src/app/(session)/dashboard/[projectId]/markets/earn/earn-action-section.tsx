"use client";

import { cn } from "@sdp/ui/cn";
import { DetailList } from "@sdp/ui/detail-list";
import { SkeletonBlock } from "@sdp/ui/skeleton-block";
import { AnimatePresence, PresenceContext, usePresence } from "motion/react";
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { joinSkeletonPulse } from "@/lib/skeleton-pulse";
import { useStepFade } from "@/lib/use-step-fade";

/** A note's line length in the design: 32em, so a sentence never runs the page's width. */
const MEASURE = "max-w-[32em]";

/**
 * The design's inline action section (`move-panel`): a deposit or withdrawal drawn on the page it
 * acts on, never in a dialog. The title; the fields, with what they come to beside them from a
 * 42rem container (stacked under them below it); then whatever the step reports, the terms the
 * action agrees to, the actions and a closing note. Once the work is submitted, its outcome takes
 * the form's place over the actions, as the design's panel gives way to its progress, and fades
 * in.
 *
 * @param props.kind - What the section moves, for tests and tooling.
 * @param props.headingRef - The heading, which takes focus when the section opens.
 * @param props.fields - The left column: what the action takes.
 * @param props.summary - The right column's rows (`DetailRow`s), what the fields come to.
 * @param props.slot - Between the columns and the actions: status, route choices, errors.
 * @param props.terms - The line the action agrees to, right above its button.
 * @param props.actions - The buttons: the action first, then Cancel.
 * @param props.note - A closing line under the buttons.
 * @param props.outcome - The submitted work's outcome (`EarnSectionResult`), in the form's place.
 * @param props.framed - Rules above and below, where the section sits inside another block; a
 *   record page's section stands on its own.
 */
export function EarnActionSection({
  kind,
  title,
  headingRef,
  fields,
  summary,
  slot,
  terms,
  actions,
  note,
  outcome,
  framed = false,
}: {
  kind: "deposit" | "withdraw";
  title: string;
  headingRef?: Ref<HTMLHeadingElement>;
  fields: ReactNode;
  summary?: ReactNode;
  slot?: ReactNode;
  terms?: ReactNode;
  actions: ReactNode;
  note?: ReactNode;
  outcome?: ReactNode;
  framed?: boolean;
}) {
  const headingId = useId();
  const submitted = outcome !== undefined;
  const stepRef = useStepFade<HTMLDivElement>(submitted ? "outcome" : "form");
  return (
    <section
      aria-labelledby={headingId}
      className={cn("flex flex-col gap-6", framed && "border-y border-border-default py-6")}
      data-earn-action-section={kind}
    >
      <h3
        className="mb-2 break-words text-subheading font-medium text-primary outline-none"
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
      >
        {title}
      </h3>
      <div className="flex flex-col gap-6" ref={stepRef}>
        {submitted ? (
          outcome
        ) : (
          <>
            <div className="grid gap-6 @2xl:grid-cols-2 @2xl:gap-12">
              <div className="flex min-w-0 flex-col gap-6">{fields}</div>
              {summary ? (
                <DetailList className="flex min-w-0 flex-col self-start tabular-nums [&>div:first-child]:pt-0">
                  {summary}
                </DetailList>
              ) : null}
            </div>
            {slot}
            {terms ? (
              <div
                className={cn("-mb-2 text-meta text-pretty text-secondary", MEASURE)}
                data-earn-action-terms
              >
                {terms}
              </div>
            ) : null}
          </>
        )}
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
        {note && !submitted ? (
          <p className={cn("text-meta text-pretty text-secondary", MEASURE)}>{note}</p>
        ) : null}
      </div>
    </section>
  );
}

/**
 * The section's footprint while what opens it still reads (a link that names a position, before
 * the positions do), so the blocks under it never move when it lands.
 */
export function EarnActionSectionSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="flex flex-col gap-6"
      data-earn-action-section-skeleton
      ref={joinSkeletonPulse}
    >
      <SkeletonBlock className="mb-2 h-6 w-56 max-w-full" />
      <div className="grid gap-6 @2xl:grid-cols-2 @2xl:gap-12">
        <div className="flex flex-col gap-2">
          <SkeletonBlock className="h-4 w-20" />
          <SkeletonBlock className="h-10 w-full" />
          <SkeletonBlock className="h-4 w-40" />
        </div>
        <div className="flex flex-col gap-4">
          <SkeletonBlock className="h-4 w-full" />
          <SkeletonBlock className="h-4 w-full" />
          <SkeletonBlock className="h-4 w-2/3" />
        </div>
      </div>
      <SkeletonBlock className="h-[var(--button-height-sm)] w-32 rounded-[var(--button-radius-sm)]" />
    </div>
  );
}

/**
 * Focuses a section's heading as it opens (pass it as `headingRef`), and brings the heading into
 * view where the control that opened it sits further down the page, such as a request's Get
 * shares back, gliding there unless the viewer asks for reduced motion.
 *
 * @param heading - The section's heading, once mounted.
 */
export function focusEarnSectionHeading(heading: HTMLHeadingElement | null): void {
  if (heading === null) return;
  heading.focus({ preventScroll: true });
  // jsdom implements neither.
  if (typeof heading.scrollIntoView !== "function" || typeof window.matchMedia !== "function") {
    return;
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  heading.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
}

/** The design's slow reveal (`REVEAL_TRANSITION` in `@sdp/ui/motion`), for the Web Animations API. */
const REVEAL_TIMING = { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" } as const;

/**
 * A change of height this small follows the section at once: a hint line under a field, or a
 * disclosure inside the section easing open on its own, which a second easing would only drag.
 */
const FOLLOW_PX = 48;

/** Whether `element` animates: not under reduced motion, nor without the Web Animations API. */
function animates(element: HTMLElement): boolean {
  // The DOM types promise `animate`, but jsdom does not implement it.
  if (typeof element.animate !== "function") return false;
  return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Eases `frame` from one height to another, clipping its content only while it moves; a newer
 * easing takes over from the height on screen. `hold` keeps the last height once it ends, for a
 * frame about to leave the page.
 */
function easeHeight(
  frame: HTMLElement,
  running: RefObject<Animation | undefined>,
  from: number,
  to: number,
  { hold = false, done }: { hold?: boolean; done?: () => void } = {}
) {
  running.current?.cancel();
  running.current = undefined;
  if (from === to || !animates(frame)) {
    frame.style.overflow = "";
    done?.();
    return;
  }
  frame.style.overflow = "hidden";
  const animation = frame.animate([{ height: `${from}px` }, { height: `${to}px` }], {
    ...REVEAL_TIMING,
    fill: hold ? "forwards" : "none",
  });
  running.current = animation;
  animation.onfinish = () => {
    if (running.current === animation) {
      running.current = undefined;
      if (!hold) frame.style.overflow = "";
    }
    done?.();
  };
}

/**
 * An action section's place on the page it acts on. It opens from nothing on a press and closes
 * back to nothing, and between the two eases each change of the section's height (Review's terms
 * arriving, the form giving way to its outcome), so the blocks under it glide rather than jump.
 * One open on the page's first render, such as a link that opens it, starts at its height, so the
 * page never moves when it lands. Only the frame's height animates, off React's render path, and
 * at rest it takes its content's height with nothing clipped; reduced motion snaps. The space
 * that sets the section off goes inside it, so it opens and closes with the section.
 *
 * @param props.open - Whether the section shows.
 * @param props.className - The frame's own classes, such as a margin that takes back the gap its
 *   parent sets before every child.
 * @param props.children - The section, with the space above it that sets it off.
 */
export function EarnSectionReveal({
  open,
  className,
  children,
}: {
  open: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <EarnSectionFrame className={className} key="earn-section">
          {children}
        </EarnSectionFrame>
      ) : null}
    </AnimatePresence>
  );
}

function EarnSectionFrame({ className, children }: { className?: string; children: ReactNode }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const running = useRef<Animation | undefined>(undefined);
  // Once leaving, the frame only closes: a late change inside (a poll landing) must not take
  // over the exit, or the presence would never be told the section can go.
  const leaving = useRef(false);
  // AnimatePresence marks the children of its first render only, and only on that render.
  const presence = useContext(PresenceContext);
  const [appear] = useState(() => presence?.initial !== false);
  const [isPresent, safeToRemove] = usePresence();

  // The entrance, then each later change of the content's height. The observer reports after
  // layout and before paint, so an easing starts from the height last on screen.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const content = contentRef.current;
    if (frame === null || content === null) return;
    let shown = content.offsetHeight;
    if (appear) easeHeight(frame, running, 0, shown);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const next = content.offsetHeight;
      if (leaving.current || next === shown) return;
      const moving = running.current !== undefined;
      const from = moving ? frame.getBoundingClientRect().height : shown;
      shown = next;
      if (moving || Math.abs(next - from) >= FOLLOW_PX) easeHeight(frame, running, from, next);
    });
    observer.observe(content);
    return () => {
      observer.disconnect();
      running.current?.cancel();
    };
  }, [appear]);

  // The exit: back to nothing, held there until the presence lets the section go. Opened again
  // before it is gone, the section opens from wherever the close had reached.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const content = contentRef.current;
    if (isPresent) {
      if (!leaving.current || frame === null || content === null) return;
      leaving.current = false;
      easeHeight(frame, running, frame.getBoundingClientRect().height, content.offsetHeight);
      return;
    }
    leaving.current = true;
    // AnimatePresence starts counting this exit in its own layout effect, which runs after this
    // one, so an exit that ends at once (reduced motion, no Web Animations) reports a microtask
    // later; told sooner, it would ignore the report and keep the section on the page.
    const remove = () => queueMicrotask(() => safeToRemove?.());
    if (frame === null) {
      remove();
      return;
    }
    easeHeight(frame, running, frame.getBoundingClientRect().height, 0, {
      hold: true,
      done: remove,
    });
  }, [isPresent, safeToRemove]);

  return (
    <div className={className} data-earn-section-frame inert={!isPresent} ref={frameRef}>
      <div ref={contentRef}>{children}</div>
    </div>
  );
}
