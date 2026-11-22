import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import type { Bunker } from "@/api";
import type { Connected } from "@/browser-wallet";
import { saveBunkerPolicy } from "@/bunker";
import { errorMessage } from "@/errors";
import { queryClient } from "@/queries";

const PRESETS = [
  { seconds: 60, label: "1 minute" },
  { seconds: 300, label: "5 minutes" },
  { seconds: 900, label: "15 minutes" },
  { seconds: 3600, label: "1 hour" },
  { seconds: 86400, label: "24 hours" },
];

export function BunkerSettings({ connected, bunker }: { connected: Connected; bunker: Bunker }) {
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? String(bunker.maxMessageAgeSeconds);
  const seconds = Number(value);
  const save = useMutation({
    mutationFn: () => saveBunkerPolicy(connected, bunker, seconds),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["bunker", connected.account.address] });
      setDraft(null);
    },
  });
  const valid = Number.isInteger(seconds) && seconds > 0 && seconds <= 4_294_967_295;

  return (
    <div className="bunker-settings">
      <LifetimeInput value={value} disabled={save.isPending} onChange={setDraft} />
      <div className="section-sub">
        Changes require your text signature and invalidate pending messages.
      </div>
      <button
        type="button"
        className="btn btn-sec-sm"
        disabled={save.isPending || !valid || seconds === bunker.maxMessageAgeSeconds}
        onClick={() => save.mutate()}
      >
        {save.isPending ? "Saving…" : "Save message lifetime"}
      </button>
      {save.isError && (
        <div className="callout callout-red error-text">{errorMessage(save.error)}</div>
      )}
      {save.isSuccess && (
        <div className="section-sub" role="status">
          Message lifetime saved.
        </div>
      )}
    </div>
  );
}

function LifetimeInput({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [custom, setCustom] = useState(false);
  const seconds = Number(value);
  const selected =
    custom || !PRESETS.some((preset) => preset.seconds === seconds) ? "custom" : value;

  return (
    <>
      <label className="form-label" htmlFor="bunker-message-age">
        Maximum message lifetime
      </label>
      <select
        id="bunker-message-age"
        className="select"
        value={selected}
        disabled={disabled}
        onChange={(event) => {
          setCustom(event.target.value === "custom");
          if (event.target.value !== "custom") onChange(event.target.value);
        }}
      >
        {PRESETS.map((preset) => (
          <option key={preset.seconds} value={preset.seconds}>
            {preset.label}
          </option>
        ))}
        <option value="custom">Custom</option>
      </select>
      {selected === "custom" && (
        <label className="form-label">
          Seconds
          <input
            className="input"
            type="number"
            min="1"
            max="4294967295"
            step="1"
            value={value}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
          />
        </label>
      )}
    </>
  );
}
