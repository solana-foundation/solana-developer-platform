// The labels that the page adds to the bunker's book. A run holds one `labels.add` for each batch of
// entries, and the Try it panel runs them one after the other.

import type { LabelEntry } from "@/api";
import { createStore } from "@/store";

export interface LabelRun {
  /// A new run starts a new console, even for the same entries.
  serial: number;
  batches: LabelEntry[][];
  at: number;
}

const current = createStore<LabelRun | null>(null);
let serial = 0;

export const labelRuns = {
  get: current.get,
  subscribe: current.subscribe,
  start: (batches: LabelEntry[][]) => {
    serial += 1;
    current.set({ serial, batches, at: 0 });
  },
  /// Moves to the next batch. The last batch stays, so its run shows until the person closes it.
  advance: () => {
    const run = current.get();

    if (run !== null && run.at + 1 < run.batches.length) {
      current.set({ ...run, at: run.at + 1 });
    }
  },
  close: () => current.set(null),
};
