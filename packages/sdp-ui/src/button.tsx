import {
  Button as SolanaButton,
  type ButtonProps as SolanaButtonProps,
} from "@solana/design-system/button";
import { Slot } from "@solana/design-system/utils";
import { type ComponentProps, cloneElement, isValidElement, type ReactNode } from "react";

import { type ButtonSize, type ButtonVariant, buttonClassName } from "./button-class";
import { cn } from "./cn";

type ButtonProps = Omit<SolanaButtonProps, "size" | "variant"> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
};

const variantClassNames: Record<ButtonVariant, string | undefined> = {
  default: undefined,
  destructive:
    "bg-destructive text-on-primary hover:bg-destructive-strong focus-visible:ring-destructive-border",
  outline: "border border-border-strong bg-transparent text-primary hover:bg-fill-subtle",
  secondary: undefined,
  ghost: "bg-transparent text-secondary hover:bg-fill-subtle hover:text-primary",
  link: "h-auto bg-transparent px-0 text-primary underline-offset-4 hover:bg-transparent hover:underline",
};

const sizeMap: Record<ButtonSize, NonNullable<SolanaButtonProps["size"]>> = {
  default: "lg",
  xs: "sm",
  sm: "md",
  lg: "lg",
  icon: "md",
  "icon-xs": "sm",
  "icon-sm": "sm",
  "icon-lg": "lg",
};

const sizeClassNames: Record<ButtonSize, string | undefined> = {
  default: undefined,
  // biome-ignore lint/security/noSecrets: Tailwind arbitrary selector utility, not a secret.
  xs: "h-6 rounded-md px-2 text-xs [&_svg:not([class*='size-'])]:size-3",
  sm: undefined,
  lg: undefined,
  icon: "size-9",
  // biome-ignore lint/security/noSecrets: Tailwind arbitrary selector utility, not a secret.
  "icon-xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
  "icon-sm": "size-8",
  "icon-lg": "size-10",
};

function Button({
  className,
  variant = "default",
  size = "default",
  children,
  iconLeft,
  iconRight,
  asChild,
  ...props
}: ButtonProps) {
  const isIconOnly = size.startsWith("icon");
  const solanaVariant: SolanaButtonProps["variant"] =
    variant === "default" || variant === "destructive" ? "primary" : "secondary";

  if (asChild) {
    const slotProps = props as ComponentProps<typeof Slot>;

    return (
      <Slot
        {...slotProps}
        data-variant={variant}
        data-size={size}
        className={buttonClassName({ variant, size, className })}
      >
        {slottedChild(children, iconLeft, iconRight)}
      </Slot>
    );
  }

  return (
    <SolanaButton
      data-variant={variant}
      data-size={size}
      iconOnly={isIconOnly}
      size={sizeMap[size]}
      variant={solanaVariant}
      className={cn(variantClassNames[variant], sizeClassNames[size], className)}
      {...props}
      iconLeft={isIconOnly ? children : iconLeft}
      iconRight={isIconOnly ? undefined : iconRight}
    >
      {isIconOnly ? null : children}
    </SolanaButton>
  );
}

export { Button };

// Slot renders its one child, so an icon given beside `asChild` goes inside that child,
// around its own content, or it would be dropped.
function slottedChild(children: ReactNode, iconLeft: ReactNode, iconRight: ReactNode): ReactNode {
  if (!isValidElement<{ children?: ReactNode }>(children) || (!iconLeft && !iconRight)) {
    return children;
  }
  return cloneElement(children, undefined, iconLeft, children.props.children, iconRight);
}
