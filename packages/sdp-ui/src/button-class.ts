import { cn } from "./cn";

export type ButtonVariant = "default" | "destructive" | "outline" | "secondary" | "ghost" | "link";
export type ButtonSize =
  | "default"
  | "xs"
  | "sm"
  | "lg"
  | "icon"
  | "icon-xs"
  | "icon-sm"
  | "icon-lg";

const baseClassName =
  "relative inline-flex shrink-0 items-center justify-center whitespace-nowrap font-medium no-underline transition duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--button-focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--gray-50)] disabled:pointer-events-none disabled:opacity-40";

export const buttonVariantClassNames: Record<ButtonVariant, string> = {
  default: "bg-primary !text-on-primary hover:opacity-90 visited:!text-on-primary",
  destructive:
    "bg-destructive text-on-primary hover:bg-destructive-strong focus-visible:ring-destructive-border",
  outline: "border border-border-strong bg-transparent text-primary hover:bg-fill-subtle",
  secondary: "bg-fill text-primary hover:bg-fill-strong",
  ghost: "bg-transparent text-secondary hover:bg-fill-subtle hover:text-primary",
  link: "h-auto bg-transparent px-0 text-primary underline-offset-4 hover:bg-transparent hover:underline",
};

const sizeClassNames: Record<ButtonSize, string> = {
  default:
    "h-[var(--button-height-lg)] gap-[var(--button-gap-lg)] rounded-[var(--button-radius-lg)] px-[var(--button-padding-x-lg)] text-button-lg",
  // biome-ignore lint/security/noSecrets: Tailwind arbitrary selector utility, not a secret.
  xs: "h-6 gap-1 rounded-md px-2 text-xs [&_svg:not([class*='size-'])]:size-3",
  sm: "h-[var(--button-height-md)] gap-[var(--button-gap-md)] rounded-[var(--button-radius-md)] px-[var(--button-padding-x-md)] text-button-md",
  lg: "h-[var(--button-height-lg)] gap-[var(--button-gap-lg)] rounded-[var(--button-radius-lg)] px-[var(--button-padding-x-lg)] text-button-lg",
  icon: "size-9 rounded-[var(--button-radius-md)] p-0",
  // biome-ignore lint/security/noSecrets: Tailwind arbitrary selector utility, not a secret.
  "icon-xs": "size-6 rounded-md p-0 [&_svg:not([class*='size-'])]:size-3",
  "icon-sm": "size-8 rounded-[var(--button-radius-sm)] p-0",
  "icon-lg": "size-10 rounded-[var(--button-radius-lg)] p-0",
};

/**
 * A button's look as classes alone, for a link or a plain `<button>`. A screen every page loads (a
 * 404, a crash) takes it in place of `Button`, which brings the design system's motion library.
 */
export function buttonClassName({
  variant = "default",
  size = "default",
  className,
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
} = {}): string {
  return cn(baseClassName, buttonVariantClassNames[variant], sizeClassNames[size], className);
}
