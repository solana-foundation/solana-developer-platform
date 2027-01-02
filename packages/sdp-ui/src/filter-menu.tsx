"use client";

import { ListFilterIcon, SearchIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { cn } from "./cn";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import { useUiTranslations } from "./i18n";
import { isComposing } from "./is-composing";
import { searchOptions } from "./option-search";

export interface FilterMenuSection {
  id: string;
  label: string;
  /** The current value's label, shown muted beside the section name; omit when unset. */
  value?: string;
  /** The submenu body, usually a {@link FilterMenuOptions} or {@link FilterMenuSearchOptions}. */
  content: ReactNode;
}

// Keys the menu itself must still see while a search field has focus: Escape closes it, and the
// arrows and Tab are its own. Everything else stays in the field, so typing a letter types it
// instead of triggering the menu's typeahead.
const MENU_KEYS = new Set(["Escape", "ArrowDown", "ArrowUp", "Tab"]);

const COMPACT_VIEWPORT = "(width < 40rem)";

function subscribeToCompactViewport(onChange: () => void) {
  const mediaQuery = window.matchMedia(COMPACT_VIEWPORT);
  mediaQuery.addEventListener("change", onChange);
  return () => mediaQuery.removeEventListener("change", onChange);
}

function getCompactViewport() {
  return window.matchMedia(COMPACT_VIEWPORT).matches;
}

/** Whether the menu lists every section in its one panel, as it does at phone width. */
function useCompactMenu() {
  return useSyncExternalStore(subscribeToCompactViewport, getCompactViewport, () => false);
}

const MENU_ITEM = '[role^="menuitem"]';
const MENU_STOP = `[data-slot="menu-search"], ${MENU_ITEM}`;

/**
 * The arrows stop at a menu's search fields as well as its items, which are all Radix moves between.
 * Any other field a section holds, such as a date, keeps them. A key an input method is using stays
 * in its field. Runs before Radix sees the key, in the menu and in each submenu.
 */
function handleMenuKey(event: KeyboardEvent<HTMLElement>) {
  if (isComposing(event)) {
    event.stopPropagation();
    return;
  }
  const isUp = event.key === "ArrowUp";
  const from = event.target;
  if (!(isUp || event.key === "ArrowDown") || !(from instanceof HTMLElement)) return;
  // Radix takes no arrow held with another key either. In a field, Shift selects text with it.
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
  const menu = from.closest('[role="menu"]');
  const stops = [...(menu?.querySelectorAll<HTMLElement>(MENU_STOP) ?? [])];
  const index = stops.indexOf(from);
  // A menu holds focus itself as it opens, and Radix takes the first step from there.
  const next = index === -1 ? undefined : stops[isUp ? index - 1 : index + 1];
  if (!next || !(from instanceof HTMLInputElement || next instanceof HTMLInputElement)) return;
  event.preventDefault();
  next.focus();
}

/** A menu's search field: the menu's own search over its sections, or one section's. */
function MenuSearchField({
  value,
  onChange,
  onKeyDown,
  placeholder,
  className,
  ref,
}: {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  placeholder: string;
  className?: string;
  ref?: Ref<HTMLInputElement>;
}) {
  return (
    <div className={cn("flex items-center gap-2 border-b border-border-default px-3", className)}>
      <SearchIcon className="size-4 shrink-0 text-tertiary" aria-hidden="true" />
      <input
        ref={ref}
        data-slot="menu-search"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          // With nothing to move through, the left arrow still closes the field's submenu.
          const leaves = event.key === "ArrowLeft" && value === "";
          if (!MENU_KEYS.has(event.key) && !leaves) event.stopPropagation();
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-11 min-w-0 flex-1 bg-transparent text-body text-primary outline-none placeholder:text-tertiary"
      />
    </div>
  );
}

/**
 * A single "Filter" button that opens every filter a list supports as a searchable menu of
 * submenus (State ›, Type ›, …), or inline groups on phones where adjacent panels do not fit.
 * The list owns the values; each section renders its own body.
 */
export function FilterMenu({
  label,
  searchPlaceholder,
  sections,
  className,
  disabled,
}: {
  label: string;
  searchPlaceholder: string;
  sections: readonly FilterMenuSection[];
  className?: string;
  /** Holds the menu shut while the list it filters cannot change, as during a save. */
  disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const compact = useCompactMenu();
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? sections.filter((section) => section.label.toLowerCase().includes(needle))
    : sections;
  const activeCount = sections.filter((section) => section.value !== undefined).length;

  return (
    <DropdownMenu onOpenChange={(open) => (open ? null : setQuery(""))}>
      <DropdownMenuTrigger
        disabled={disabled}
        className={cn(
          "inline-flex h-control-sm shrink-0 items-center gap-2 rounded-control border border-border-strong bg-fill-subtle px-3 text-body font-medium text-primary transition-colors hover:bg-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-40 data-[state=open]:bg-fill",
          className
        )}
      >
        <ListFilterIcon className="size-4" aria-hidden="true" />
        {label}
        {activeCount > 0 ? (
          <span className="rounded-control-inner bg-fill px-1.5 text-meta tabular-nums text-secondary">
            {activeCount}
          </span>
        ) : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        collisionPadding={8}
        onKeyDownCapture={handleMenuKey}
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto p-0"
      >
        <MenuSearchField value={query} onChange={setQuery} placeholder={searchPlaceholder} />
        <div className="p-1.5">
          {visible.map((section) =>
            compact ? (
              <div
                key={section.id}
                className="border-b border-border-default pb-1.5 last:border-0 last:pb-0"
              >
                <DropdownMenuLabel className="text-meta font-normal tracking-normal text-secondary normal-case">
                  {section.label}
                </DropdownMenuLabel>
                {section.content}
              </div>
            ) : (
              <DropdownMenuSub key={section.id}>
                <DropdownMenuSubTrigger className="gap-3 py-2.5 text-body font-normal">
                  <span className="min-w-0 flex-1 truncate">{section.label}</span>
                  {section.value === undefined ? null : (
                    <span className="max-w-32 truncate text-meta text-tertiary">
                      {section.value}
                    </span>
                  )}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-80 min-w-56 overflow-y-auto">
                  {section.content}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )
          )}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface FilterMenuOption<T extends string = string> {
  value: T;
  label: string;
}

/** Browsers report a pointer at rest as moving where a scroll brings a choice under it, or away. */
function isResting({ movementX, movementY }: PointerEvent) {
  return movementX === 0 && movementY === 0;
}

/**
 * A choice the arrows scrolled past a resting pointer moves no focus: the menu would take it back
 * from the search field they had just reached.
 */
function ignoreRestingPointer(event: PointerEvent) {
  if (isResting(event)) event.preventDefault();
}

/**
 * A filter's choices as a single-select list with an "any" entry first; picking "any" clears
 * the filter.
 */
export function FilterMenuOptions({
  value,
  anyLabel,
  options,
  onChange,
}: {
  value: string | undefined;
  anyLabel: string;
  options: readonly FilterMenuOption[];
  onChange: (value: string | undefined) => void;
}) {
  return (
    <DropdownMenuRadioGroup
      value={value ?? ""}
      onValueChange={(next) => onChange(next === "" ? undefined : next)}
    >
      {[{ value: "", label: anyLabel }, ...options].map((option) => (
        <DropdownMenuRadioItem
          key={option.value}
          value={option.value}
          onPointerLeave={ignoreRestingPointer}
          onPointerMove={ignoreRestingPointer}
          className="text-body font-normal"
        >
          {option.label}
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}

export interface FilterMenuSearchOption extends FilterMenuOption {
  /** Shown beside the label in the tertiary ink, such as a wallet's short address. */
  detail?: string;
  /** Searched and never shown, such as the whole address behind a short one. */
  keywords?: string;
}

function filterSearchText({ label, detail, keywords }: FilterMenuSearchOption): string {
  return [label, detail, keywords].join(" ");
}

/** Leaving a choice moves no focus: the menu would take it, from the field or from the choice. */
function keepFocus(event: PointerEvent) {
  event.preventDefault();
}

/**
 * Hover moves focus as in any menu, but never out of a search field, where it would cut a word, nor
 * to a choice the arrows scrolled under a resting pointer.
 */
function guardHoverFocus(event: PointerEvent) {
  if (isResting(event) || document.activeElement instanceof HTMLInputElement) {
    event.preventDefault();
  }
}

/**
 * A {@link FilterMenuOptions} with a search field of its own, for a list too long to scan or
 * whose values are pasted: a wallet by its name or its whole address. The field takes focus as
 * its submenu opens, the arrows move between it and the list, and Enter picks the only match,
 * which is highlighted and announced. Once the list has focus the pointer moves it too, so Enter
 * always picks the one row highlighted. In the phone's one panel the arrows go on to the sections
 * around it.
 */
export function FilterMenuSearchOptions({
  value,
  anyLabel,
  options,
  onChange,
  searchPlaceholder,
  queryOption,
  emptyLabel,
}: {
  value: string | undefined;
  anyLabel: string;
  options: readonly FilterMenuSearchOption[];
  onChange: (value: string | undefined) => void;
  searchPlaceholder: string;
  /** Makes an option of trimmed text the list has none for, such as a pasted address. */
  queryOption?: (text: string) => FilterMenuSearchOption | null;
  /** What to say when nothing matches the trimmed text, where there is more to say than that. */
  emptyLabel?: (text: string) => string | undefined;
}) {
  const t = useUiTranslations();
  const [query, setQuery] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const compact = useCompactMenu();
  const text = query.trim();
  const rows: readonly FilterMenuSearchOption[] =
    text === ""
      ? [{ value: "", label: anyLabel }, ...options]
      : searchOptions(options, text, filterSearchText, queryOption);
  const onlyMatch = text !== "" && rows.length === 1 ? rows[0] : undefined;

  // A frame later, once the menu's focus trap has let the submenu in. In the phone's one panel
  // it would raise the keyboard over a list nobody asked to search.
  useEffect(() => {
    if (compact) return;
    const frame = requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [compact]);

  return (
    <div
      className="sm:w-72"
      // The pointer's way in crosses the section's own row, which takes focus as it is hovered.
      onPointerEnter={(event) => {
        if (compact || event.pointerType !== "mouse") return;
        if (!event.currentTarget.contains(document.activeElement)) field.current?.focus();
      }}
    >
      <MenuSearchField
        ref={field}
        value={query}
        onChange={setQuery}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          if (onlyMatch) list.current?.querySelector<HTMLElement>(MENU_ITEM)?.click();
        }}
        placeholder={searchPlaceholder}
        className="max-sm:mb-1 max-sm:rounded-control max-sm:border sm:-mx-1.5 sm:-mt-1.5 sm:mb-1.5"
      />
      <DropdownMenuRadioGroup
        ref={list}
        value={value ?? ""}
        onValueChange={(next) => onChange(next === "" ? undefined : next)}
        className="group/choices sm:max-h-60 sm:overflow-y-auto"
      >
        {rows.map((option) => (
          <DropdownMenuRadioItem
            key={option.value}
            value={option.value}
            onPointerLeave={keepFocus}
            onPointerMove={guardHoverFocus}
            className={cn(
              "text-body font-normal group-not-focus-within/choices:hover:bg-[var(--select-item-highlight-bg)]",
              onlyMatch && "bg-[var(--select-item-highlight-bg)]"
            )}
          >
            <span className="min-w-0 truncate">{option.label}</span>
            {option.detail === undefined ? null : (
              <>
                {" "}
                <span className="shrink-0 text-tertiary">{option.detail}</span>
              </>
            )}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      {/* Always mounted, so a screen reader hears it change as the text narrows the list. */}
      <p
        aria-live="polite"
        className={rows.length === 0 ? "px-2.5 py-2 text-body text-tertiary" : "sr-only"}
      >
        {rows.length === 0
          ? (emptyLabel?.(text) ?? t("Shared.SharedComponents.noSearchMatches"))
          : null}
        {onlyMatch
          ? t("Shared.SharedComponents.onlySearchMatch", { option: onlyMatch.label })
          : null}
      </p>
    </div>
  );
}

export function FilterMenuChecks<T extends string>({
  values,
  options,
  onChange,
}: {
  values: readonly T[];
  options: readonly FilterMenuOption<T>[];
  onChange: (values: T[]) => void;
}) {
  return (
    <>
      {options.map((option) => (
        <DropdownMenuCheckboxItem
          key={option.value}
          checked={values.includes(option.value)}
          onSelect={(event) => event.preventDefault()}
          onPointerLeave={ignoreRestingPointer}
          onPointerMove={ignoreRestingPointer}
          onCheckedChange={(checked) =>
            onChange(
              options
                .map((candidate) => candidate.value)
                .filter((value) =>
                  value === option.value ? checked === true : values.includes(value)
                )
            )
          }
          className="text-body font-normal"
        >
          {option.label}
        </DropdownMenuCheckboxItem>
      ))}
    </>
  );
}
