"use client";

import { AnimatePresence, motion } from "motion/react";
import type { ReactNode } from "react";
import { selectActiveDashboardTab, useDashboardTab } from "@/lib/dashboard-url-state";

export interface DashboardWorkspaceTabShellPanel {
  /** Tab id from the route's headerTabs; the FIRST panel is the default (renders when `?tab=` is absent or names no panel). */
  id: string;
  /** Content rendered when this panel is active. */
  content: ReactNode;
  /** The panel element's full class list — the shell adds nothing, so position, padding, and scroll behavior stay the caller's. */
  className: string;
}

// The leaving panel clears quickly so the next one is never kept waiting; the arriving one
// eases in over a short rise.
const panelEnter = { duration: 0.18, ease: "easeOut" } as const;
const panelExit = { duration: 0.1, ease: "easeIn" } as const;

/**
 * Switches among route-configured workspace panels using the shared shallow
 * `?tab=` state, with the first panel serving as the default.
 *
 * @param props - Workspace panels in the same order as the route's header tabs.
 * @returns The active panel inside the standard animated workspace shell.
 */
export function DashboardWorkspaceTabShell({
  panels,
}: {
  panels: readonly DashboardWorkspaceTabShellPanel[];
}) {
  const activePanel = selectActiveDashboardTab(panels, useDashboardTab());

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="relative min-h-0 flex-1">
        {/* `initial={false}` skips the entrance only for the panel the page arrives on, which
            the server already painted; every switch after that animates, in both directions. */}
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={activePanel.id}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0, transition: panelEnter }}
            exit={{ opacity: 0, transition: panelExit }}
            className={activePanel.className}
          >
            {activePanel.content}
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
