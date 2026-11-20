import { useState } from "react";

import type { Input, Wallet } from "@/api";
import { AddLabel } from "@/components/AddLabel";
import type { FormValues } from "@/intent";
import { MINTS, VAULTS } from "@/known";
import { inputKind, type Suggestion } from "@/labels";

interface Props {
  input: Input;
  values: FormValues;
  wallets: Wallet[];
  /// The entries of the interface's suggestions list, or `null` when it names none.
  suggestions: Suggestion[] | null;
  onChange: (name: string, value: string) => void;
}

interface Choice {
  label: string;
  value: string;
}

/// The choices that an input offers: the suggested entries of the input's kind, each with its
/// publisher. Without them, wallets for an address, known vaults for a vault, and symbols for a
/// mint. Any other value is typed.
function choices(input: Input, wallets: Wallet[], suggestions: Suggestion[] | null): Choice[] {
  const suggested = (suggestions ?? [])
    .filter((entry) => entry.kind === input.labelKind)
    .map((entry) => ({ label: `${entry.label} · ${entry.publisher}`, value: entry.address }));

  if (suggested.length > 0) {
    return suggested;
  }

  if (input.type === "mint") {
    return MINTS.map((mint) => ({ label: mint.symbol, value: mint.address }));
  }

  if (input.type !== "address") {
    return [];
  }

  const known = input.name === "vault" ? VAULTS : wallets;

  return known.map((entry) => ({ label: entry.name, value: entry.address }));
}

/// A nested intent, as the request writes it.
const INTENT_EXAMPLE = `{
  "interface": "solana.org/token.transfer@^1",
  "implementation": "solana.org/system.token.transfer@^1",
  "inputs": { "from": "…", "to": "…", "mint": "11111111111111111111111111111111", "amount": "100000000" }
}`;

/// A JSON box for a nested intent: a stated intent input, or the witness of an intent output.
export function IntentJsonField(props: {
  id: string;
  label: string;
  tag: string;
  value: string;
  hint: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="f-col">
      <label className="input-lbl" htmlFor={props.id}>
        {props.label}
        <span className="field-tags">
          <span className="type-pill">{props.tag}</span>
        </span>
      </label>
      <textarea
        id={props.id}
        className="input"
        rows={6}
        value={props.value}
        placeholder={INTENT_EXAMPLE}
        onChange={(event) => props.onChange(event.target.value)}
      />
      <div className="input-hint">{props.hint}</div>
    </div>
  );
}

export function InputField(props: Props) {
  const { input, values, onChange } = props;

  if (input.type === "intent") {
    return (
      <IntentJsonField
        id={`input-${input.name}`}
        label={input.name}
        tag="intent"
        value={values[input.name] ?? ""}
        hint="The intent that this one states, in base units. The message shows its outcome and guarantees."
        onChange={(text) => onChange(input.name, text)}
      />
    );
  }

  return <ValueField {...props} />;
}

/// An input whose value is one value: a choice of known ones, or typed.
function ValueField({ input, values, wallets, suggestions, onChange }: Props) {
  const value = values[input.name] ?? "";
  const offered = choices(input, wallets, suggestions);
  const typed = value !== "" && !offered.some((choice) => choice.value === value);
  const [custom, setCustom] = useState(typed);
  const showText = custom || typed;

  return (
    <div className="f-col">
      <label className="input-lbl" htmlFor={`input-${input.name}`}>
        {input.name}
        <span className="field-tags">
          {input.signer && <span className="type-pill">signer</span>}
          {input.optional && <span className="type-pill">optional</span>}
          <span className="type-pill">{input.type}</span>
        </span>
      </label>

      {offered.length > 0 ? (
        <div className="f-row">
          <select
            id={`input-${input.name}`}
            className="select"
            value={showText ? "other" : value}
            onChange={(event) => {
              const other = event.target.value === "other";
              setCustom(other);
              onChange(input.name, other ? "" : event.target.value);
            }}
          >
            {input.optional && <option value="">None</option>}
            {offered.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
            <option value="other">Other address</option>
          </select>
          {showText && (
            <input
              className="input"
              value={value}
              placeholder="Base58 address"
              onChange={(event) => onChange(input.name, event.target.value)}
            />
          )}
        </div>
      ) : (
        <input
          id={`input-${input.name}`}
          className="input"
          value={value}
          placeholder={input.optional ? "Optional" : ""}
          onChange={(event) => onChange(input.name, event.target.value)}
        />
      )}

      {(input.type === "address" || input.type === "mint") && (
        <AddLabel address={value.trim()} kind={inputKind(input)} />
      )}

      {input.amountMint !== null && (
        <div className="input-hint">{amountHint(input.amountMint)}</div>
      )}
    </div>
  );
}

function amountHint(mint: string): string {
  return mint.startsWith("{outputs.")
    ? "A decimal, such as 1.5. The service reads the decimals of the account that the implementation binds to the mint."
    : "A decimal, such as 1.5. The service reads the mint's decimals.";
}
