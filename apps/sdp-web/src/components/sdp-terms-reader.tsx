"use client";

import { SDP_TERMS } from "@sdp/types/mainnet-access";
import { SDP_TERMS_PATH } from "@sdp/types/site";
import { type UIEvent, useCallback } from "react";
import { SdpTermsContent } from "@/components/sdp-terms-content";
import { useTranslations } from "@/i18n/provider";

/** How close to the end of the reader counts as read, so sub-pixel rounding never blocks it. */
const READ_TO_END_SLACK_PX = 8;

/**
 * The SDP Terms of Use to scroll through, then the checkbox that accepts them for the
 * organization, which stays off until the reader reaches the end. The mainnet access request and
 * the updated-terms page both take the acceptance through it.
 */
export function SdpTermsReader({
  organizationName,
  readToEnd,
  onReadToEnd,
  accepted,
  onAcceptedChange,
  disabled,
}: {
  organizationName: string;
  readToEnd: boolean;
  onReadToEnd: () => void;
  accepted: boolean;
  onAcceptedChange: (accepted: boolean) => void;
  disabled: boolean;
}) {
  const t = useTranslations();
  const checkEnd = useCallback(
    (element: HTMLElement) => {
      if (element.scrollTop + element.clientHeight >= element.scrollHeight - READ_TO_END_SLACK_PX) {
        onReadToEnd();
      }
    },
    [onReadToEnd]
  );
  // A reader whose text fits without scrolling is read as soon as it is shown.
  const readerRef = useCallback(
    (element: HTMLDivElement | null) => {
      if (element) checkEnd(element);
    },
    [checkEnd]
  );

  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-xl border border-border-default">
        <div className="flex items-center justify-between gap-3 border-b border-border-default bg-fill px-4 py-2.5 text-xs text-tertiary">
          <span>{t("Shared.mainnetAccess.termsVersion", { version: SDP_TERMS.version })}</span>
          <a
            href={SDP_TERMS_PATH}
            target="_blank"
            rel="noreferrer"
            className="text-secondary underline-offset-2 hover:text-primary hover:underline"
          >
            {t("Shared.mainnetAccess.termsOpenPage")}
          </a>
        </div>
        <div
          ref={readerRef}
          onScroll={(event: UIEvent<HTMLDivElement>) => checkEnd(event.currentTarget)}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard to be read.
          tabIndex={0}
          role="document"
          aria-label={SDP_TERMS.title}
          className="max-h-[min(22rem,45dvh)] space-y-4 overflow-y-auto bg-surface px-5 py-4 text-sm leading-6 text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-strong"
        >
          <div className="space-y-0.5">
            <p className="text-base font-medium text-primary">{SDP_TERMS.title}</p>
            <p className="text-xs text-tertiary">{SDP_TERMS.effectiveDate}</p>
          </div>
          <SdpTermsContent headings={{ section: "h4", subsection: "h5" }} className="space-y-6" />
        </div>
      </div>

      <label
        className={`flex items-start gap-2.5 text-sm ${readToEnd ? "text-primary" : "text-tertiary"}`}
      >
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0"
          checked={accepted}
          disabled={!readToEnd || disabled}
          onChange={(event) => onAcceptedChange(event.currentTarget.checked)}
        />
        <span>
          {t("Shared.mainnetAccess.termsAccept", { organization: organizationName })}
          {readToEnd ? null : (
            <span className="mt-0.5 block text-xs text-tertiary">
              {t("Shared.mainnetAccess.termsScrollHint")}
            </span>
          )}
        </span>
      </label>
    </div>
  );
}
