// The Try it console of a read interface: one `POST /v1/read` and its outputs. A read signs nothing
// and lands nothing, so its outputs prove nothing onchain (`DESIGN.md`, 4.20).

import { useState } from "react";

import { api, isReadAmount, type ReadAnswer, type ReadBody } from "@/api";
import { Snippets } from "@/components/Code";
import { Card, ErrorView, OutcomeHead, RunButton, timed } from "@/components/Console";
import { JsonView } from "@/components/JsonView";
import type { Outcome } from "@/run";
import { readSnippets } from "@/snippets";

interface Props {
  /// The plan request that the form writes. Its one intent names the read.
  request: object;
  ready: boolean;
}

export function ReadConsole({ request, ready }: Props) {
  const [outcome, setOutcome] = useState<Outcome<ReadAnswer> | null>(null);
  const [busy, setBusy] = useState(false);
  const body = readBody(request);

  const read = async () => {
    setBusy(true);
    setOutcome(await timed(() => api.read(body)));
    setBusy(false);
  };

  return (
    <div className="console">
      <div className="console-head">
        <div className="section-title">Try it</div>
      </div>
      <Card number={1} title="POST /v1/read" host="intents service">
        <Snippets snippets={readSnippets(body)} />
        <RunButton label={busy ? "Reading…" : "Read"} disabled={busy || !ready} onClick={read} />
        {outcome !== null && <ReadResult outcome={outcome} />}
      </Card>
    </div>
  );
}

function ReadResult({ outcome }: { outcome: Outcome<ReadAnswer> }) {
  if (!outcome.ok) {
    return (
      <div className="result">
        <OutcomeHead outcome={outcome} okLabel="" />
        <ErrorView error={outcome.error} />
      </div>
    );
  }

  const { value } = outcome;
  const calls = Object.entries(value.rpcCalls).filter(([, count]) => count > 0);

  return (
    <div className="result">
      <OutcomeHead outcome={outcome} okLabel="200" />
      <div className="callout callout-green read-message">{value.message}</div>
      <table className="read-outputs">
        <tbody>
          {Object.entries(value.outputs).map(([name, output]) => (
            <tr key={name}>
              <th>{name}</th>
              <td>
                <OutputValue value={output} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="section-sub">
        {value.implementation}, {readKind(value.recipe)} ·{" "}
        {calls.length === 0
          ? "no RPC call, from the cache"
          : calls.map(([method, count]) => `${count} ${method}`).join(", ")}
      </div>
      <div className="section-sub">
        A read lands nothing and proves nothing onchain. A transaction that uses an output still
        bounds its amounts with its own guarantees.
      </div>
      <JsonView value={value} />
    </div>
  );
}

function OutputValue({ value }: { value: unknown }) {
  if (isReadAmount(value)) {
    return (
      <span>
        <code>{value.uiAmountString}</code>{" "}
        <span className="section-sub">
          {value.amount} base units, {value.decimals} decimals of {value.mint}
        </span>
      </span>
    );
  }

  if (!Array.isArray(value)) return <code>{String(value)}</code>;

  return (
    <details>
      <summary>{value.length} items</summary>
      <ol className="read-list">
        {value.map((item) => (
          <li key={String(item)}>
            <code>{String(item)}</code>
          </li>
        ))}
      </ol>
    </details>
  );
}

/// A read's recipe in words: the `read` recipe reads account bytes, and an endpoint answers a list.
function readKind(recipe: string): string {
  if (recipe === "read") return "a static read";
  if (recipe === "remote outputs") return "an endpoint's read";

  return `a ${recipe} read`;
}

/// The read that the plan request's one intent names.
function readBody(request: object): ReadBody {
  const intents = Reflect.get(request, "intents");
  const intent: Record<string, unknown> = Array.isArray(intents) ? (intents[0] ?? {}) : {};
  const options = intent.options as { allowUnapproved?: boolean } | undefined;

  return {
    interface: String(intent.interface ?? ""),
    implementation: String(intent.implementation ?? ""),
    inputs: (intent.inputs as Record<string, unknown> | undefined) ?? {},
    ...(options?.allowUnapproved === true ? { allowUnapproved: true } : {}),
  };
}
