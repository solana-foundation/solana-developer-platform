"use client";

import dynamic from "next/dynamic";
import { useEffect } from "react";
import { toast } from "sonner";
import { useProjectId } from "@/lib/use-dashboard-project";
import { earnSubmissionToastId, endEarnSubmissions, useEarnSubmissions } from "./earn-submissions";

const EarnSubmissionToastWatch = dynamic(() =>
  import("./earn-submission-toast-watch").then((module) => module.EarnSubmissionToastWatch)
);

/** How many dashboard shells hold the watches now. */
let holders = 0;

/**
 * Lets go of the watches. Once no shell holds them by the next task, as when the tab leaves every
 * project, each followed toast closes and its work is no longer followed: no watch is left to
 * finish it, and sonner neither times out nor offers to close a loading toast. StrictMode mounts
 * the shell again within the task, so it keeps every toast; another project closes them anyway,
 * as their watches do.
 */
function releaseEarnSubmissionToasts(): void {
  holders -= 1;
  window.setTimeout(() => {
    if (holders > 0) return;
    for (const operationId of endEarnSubmissions()) {
      toast.dismiss(earnSubmissionToastId(operationId));
    }
  }, 0);
}

/**
 * The toasts of the deposits and withdrawals this tab submitted, mounted in the dashboard shell so
 * each keeps following its work on any page (the design's "You can leave this page."). It renders
 * one watch per submission and nothing else: with none it loads no code and reads nothing. Once
 * the tab leaves every project, it closes the toasts it can no longer finish.
 */
export function EarnSubmissionToasts() {
  const submissions = useEarnSubmissions();
  const projectId = useProjectId();
  useEffect(() => {
    holders += 1;
    return releaseEarnSubmissionToasts;
  }, []);
  return submissions.map((submission) => (
    <EarnSubmissionToastWatch
      key={submission.operation.id}
      projectId={projectId}
      submission={submission}
    />
  ));
}
