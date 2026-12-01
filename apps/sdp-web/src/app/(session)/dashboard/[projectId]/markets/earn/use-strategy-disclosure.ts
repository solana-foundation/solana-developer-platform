"use client";

import { useId, useState } from "react";

/** Row-local state follows the strategy's React key when the table is sorted. */
export function useStrategyDisclosure() {
  const detailsId = useId();
  const [isOpen, setOpen] = useState(false);
  return { detailsId, isOpen, open: () => setOpen(true), close: () => setOpen(false) };
}

/** Deposit, links and other controls retain their own click and keyboard behavior. */
export function isStrategyRowControl(target: EventTarget): boolean {
  return (
    target instanceof Element &&
    Boolean(target.closest("button, a, input, select, textarea, [role='button']"))
  );
}
