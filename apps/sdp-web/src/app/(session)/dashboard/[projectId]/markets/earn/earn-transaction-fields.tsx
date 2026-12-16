"use client";

import { cn } from "@sdp/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@sdp/ui/dropdown-menu";
import { InfoHint } from "@sdp/ui/info-hint";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { SegmentedControl } from "@sdp/ui/segmented-control";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useLocale, useTranslations } from "@/i18n/provider";
import { formatBasisPoints } from "./earn-format";
import {
  bpsToPercentText,
  type EarnSlippageChoice,
  type EarnSlippageRange,
  earnSlippageBps,
} from "./earn-slippage";

/**
 * The fields an Earn action section is built from. Each takes plain props and knows nothing of
 * deposits or withdrawals, so the deposit and the withdrawal draw the same field, amount,
 * tolerance and summary label.
 */

/**
 * A labelled control: an (i) beside the label when the field needs explaining, the control, then
 * one line under it. The line is either a hint or the field's error, never both.
 *
 * @param props.id - The control's id, which the label names.
 * @param props.help - What the (i) beside the label says.
 * @param props.hint - The line under the control.
 * @param props.hintId - The line's id, so the control can say it describes it.
 * @param props.invalid - Draws the line as the field's error.
 * @param props.reserveHint - Keeps the line's height while it is empty, so a hint that arrives
 *   with a read never moves what follows.
 */
export function EarnFormField({
  id,
  label,
  help,
  hint,
  hintId,
  invalid = false,
  reserveHint = false,
  children,
}: {
  id: string;
  label: string;
  help?: string;
  hint?: ReactNode;
  hintId?: string;
  invalid?: boolean;
  reserveHint?: boolean;
  children: ReactNode;
}) {
  const showHint = hint !== undefined && hint !== null && hint !== "";
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1">
        <Label htmlFor={id}>{label}</Label>
        {help ? <InfoHint text={help} /> : null}
      </div>
      {children}
      {showHint || reserveHint ? (
        <p
          id={hintId}
          className={cn("min-h-5 text-meta", invalid ? "text-error" : "text-tertiary")}
          aria-hidden={showHint ? undefined : true}
        >
          {showHint ? hint : " "}
        </p>
      ) : null}
    </div>
  );
}

/**
 * An amount with its unit inside the field and, where the balance is known, Max beside it. The
 * line under it always keeps its height: what is available arrives with the wallet's balances.
 *
 * @param props.unit - What the amount is counted in, such as the token's symbol.
 * @param props.unitChoice - Turns the unit into a menu of the choices it offers, drawn in the
 *   unit's own style; with fewer than two choices the unit stays plain text.
 * @param props.onMax - Fills in the whole balance; Max is left out without it.
 * @param props.hint - What is available, or why the amount cannot go through.
 * @param props.invalid - The hint is the amount's error.
 */
export function EarnAmountField({
  id,
  label,
  value,
  unit,
  unitChoice,
  onChange,
  onMax,
  hint,
  invalid = false,
  disabled,
}: {
  id: string;
  label: string;
  value: string;
  unit: string;
  unitChoice?: EarnUnitChoice;
  onChange: (value: string) => void;
  onMax?: () => void;
  hint?: ReactNode;
  invalid?: boolean;
  disabled: boolean;
}) {
  const t = useTranslations();
  const hintId = `${id}-hint`;
  return (
    <EarnFormField id={id} label={label} hint={hint} hintId={hintId} invalid={invalid} reserveHint>
      <Input
        id={id}
        inputMode="decimal"
        autoComplete="off"
        placeholder="0.00"
        inputClassName="tabular-nums"
        value={value}
        disabled={disabled}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={hintId}
        onChange={(event) => onChange(event.target.value)}
        action={
          <span className="flex items-center gap-2.5 text-body">
            {unitChoice !== undefined && unitChoice.options.length > 1 ? (
              <EarnUnitMenu choice={unitChoice} disabled={disabled} unit={unit} />
            ) : (
              <span className="whitespace-nowrap text-secondary">{unit}</span>
            )}
            {onMax ? (
              <button
                type="button"
                className="shrink-0 rounded-md bg-fill-strong px-2 py-0.5 text-xs font-semibold text-secondary transition-colors hover:bg-border-strong disabled:pointer-events-none disabled:opacity-40"
                disabled={disabled}
                onClick={onMax}
              >
                {t("DashboardEarn.core.max")}
              </button>
            ) : null}
          </span>
        }
      />
    </EarnFormField>
  );
}

/** The units an amount field's unit can switch between, and the one chosen. */
export interface EarnUnitChoice {
  /** Names the menu for assistive technology. */
  readonly label: string;
  readonly value: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly onChange: (value: string) => void;
}

