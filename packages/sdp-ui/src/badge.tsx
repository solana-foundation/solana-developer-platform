import {
  Badge as SolanaBadge,
  type BadgeProps as SolanaBadgeProps,
} from "@solana/design-system/badge";
import type { CSSProperties, PropsWithChildren } from "react";

import { cn } from "./cn";

type BadgeVariant = "default" | "primary" | "success" | "warning" | "danger" | "info" | "outline";

type BadgeProps = PropsWithChildren<
  Omit<SolanaBadgeProps, "variant"> & {
    className?: string;
    variant?: BadgeVariant;
  }
>;

const variantClassNames: Record<BadgeVariant, string> = {
  default: "bg-fill text-primary",
  primary: "bg-primary text-on-primary",
  success: "bg-success-bg text-success",
  warning: "bg-warning-bg text-warning",
  danger: "bg-error-bg text-error",
  info: "bg-info-bg text-info",
  outline: "bg-transparent font-medium text-secondary",
};

/**
 * The design system sets every badge's border color inline, at 6% of its text color, over any
 * border class, and on a dark page that border vanishes. An outline badge is only its border,
 * so it sets `--border-l` inline: the token behind `border-border-default`, since the inlined
 * Tailwind theme defines no `--color-border-default` at runtime.
 */
const variantStyles: Partial<Record<BadgeVariant, CSSProperties>> = {
  outline: { borderColor: "var(--border-l)" },
};

function Badge({ className, style, variant = "default", ...props }: BadgeProps) {
  return (
    <SolanaBadge
      data-variant={variant}
      variant="default"
      className={cn("!rounded-sm font-semibold", variantClassNames[variant], className)}
      style={{ ...variantStyles[variant], ...style }}
      {...props}
    />
  );
}

export type { BadgeProps, BadgeVariant };
export { Badge };
