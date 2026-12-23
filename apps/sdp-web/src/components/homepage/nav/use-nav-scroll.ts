"use client";

import { type RefObject, useEffect, useState } from "react";
import { ANCHOR_OFFSET, NAV_HEIGHT } from "@/components/homepage/layout";
import { NAV_GROUP_IDS, type NavGround, type NavGroupId } from "./nav-types";

/** The section under this share of the viewport's height decides the bar's ground. */
const GROUND_LINE = 0.62;

/**
 * The ground of the section under `line` (px from the viewport's top). Sections mark themselves
 * with `data-ground="paper" | "night" | "panel"`; a panel (a dark block set into the paper page)
 * and a section without the mark count as paper. Where a section slides over the one before it
 * (the Earn page's rounded corners), the later one is the one on top.
 */
export function pickGround(navRoot: Element | null, line: number): NavGround {
  let ground: NavGround = "paper";
  for (const el of document.querySelectorAll<HTMLElement>("[data-ground]")) {
    if (navRoot?.contains(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.top <= line && rect.bottom > line) {
      ground = el.dataset.ground === "night" ? "night" : "paper";
    }
  }
  return ground;
}

/**
 * The bar's scroll-driven state: its ground (paper or night, from the section under the 62%
 * line, or under the bar itself where the glass shows it) and whether the page has moved (the
 * border). While mounted it also gives in-page anchors room under the sticky bar (ANCHOR_OFFSET).
 */
export function useNavScroll(navRoot: RefObject<HTMLElement | null>, glass: boolean) {
  const [ground, setGround] = useState<NavGround>("paper");
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const html = document.documentElement;
    const previousPadding = html.style.scrollPaddingTop;
    html.style.scrollPaddingTop = `${ANCHOR_OFFSET}px`;

    let frame = 0;
    const update = () => {
      frame = 0;
      setScrolled(window.scrollY > 8);
      const line = glass ? NAV_HEIGHT / 2 : window.innerHeight * GROUND_LINE;
      setGround(pickGround(navRoot.current, line));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };

    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      html.style.scrollPaddingTop = previousPadding;
    };
  }, [navRoot, glass]);

  return { ground, scrolled };
}

const { platform, docs } = NAV_GROUP_IDS;

/**
 * Which group's part of the page each section belongs to (`null`: none, the hero and the builders,
 * whose group left the bar).
 */
const SECTION_GROUP = {
  top: null,
  stack: platform,
  network: platform,
  issuance: platform,
  payments: platform,
  markets: platform,
  interfaces: docs,
  builders: null,
  start: docs,
} as const satisfies Record<string, NavGroupId | null>;

function isSectionId(id: string): id is keyof typeof SECTION_GROUP {
  return Object.hasOwn(SECTION_GROUP, id);
}

/** The id of the group whose part of the page is in the middle of the screen. */
export function useScrollSpy(): NavGroupId | null {
  const [here, setHere] = useState<NavGroupId | null>(null);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          setHere(isSectionId(entry.target.id) ? SECTION_GROUP[entry.target.id] : null);
        }
      },
      { rootMargin: "-45% 0px -45% 0px", threshold: 0 }
    );
    for (const id of Object.keys(SECTION_GROUP)) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, []);

  return here;
}