/** The unit as a menu trigger: the same text, with a chevron, opening its choices. */
function EarnUnitMenu({
  choice,
  disabled,
  unit,
}: {
  choice: EarnUnitChoice;
  disabled: boolean;
  unit: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${choice.label}: ${unit}`}
        className="flex items-center gap-1 whitespace-nowrap rounded-sm text-secondary outline-none transition-colors hover:text-primary focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-40"
        disabled={disabled}
        type="button"
      >
        {unit}
        <ChevronDownIcon aria-hidden className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-28">
        <DropdownMenuRadioGroup onValueChange={choice.onChange} value={choice.value}>
          {choice.options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const CUSTOM_SLIPPAGE = "custom";

/**
 * A slippage tolerance as a summary row's value: the tolerance, which opens the presets and Custom
 * under it. The panel stays open while the choice is no tolerance the range allows, and names the
 * range, so a tolerance the API would refuse is never left behind closed.
 *
 * @param props.id - Prefixes the control's ids.
 * @param props.label - Names the presets and the custom field.
 * @param props.labelId - The row label's id, which names the toggle with the value.
 * @param props.choice - The preset or custom percentage chosen.
 * @param props.range - The tolerances allowed, in basis points.
 * @param props.presets - The tolerances one press sets, in basis points.
 * @param props.open - Whether the panel is open.
 * @param props.onToggle - Opens or closes the panel.
 * @param props.onChange - Takes the new choice.
 */
export function EarnSlippageControl({
  id,
  label,
  labelId,
  choice,
  range,
  presets,
  open,
  onToggle,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  labelId: string;
  choice: EarnSlippageChoice;
  range: EarnSlippageRange;
  presets: readonly number[];
  open: boolean;
  onToggle: () => void;
  onChange: (choice: EarnSlippageChoice) => void;
  disabled: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const bps = earnSlippageBps(choice, range);
  const expanded = open || bps === undefined;
  const valueId = `${id}-value`;
  const panelId = `${id}-panel`;
  return (
    // A summary row's value is a `dd`, which takes blocks, so the panel can sit under the toggle.
    <div className="flex max-w-full flex-col items-end gap-2">
      <button
        type="button"
        aria-labelledby={`${labelId} ${valueId}`}
        aria-controls={expanded ? panelId : undefined}
        aria-expanded={expanded}
        disabled={disabled}
        className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded-sm text-body text-primary tabular-nums hover:text-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-strong disabled:pointer-events-none disabled:opacity-40"
        // While the choice is no tolerance the panel cannot close, so a press changes nothing:
        // toggling here would close it under the user on their next valid keystroke.
        onClick={bps === undefined ? undefined : onToggle}
      >
        <span id={valueId}>
          {bps === undefined
            ? t("DashboardEarn.core.slippageNotSet")
            : formatBasisPoints(bps, locale)}
        </span>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-4 text-tertiary transition-transform duration-150 ease-out motion-reduce:transition-none",
            expanded && "rotate-180"
          )}
        />
      </button>
      {expanded ? (
        <EarnSlippagePanel
          id={id}
          label={label}
          choice={choice}
          bps={bps}
          range={range}
          presets={presets}
          onChange={onChange}
          disabled={disabled}
        />
      ) : null}
    </div>
  );
}

/**
 * The slippage control's panel: the presets and Custom, then the range a tolerance must fall in,
 * read out as an error while the choice is outside it.
 *
 * @param props.bps - The choice in basis points; undefined while it is outside the range.
 */
function EarnSlippagePanel({
  id,
  label,
  choice,
  bps,
  range,
  presets,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  choice: EarnSlippageChoice;
  bps: number | undefined;
  range: EarnSlippageRange;
  presets: readonly number[];
  onChange: (choice: EarnSlippageChoice) => void;
  disabled: boolean;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const rangeId = `${id}-range`;
  const bounds = {
    min: formatBasisPoints(range.min, locale),
    max: formatBasisPoints(range.max, locale),
  };
  return (
    // The choices sit under the value they set, as a summary row's value does.
    <div id={`${id}-panel`} className="flex max-w-full flex-col items-end gap-2">
      <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
        <SegmentedControl
          ariaLabel={label}
          disabled={disabled}
          options={[
            ...presets.map((preset) => ({
              value: String(preset),
              label: formatBasisPoints(preset, locale),
            })),
            { value: CUSTOM_SLIPPAGE, label: t("DashboardEarn.core.slippageCustom") },
          ]}
          value={choice.kind === "preset" ? String(choice.bps) : CUSTOM_SLIPPAGE}
          onChange={(value) => {
            if (value === CUSTOM_SLIPPAGE) {
              // Custom starts from the tolerance on screen, so switching never changes it.
              if (choice.kind === "preset") {
                onChange({ kind: "custom", text: bpsToPercentText(choice.bps) });
              }
              return;
            }
            const preset = presets.find((candidate) => String(candidate) === value);
            if (preset !== undefined) onChange({ kind: "preset", bps: preset });
          }}
        />
        {choice.kind === "custom" ? (
          <Input
            id={`${id}-custom`}
            size="md"
            inputMode="decimal"
            autoComplete="off"
            className="w-24 shrink-0"
            inputClassName="text-right tabular-nums"
            aria-label={t("DashboardEarn.core.slippageCustomLabel", { label })}
            aria-invalid={bps === undefined ? true : undefined}
            aria-describedby={rangeId}
            value={choice.text}
            disabled={disabled}
            action={
              <span aria-hidden="true" className="text-body text-tertiary">
                %
              </span>
            }
            onChange={(event) => onChange({ kind: "custom", text: event.target.value })}
          />
        ) : null}
      </div>
      <p
        id={rangeId}
        role={bps === undefined ? "alert" : undefined}
        className={cn("text-meta", bps === undefined ? "text-error" : "text-tertiary")}
      >
        {bps === undefined
          ? t("DashboardEarn.core.slippageOutOfRange", bounds)
          : t("DashboardEarn.core.slippageAllowed", bounds)}
      </p>
    </div>
  );
}

/**
 * A summary row's label with an (i) that explains it.
 *
 * @param props.id - The label's id, for a control in the row's value that it names.
 * @param props.label - The row's label.
 * @param props.hint - What the (i) says.
 */
export function EarnSummaryLabel({
  id,
  label,
  hint,
}: {
  id?: string;
  label: string;
  hint: string;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      <span id={id}>{label}</span>
      <InfoHint text={hint} />
    </span>
  );
}
