"use client";

import { Select as BaseSelect } from "@base-ui/react/select";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { Children, isValidElement, type ReactNode, useMemo } from "react";
import { cn } from "./cn";

type SelectSize = "lg" | "xl";

/**
 * Maps an input size variant to the shared DS trigger height/radius/padding
 * classes, so selects and date pickers rendered side by side stay identical.
 *
 * @param size - The input size variant.
 * @returns The trigger sizing class list.
 */
function triggerSizeClassName(size: SelectSize): string {
  return size === "xl"
    ? "h-[var(--input-height-xl)] rounded-[var(--input-radius-xl)] px-[var(--input-padding-x-xl)]"
    : "h-[var(--input-height-lg)] rounded-[var(--input-radius-lg)] px-[var(--input-padding-x-lg)]";
}

interface UiSelectProps {
  /** The trigger's id, so a `<label htmlFor>` can name it. */
  id?: string;
  ariaLabel?: string;
  /** Optional trigger text when the menu option includes extra detail. */
  valueLabel?: ReactNode;
  /** Id of the element that describes the trigger, such as a hint below it. */
  ariaDescribedBy?: string;
  /** Form field name; renders a hidden input so the value submits with a native form. */
  name?: string;
  /** Initial value for uncontrolled (form) usage. */
  defaultValue?: string;
  value?: string | null;
  onValueChange?: (value: string | null) => void;
  placeholder?: string;
  size?: SelectSize;
  /**
   * The value's text: a form field's (16px), or `body` (14px) for a
   * list toolbar's pickers, which sit beside the 14px Filter button and search field.
   */
  textSize?: "field" | "body";
  disabled?: boolean;
  className?: string;
  /** Extra styles for the portaled option list. */
  popupClassName?: string;
  /** Persistent leading icon on the trigger only (not repeated on each option). */
  iconLeft?: ReactNode;
  /** Muted trailing content rendered inside the trigger (before the chevron). */
  trailing?: ReactNode;
  children: ReactNode;
}

interface UiSelectItemProps {
  value: string;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
}

/**
 * Maps item values to their rendered labels for the trigger display.
 * Matches children structurally (string `value` prop) rather than by
 * `child.type === SelectItem`: element type identity does not survive the
 * RSC boundary, so the nominal check fails when Select is rendered from a
 * server component.
 *
 * @param children - The Select children to scan.
 * @returns Value-to-label map passed to the base-ui Select root.
 */
function collectItemLabels(children: ReactNode): Record<string, ReactNode> {
  const items: Record<string, ReactNode> = {};
  for (const child of Children.toArray(children)) {
    if (isValidElement<UiSelectItemProps>(child) && typeof child.props.value === "string") {
      items[child.props.value] = child.props.children;
    }
  }
  return items;
}

function Select({
  id,
  ariaLabel,
  valueLabel,
  ariaDescribedBy,
  name,
  defaultValue,
  value,
  onValueChange,
  placeholder,
  size = "lg",
  textSize = "field",
  disabled,
  className,
  popupClassName,
  iconLeft,
  trailing,
  children,
}: UiSelectProps) {
  const items = useMemo(() => collectItemLabels(children), [children]);

  return (
    <BaseSelect.Root
      items={items}
      name={name}
      defaultValue={defaultValue}
      value={value === undefined ? undefined : value === "" ? null : value}
      onValueChange={(next) => onValueChange?.(next)}
      disabled={disabled}
    >
      <BaseSelect.Trigger
        id={id}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        className={cn(
          "group/select relative flex w-full cursor-pointer items-center gap-2 text-left",
          disabled && "pointer-events-none opacity-40",
          triggerSizeClassName(size),
          className
        )}
      >
        <span
          className={cn(
            "pointer-events-none absolute inset-0 rounded-[inherit] border-b border-border-default bg-transparent",
            "group-[[data-popup-open]]/select:shadow-[0_0_0_2px_var(--input-focus-ring)]",
            "group-hover/select:border-border-strong group-[[data-popup-open]]/select:border-primary"
          )}
        />
        {iconLeft && (
          <span className="pointer-events-none relative shrink-0 text-secondary [&_svg]:size-5">
            {iconLeft}
          </span>
        )}
        <BaseSelect.Value
          className={cn(
            "relative min-w-0 flex-1 truncate text-primary",
            textSize === "body" ? "text-body" : "text-field"
          )}
          placeholder={<span className="text-[var(--input-placeholder-color)]">{placeholder}</span>}
        >
          {valueLabel}
        </BaseSelect.Value>
        {trailing && (
          <span className="pointer-events-none relative shrink-0 text-xs text-tertiary">
            {trailing}
          </span>
        )}
        <BaseSelect.Icon className="relative inline-flex shrink-0 items-center justify-center text-secondary transition-transform duration-150 group-[[data-popup-open]]/select:rotate-180">
          <ChevronDownIcon className="size-4" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner className="z-50" sideOffset={4} alignItemWithTrigger={false}>
          <BaseSelect.Popup
            className={cn(
              "max-h-[var(--available-height)] min-w-[var(--anchor-width)] overflow-y-auto rounded-xl border border-border-default bg-surface-raised p-1 shadow-lg outline-none",
              popupClassName
            )}
          >
            {children}
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}

function SelectItem({ value, children, className, disabled }: UiSelectItemProps) {
  return (
    <BaseSelect.Item
      value={value}
      disabled={disabled}
      className={cn(
        "flex cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm text-primary outline-none",
        "data-[highlighted]:bg-[var(--input-bg-hover)] data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
        className
      )}
    >
      <BaseSelect.ItemText className="min-w-0 truncate">{children}</BaseSelect.ItemText>
      <BaseSelect.ItemIndicator className="shrink-0 text-secondary">
        <CheckIcon className="size-4" />
      </BaseSelect.ItemIndicator>
    </BaseSelect.Item>
  );
}

/** A rule between groups of options, such as a list's items and the actions after them. */
function SelectSeparator({ className }: { className?: string }) {
  return <BaseSelect.Separator className={cn("mx-1 my-1 h-px bg-border-default", className)} />;
}

export { Select, SelectItem, SelectSeparator, triggerSizeClassName };
