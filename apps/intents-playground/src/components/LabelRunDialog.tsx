import { useEffect, useRef } from "react";

import type { Wallet } from "@/api";
import { Console } from "@/components/Console";
import { labelRuns } from "@/label-runs";
import { labelsAddRequest } from "@/labels";
import { useBunker, useLabelRun, useRefreshBook } from "@/queries";

/// The open label run, over the page. The Try it panel keeps its own run under the dialog. The run
/// makes every call itself, because the person already chose the labels. The wallet still asks
/// before it signs each text.
export function LabelRunDialog({ feePayer, wallets }: { feePayer: string; wallets: Wallet[] }) {
  const run = useLabelRun();
  const bunker = useBunker().data ?? null;
  const refreshBook = useRefreshBook();
  const dialog = useRef<HTMLDialogElement>(null);
  const open = run !== null && bunker !== null;

  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);

  if (!open) return null;

  return (
    <dialog ref={dialog} className="label-run-dialog" onClose={labelRuns.close}>
      <div className="label-run-head">
        <span>
          Adds labels to your book
          {run.batches.length > 1 ? `, intent ${run.at + 1} of ${run.batches.length}` : ""}.
        </span>
        <button type="button" className="btn btn-sec-sm" onClick={labelRuns.close}>
          Close
        </button>
      </div>
      <Console
        key={`${run.serial} ${run.at}`}
        request={labelsAddRequest(bunker, feePayer, run.batches[run.at] ?? [])}
        recipe="static"
        tamper={false}
        ready={feePayer !== ""}
        wallets={wallets}
        onSent={() => undefined}
        autoRun
        onFinished={() => {
          refreshBook();
          labelRuns.advance();
        }}
      />
    </dialog>
  );
}
