// A bunker owner's private notes, in bunker mode. The wallet signs the derivation message once, then
// the text of each spend, and this browser proves each signature in a worker. A local wallet pays,
// and the shared PDA owns the notes, so no transaction names the owner.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";

import { api, type PrivateAction, type Wallet } from "@/api";
import type { Connected } from "@/browser-wallet";
import { describe } from "@/errors";
import { explorerUrl, MINTS, tokenAmount } from "@/known";
import { derivationStore, register, type Sent, type Step, spend, unlock } from "@/private-bunker";
import { useBunkerMode, useConnectedWallet, useWallets } from "@/queries";

const USDC = MINTS.find((mint) => mint.symbol === "USDC");
const STEPS: Record<Step, string> = {
  preparing: "The service builds the pool's spend…",
  signing: "Waiting for the wallet to sign the text…",
  proving: "Proving the signature in this browser…",
  sending: "The local wallet sends it…",
};

type Run = { step: Step } | { sent: Sent; label: string } | { failed: string } | null;

export function PrivateBunker() {
  const connected = useConnectedWallet();
  const mode = useBunkerMode();
  const owner = connected?.account.address ?? null;
  const derivation = useSyncExternalStore(derivationStore.subscribe, () =>
    owner === null ? null : derivationStore.get(owner)
  );

  if (!mode || connected === null) return null;

  return (
    <div className="card f-section">
      <div>
        <div className="section-title">Private bunker</div>
        <div className="section-sub">
          The wallet signs text only. This browser proves that its signature and keys own every
          note, and the chain sees neither the owner nor the amounts.
        </div>
      </div>
      {derivation === null ? (
        <Unlock connected={connected} />
      ) : (
        <Notes connected={connected} derivation={derivation} />
      )}
    </div>
  );
}

