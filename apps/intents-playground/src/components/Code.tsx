import { useState } from "react";

/// A snippet as it shows, and as it copies when the shown text leaves out a long value.
export interface Snippet {
  shown: string;
  copied: string;
}

/// A code block with a copy button. Code surfaces are the only place that the playground uses a
/// monospace font.
export function Code({ text, copy }: { text: string; copy?: string }) {
  const [copied, setCopied] = useState(false);
  const onCopy = () =>
    navigator.clipboard.writeText(copy ?? text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });

  return (
    <div className="code">
      <button type="button" className="btn btn-ghost code-copy" onClick={onCopy}>
        {copied ? "Copied" : "Copy"}
      </button>
      <pre>{text}</pre>
    </div>
  );
}

/// Snippets in several languages, one shown at a time.
export function Snippets({ snippets }: { snippets: Record<string, string | Snippet> }) {
  const names = Object.keys(snippets);
  const [chosen, setChosen] = useState(names[0] ?? "");
  const snippet = snippets[chosen] ?? "";

  return (
    <div className="snippets">
      <div className="snippet-tabs">
        {names.map((name) => (
          <button
            type="button"
            key={name}
            className={`snippet-tab ${chosen === name ? "snippet-active" : ""}`}
            onClick={() => setChosen(name)}
          >
            {name}
          </button>
        ))}
      </div>
      {typeof snippet === "string" ? (
        <Code text={snippet} />
      ) : (
        <Code text={snippet.shown} copy={snippet.copied} />
      )}
    </div>
  );
}

/// The bytes as rows of 16, each with its offset.
export function hexDump(base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  const rows = Array.from({ length: Math.ceil(bytes.length / 16) }, (_, row) => {
    const slice = Array.from(bytes.slice(row * 16, row * 16 + 16));
    const hex = slice.map((byte) => byte.toString(16).padStart(2, "0")).join(" ");

    return `${(row * 16).toString(16).padStart(4, "0")}  ${hex}`;
  });

  return rows.join("\n");
}
