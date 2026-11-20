/// A labelled toggle, with a line that says what it does.
export function Switch(props: {
  label: string;
  sub: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="switch-row">
      <span>
        <span className="switch-label">{props.label}</span>
        <span className="section-sub">{props.sub}</span>
      </span>
      <span className="toggle">
        <input
          type="checkbox"
          checked={props.checked}
          onChange={(event) => props.onChange(event.target.checked)}
        />
        <span className="toggle-track" />
        <span className="toggle-thumb" />
      </span>
    </label>
  );
}