function Unlock({ connected }: { connected: Connected }) {
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const start = () => {
    setBusy(true);
    unlock(connected)
      .catch((error: unknown) => setFailure(describe(error)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="data-rows">
      <button type="button" className="btn btn-sec-sm" disabled={busy} onClick={start}>
        {busy ? `Waiting for ${connected.wallet.name}…` : "Unlock private notes"}
      </button>
      <div className="section-sub">The wallet signs the Privacy Rings derivation message once.</div>
      {failure !== null && <div className="callout callout-red error-text">{failure}</div>}
    </div>
  );
}

function Notes({ connected, derivation }: { connected: Connected; derivation: string }) {
  const owner = connected.account.address;
  const wallets = (useWallets().data ?? []).filter((wallet) => wallet.address !== owner);
  const [feePayer, setFeePayer] = useState<string | null>(null);
  const [run, setRun] = useState<Run>(null);
  const [text, setText] = useState<string | null>(null);
  const client = useQueryClient();
  const notes = useQuery({
    queryKey: ["private-notes", owner],
    queryFn: () => api.privateNotes(owner, derivation),
    staleTime: 0,
  });
  const payer = feePayer ?? wallets[0]?.address ?? null;
  const busy = run !== null && "step" in run;

  const go = (label: string, work: (payer: string) => Promise<Sent>) => {
    if (payer === null) return;

    setText(null);
    work(payer)
      .then((sent) => setRun({ sent, label }))
      .catch((error: unknown) => setRun({ failed: describe(error) }))
      .finally(() =>
        setTimeout(() => client.invalidateQueries({ queryKey: ["private-notes", owner] }), 3000)
      );
  };
  const hooks = {
    onStep: (step: Step) => setRun({ step }),
    review: ({ text }: { text: string }) => setText(text),
  };
  const act = (label: string, action: PrivateAction) =>
    go(label, (payer) => spend(connected, derivation, payer, action, hooks));

  return (
    <div className="data-rows">
      <PayerSelect wallets={wallets} value={payer} onChange={setFeePayer} />
      {notes.error !== null && (
        <div className="callout callout-red error-text">{describe(notes.error)}</div>
      )}
      {notes.data !== undefined && !notes.data.registered && (
        <button
          type="button"
          className="btn btn-sec-sm"
          disabled={busy || payer === null}
          onClick={() =>
            go("Registered", (payer) => register(owner, derivation, payer, hooks.onStep))
          }
        >
          Register in the user tree
        </button>
      )}
      {notes.data?.registered === true && (
        <>
          <Held notes={notes.data.notes} />
          <Actions wallets={wallets} payer={payer} busy={busy} onAct={act} />
        </>
      )}
      {text !== null && <pre className="bunker-text">{text.trimEnd()}</pre>}
      <Progress run={run} />
    </div>
  );
}

function PayerSelect(props: {
  wallets: Wallet[];
  value: string | null;
  onChange: (value: string) => void;
}) {
  return (
    <div className="f-col">
      <label className="input-lbl" htmlFor="private-payer">
        Fee payer, and the depositor of a shield
      </label>
      <select
        id="private-payer"
        className="select"
        value={props.value ?? ""}
        onChange={(event) => props.onChange(event.target.value)}
      >
        {props.wallets.map((wallet) => (
          <option key={wallet.address} value={wallet.address}>
            {wallet.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function Held({ notes }: { notes: { mint: string; amount: string }[] }) {
  return (
    <div className="data-row">
      <span className="dr-label">Notes</span>
      <span className="dr-value ring-value">
        {notes.length === 0
          ? "none"
          : notes.map((note) => tokenAmount(note.mint, note.amount)).join(" · ")}
      </span>
    </div>
  );
}

function Actions(props: {
  wallets: Wallet[];
  payer: string | null;
  busy: boolean;
  onAct: (label: string, action: PrivateAction) => void;
}) {
  const [amount, setAmount] = useState("10");
  const [recipient, setRecipient] = useState<string | null>(null);
  const to = recipient ?? props.wallets.at(-1)?.address ?? "";
  const units = USDC === undefined ? null : Math.round(Number(amount) * 10 ** USDC.decimals);
  const ready =
    !props.busy && props.payer !== null && units !== null && units > 0 && USDC !== undefined;
  const mint = USDC?.address ?? "";

  return (
    <div className="f-col">
      <label className="input-lbl" htmlFor="private-amount">
        USDC
      </label>
      <input
        id="private-amount"
        className="input"
        value={amount}
        onChange={(event) => setAmount(event.target.value)}
      />
      <button
        type="button"
        className="btn btn-sec-sm"
        disabled={!ready}
        onClick={() => props.onAct("Shielded", { kind: "shield", mint, amount: String(units) })}
      >
        Shield from the fee payer
      </button>
      <label className="input-lbl" htmlFor="private-recipient">
        Recipient, an owner of the pool
      </label>
      <input
        id="private-recipient"
        className="input"
        value={to}
        onChange={(event) => setRecipient(event.target.value)}
      />
      <button
        type="button"
        className="btn btn-sec-sm"
        disabled={!ready || to === ""}
        onClick={() =>
          props.onAct("Sent", { kind: "transfer", mint, amount: String(units), recipient: to })
        }
      >
        Send privately
      </button>
    </div>
  );
}

function Progress({ run }: { run: Run }) {
  if (run === null) return null;

  if ("step" in run) return <div className="section-sub">{STEPS[run.step]}</div>;

  if ("failed" in run) return <div className="callout callout-red error-text">{run.failed}</div>;

  const { proved, signature } = run.sent;
  const threads = proved.threads === 1 ? "one thread" : `${proved.threads} threads`;

  return (
    <div className="callout">
      {run.label}. This browser proved it in {proved.seconds.toFixed(1)} s on {threads}.{" "}
      <a href={explorerUrl("tx", signature)} target="_blank" rel="noreferrer">
        {signature.slice(0, 8)}…
      </a>
    </div>
  );
}
