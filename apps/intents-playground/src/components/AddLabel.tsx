import { useId, useState } from "react";

import { isAddress } from "@/encoding";
import { shortAddress } from "@/known";
import { labelRuns } from "@/label-runs";
import { bookProblem, holds, kindProblem, labelProblem } from "@/labels";
import { nameOf } from "@/message";
import { useBook, useBunker, useWallets } from "@/queries";

const KINDS = ["wallet", "mint", "vault"];

/// A button that opens a form to name `address` in the bunker's book, or the book's label with a
/// button to change it. It shows only in bunker mode.
export function AddLabel({ address, kind }: { address: string; kind: string }) {
  const [open, setOpen] = useState(false);
  const bunker = useBunker().data ?? null;
  const current = useBook().data?.entries.find((entry) => entry.address === address) ?? null;

  if (bunker === null || !isAddress(address)) return null;

  if (open) {
    return <LabelForm key={address} address={address} kind={kind} onClose={() => setOpen(false)} />;
  }

  return (
    <div className="label-current">
      {current !== null && (
        <span className="input-hint">
          Your book names it <strong>{current.label}</strong>.
        </span>
      )}
      <button type="button" className="btn btn-ghost label-add" onClick={() => setOpen(true)}>
        {current === null ? "Add label" : "Change label"}
      </button>
    </div>
  );
}

/// One label for the bunker's book. It starts from the book's label, then from the name that the
/// page shows. The book can load after the form opens, so only a typed value is state. Saving it runs
/// one `labels.add` in a dialog.
export function LabelForm(props: { address: string; kind: string; onClose: () => void }) {
  const book = useBook().data?.entries ?? [];
  const wallets = useWallets().data ?? [];
  const current = book.find((entry) => entry.address === props.address);
  const [typedLabel, setLabel] = useState<string | null>(null);
  const [typedKind, setKind] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const label = typedLabel ?? current?.label ?? nameOf(props.address, wallets) ?? "";
  const kind = typedKind ?? current?.kind ?? props.kind;
  const kindsId = useId();

  const entry = { address: props.address, label, kind };
  const problem =
    labelProblem(label) ??
    kindProblem(kind) ??
    bookProblem(book, entry) ??
    (holds(book, entry) ? "Your book already holds this label." : null);

  const save = () => {
    setTried(true);

    if (problem === null) {
      labelRuns.start([[entry]]);
      props.onClose();
    }
  };

  return (
    <form
      className="label-form"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <div className="label-form-head" title={props.address}>
        Label {shortAddress(props.address)} in your book
      </div>
      {current !== undefined && (
        <div className="input-hint">
          Your book names it {current.label}. A new label replaces it.
        </div>
      )}

      <div className="f-row">
        <input
          className="input"
          aria-label="Label"
          placeholder="Label, such as Treasury"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
        <input
          className="input label-kind"
          aria-label="Kind"
          list={kindsId}
          value={kind}
          onChange={(event) => setKind(event.target.value)}
        />
        <datalist id={kindsId}>
          {KINDS.map((listed) => (
            <option key={listed} value={listed} />
          ))}
        </datalist>
      </div>

      {problem !== null && (tried || typedLabel !== null) && (
        <div className="input-hint error-text">{problem}</div>
      )}

      <div className="label-form-actions">
        <button type="button" className="btn btn-ghost" onClick={props.onClose}>
          Cancel
        </button>
        <button type="submit" className="btn btn-sec-sm">
          Add label
        </button>
      </div>
    </form>
  );
}
