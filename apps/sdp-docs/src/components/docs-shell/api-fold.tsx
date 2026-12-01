import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

/**
 * A field's own fields or variants behind a native disclosure (`layoutOperationFields`): a
 * "Show 17 fields" pill, which becomes the header of the box they sit in once opened. It starts
 * closed in the server HTML, so nothing moves on hydration.
 *
 * @param label - What the fold holds, counted: `17 fields`, `2 variants`.
 */
export function ApiFold({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="launch-api-fold">
      <summary className="launch-api-fold-toggle">
        <ChevronRight className="launch-api-fold-icon" size={14} aria-hidden="true" />
        <span>
          <span className="launch-api-fold-show">Show </span>
          <span className="launch-api-fold-hide">Hide </span>
          {label}
        </span>
      </summary>
      <div className="launch-api-fold-body">{children}</div>
    </details>
  );
}
