"use client";

import dynamic from "next/dynamic";
import { useProjectId } from "@/lib/use-dashboard-project";
import { useEarnSubmissions } from "./earn-submissions";

const EarnSubmissionToastWatch = dynamic(() =>
  import("./earn-submission-toast-watch").then((module) => module.EarnSubmissionToastWatch)
);

/**
 * The toasts of the deposits and withdrawals this tab submitted, mounted in the dashboard shell so
 * each keeps following its work on any page (the design's "You can leave this page."). It renders
 * one watch per submission and nothing else: with none it loads no code and reads nothing.
 */
export function EarnSubmissionToasts() {
  const submissions = useEarnSubmissions();
  const projectId = useProjectId();
  return submissions.map((submission) => (
    <EarnSubmissionToastWatch
      key={submission.operation.id}
      projectId={projectId}
      submission={submission}
    />
  ));
}
