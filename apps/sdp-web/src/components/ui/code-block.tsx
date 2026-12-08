"use client";

import { cn } from "@sdp/ui/cn";
import { HighlightedCode, isHighlightLanguage } from "@sdp/ui/shiki-code";
import { Check, Clipboard, Copy } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { useTranslations } from "@/i18n/provider";
import { useCopy } from "@/lib/use-copy";

interface CodeBlockProps extends Omit<ComponentProps<"figure">, "children" | "title"> {
  code: string;
  language?: string;
  title?: ReactNode;
  /** Optional language or request controls. Appear beside a labeled copy action. */
  controls?: ReactNode;
  viewportClassName?: string;
}

/** A copyable, scrollable code surface adapted from the docs code block. */
export function CodeBlock({
  code,
  language,
  title,
  controls,
  className,
  viewportClassName,
  ...props
}: CodeBlockProps) {
  const copyButton = (
    <CodeCopyButton code={code} labeled={Boolean(controls)} overlay={!title && !controls} />
  );

  return (
    <figure
      dir="ltr"
      tabIndex={-1}
      className={cn(
        "relative min-w-0 text-sm",
        controls
          ? "flex flex-col gap-4"
          : "overflow-hidden rounded-xl border border-border-subtle bg-surface-raised",
        className
      )}
      {...props}
    >
      {controls ? (
        <div className="flex min-h-control-md flex-wrap items-center justify-between gap-x-3 gap-y-2">
          {controls}
          {copyButton}
        </div>
      ) : title ? (
        <figcaption className="flex h-9 items-center gap-2 border-b border-border-subtle pr-2 pl-4 font-mono text-xs text-tertiary">
          <span className="min-w-0 flex-1 truncate">{title}</span>
          {copyButton}
        </figcaption>
      ) : (
        copyButton
      )}
      <div className={cn(!controls && "overflow-auto py-3.5", viewportClassName)}>
        {language && isHighlightLanguage(language) ? (
          // Real syntax highlighting for the languages Shiki is themed for;
          // same shared css-variables theme as the API playground.
          <div className="px-4 pr-10 font-mono">
            <HighlightedCode content={code} language={language} />
          </div>
        ) : (
          <pre
            className={cn(
              "m-0 bg-transparent text-[13px] text-primary",
              controls
                ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] [font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace] leading-5 tracking-[.01em] tabular-nums [font-variant-ligatures:no-contextual]"
                : "w-max min-w-full px-4 pr-10 font-mono leading-6"
            )}
          >
            <code data-language={language}>{code}</code>
          </pre>
        )}
      </div>
    </figure>
  );
}

function CodeCopyButton({
  code,
  labeled,
  overlay,
}: {
  code: string;
  labeled: boolean;
  overlay: boolean;
}) {
  const t = useTranslations();
  const { copied, copy, value } = useCopy(1200);
  const didCopy = copied && value === code;
  const IdleIcon = labeled ? Copy : Clipboard;
  const Icon = didCopy ? Check : IdleIcon;

  return (
    <button
      type="button"
      aria-label={
        didCopy ? t("Shared.SharedComponents.copied") : t("Shared.SharedComponents.copyCode")
      }
      onClick={() => void copy(code)}
      className={cn(
        "z-10 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-tertiary backdrop-blur-md transition-colors hover:bg-fill-subtle hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2",
        labeled &&
          "-mr-2 h-control-sm w-auto gap-1.5 px-2 text-body font-medium text-secondary duration-160 hover:bg-surface-tile",
        overlay && "absolute top-2 right-2"
      )}
    >
      <Icon aria-hidden="true" className={labeled ? "size-4" : "size-3.5"} />
      {labeled
        ? t(didCopy ? "Shared.SharedComponents.copied" : "Shared.SharedComponents.copy")
        : null}
    </button>
  );
}
