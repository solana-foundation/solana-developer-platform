"use client";

import type { CSSProperties } from "react";
import { Toaster } from "sonner";
import { useTheme } from "@/contexts/theme-context";

/** A toast's state as the design marks it: a 6px dot, the progress dot pulsing while loading. */
function ToastDot({ className }: { className: string }) {
  return (
    <span aria-hidden="true" className={`block size-1.5 shrink-0 rounded-full ${className}`} />
  );
}

const TOAST_ICONS = {
  success: <ToastDot className="bg-success" />,
  info: <ToastDot className="bg-info" />,
  warning: <ToastDot className="bg-warning" />,
  error: <ToastDot className="bg-error" />,
  loading: <ToastDot className="animate-pulse bg-info motion-reduce:animate-none" />,
};

/** A style that sets CSS custom properties, which React's `CSSProperties` leaves out. */
type CustomPropertyStyle = CSSProperties & Record<`--${string}`, string>;

/** sonner reads its surface from these properties, never from our tokens on its own: the card
 * paper our popovers sit on, as the design's toast sits on its popover's. */
const TOASTER_SURFACE: CustomPropertyStyle = {
  "--normal-bg": "var(--surface-sunken)",
  "--normal-text": "var(--emph-xh)",
  "--normal-border": "var(--border-l)",
  "--border-radius": "var(--corner-card)",
  "--width": "336px",
};

/**
 * The design's toast: a raised card with the state's dot, the title over a quieter note, an
 * action as a text button under them, and the close button inline at the top right (sonner shows
 * none on a loading toast, which stays until it is updated).
 */
const TOAST_CLASS_NAMES = {
  toast:
    "flex-wrap! items-start! gap-x-2! gap-y-2! font-sans! shadow-ring! duration-300! [transition-timing-function:cubic-bezier(0.32,0.72,0,1)]!",
  icon: "mt-2! mr-0! ml-0! size-1.5! self-start",
  content: "gap-1.5! grow-0! basis-[calc(100%-2.875rem)]! min-w-0",
  title: "text-base! leading-6! font-medium! text-primary!",
  description: "text-body! font-normal! text-secondary!",
  actionButton:
    "order-3 mt-0! ml-2! h-6! shrink-0 self-start rounded-sm! bg-transparent! px-1.5! text-body! font-medium! text-primary! hover:bg-primary/6!",
  closeButton:
    "static! order-2 -mr-1! size-6! shrink-0 rounded-sm! border-0! bg-transparent! p-0! text-tertiary! transform-none! [&>svg]:size-3.5 hover:bg-primary/6! hover:text-primary!",
};

/** sonner Toaster in the design's look, wired to the active theme (it doesn't read our CSS vars). */
export function AppToaster() {
  const { theme } = useTheme();
  return (
    <Toaster
      position="bottom-right"
      duration={4200}
      visibleToasts={3}
      gap={8}
      expand
      // Raised above a flow's footer by globals.css, so toasts never cover its actions.
      offset={{ bottom: "var(--app-toast-offset-bottom, 16px)", right: 16 }}
      mobileOffset={{ bottom: "calc(80px + env(safe-area-inset-bottom))", left: 16, right: 16 }}
      closeButton
      icons={TOAST_ICONS}
      style={TOASTER_SURFACE}
      toastOptions={{ classNames: TOAST_CLASS_NAMES }}
      theme={theme}
    />
  );
}
