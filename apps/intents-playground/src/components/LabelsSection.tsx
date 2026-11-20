import type { LabelEntry } from "@/api";
import { describe } from "@/errors";
import { shortAddress } from "@/known";
import { labelRuns } from "@/label-runs";
import { batches, bookProblem, missingFrom } from "@/labels";
import {
  useBook,
  useBunker,
  useLabelList,
  useLabelRun,
  useSuggestionLists,
  useSuggestions,
} from "@/queries";

/// The bunker's book, whose labels its signed text prints, then each organization list that an
/// interface names in `suggestions`. A list only suggests input values, and no message prints it.
export function LabelsSection() {
  const lists = useSuggestionLists();

  return (
    <section className="labels">
      <div className="labels-title">Labels</div>
      <Book />
      {lists.map((id) => (
        <SuggestionList key={id} id={id} />
      ))}
    </section>
  );
}

function Book() {
  const bunker = useBunker().data ?? null;
  const book = useBook();
  const entries = book.data?.entries ?? [];

  if (bunker === null) {
    return <div className="tree-empty">Connect a wallet to read its bunker's labels.</div>;
  }

  return (
    <details className="labels-list" open>
      <summary title={bunker.book}>
        My labels
        <span className="tree-count">{entries.length}</span>
      </summary>
      {book.error !== null && <div className="tree-empty error-text">{describe(book.error)}</div>}
      {book.data !== undefined && entries.length === 0 && (
        <div className="tree-empty">
          Your book holds no labels yet, so the text that you sign shows each address in full.
        </div>
      )}
      {entries.map((entry) => (
        <LabelRow key={entry.address} entry={entry} publisher={null} />
      ))}
    </details>
  );
}

function SuggestionList({ id }: { id: string }) {
  const list = useLabelList(id);
  const suggestions = useSuggestions(id) ?? [];
  const book = useBook().data ?? null;
  const runOpen = useLabelRun() !== null;
  const missing = book === null ? [] : missingFrom(book.entries, suggestions);
  const taken = suggestions.filter(
    (entry) => book !== null && bookProblem(book.entries, entry) !== null
  ).length;

  return (
    <details className="labels-list">
      <summary title={list.data?.address}>
        {id}
        <span className="tree-count">{suggestions.length}</span>
      </summary>
      {list.error !== null && <div className="tree-empty error-text">{describe(list.error)}</div>}
      <div className="tree-empty">Suggestions for input pickers. No message prints them.</div>
      {suggestions.map((entry) => (
        <LabelRow key={entry.address} entry={entry} publisher={entry.publisher} />
      ))}

      {book !== null && suggestions.length > 0 && (
        <div className="labels-save">
          <button
            type="button"
            className="btn btn-sec-sm"
            disabled={missing.length === 0 || runOpen}
            onClick={() => labelRuns.start(batches(missing))}
          >
            Save all to my labels
          </button>
          <span className="tree-empty">
            {saveNote(missing.length, batches(missing).length, taken)}
          </span>
        </div>
      )}
    </details>
  );
}

/// "4 new, in 1 intent. 1 skipped: your book gives its label to another address."
function saveNote(missing: number, intents: number, taken: number): string {
  const added =
    missing === 0
      ? "Nothing new."
      : `${missing} new, in ${intents} intent${intents === 1 ? "" : "s"}.`;
  const skipped =
    taken === 0 ? "" : ` ${taken} skipped: your book gives the label to another address.`;

  return `${added}${skipped}`;
}

function LabelRow({ entry, publisher }: { entry: LabelEntry; publisher: string | null }) {
  return (
    <div className="label-row" title={entry.address}>
      <div className="label-row-top">
        <span className="tree-name">{entry.label}</span>
        {publisher !== null && <span className="badge badge-gray">{publisher}</span>}
      </div>
      <div className="label-row-meta">
        {entry.kind} · {shortAddress(entry.address)}
      </div>
    </div>
  );
}
