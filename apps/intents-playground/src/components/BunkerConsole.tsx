// The Try it console in bunker mode: the service prepares the text, the browser wallet signs that
// text, and a local wallet sends the transaction and pays its fees. The text is all that the owner
// signs, so the card shows it byte for byte before the wallet asks.

import { useState } from "react";

import { api, type BunkerPrepared, type Wallet } from "@/api";
import { sendSigned, signText } from "@/bunker";
import { Snippets } from "@/components/Code";
import { Card, OutcomeHead, RunButton, SendResult, timed } from "@/components/Console";
import { balanceChanges } from "@/landed";
import { useConnectedWallet } from "@/queries";
import type { Landed, Outcome } from "@/run";
import { bunkerPrepareSnippets, bunkerSendSnippets } from "@/snippets";
import { isTestWallet } from "@/test-wallet";

interface Props {
  request: object;
  owner: string;
  ready: boolean;
  wallets: Wallet[];
  onSent: (signature: string) => void;
}

type Phase = "idle" | "preparing" | "signing" | "sending";

export function BunkerConsole(props: Props) {
  const connected = useConnectedWallet();
  const [prepared, setPrepared] = useState<Outcome<BunkerPrepared> | null>(null);
  const [signed, setSigned] = useState<Outcome<string> | null>(null);
  const [landed, setLanded] = useState<Outcome<Landed> | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const walletName = connected?.wallet.name ?? "the wallet";
  const prompts = connected !== null && !isTestWallet(connected.wallet);
  const feePayer = feePayerOf(props.request);
  const feePayerName = props.wallets.find((wallet) => wallet.address === feePayer)?.name;

  const prepare = async () => {
    setPhase("preparing");
    setSigned(null);
    setLanded(null);
    setPrepared(await timed(() => api.bunkerPrepare(props.owner, props.request)));
    setPhase("idle");
  };

  const signAndSend = async (text: BunkerPrepared) => {
    if (connected === null || feePayer === null) return;

    setPhase("signing");
    const signature = await timed(() => signText(connected, text));
    setSigned(signature);

    if (signature.ok) {
      setPhase("sending");
      setLanded(
        await timed(async () => {
          const sent = await sendSigned(text, signature.value, feePayer);
          props.onSent(sent);

          return { signature: sent, changes: await balanceChanges(sent) };
        })
      );
    }

    setPhase("idle");
  };

  return (
    <div className="console">
      <div className="console-head">
        <div className="section-title">Try it</div>
      </div>

      <Card number={1} title="POST /v1/bunker/prepare" host="intents service">
        <Snippets snippets={bunkerPrepareSnippets(props.owner, props.request)} />
        <RunButton
          label={phase === "preparing" ? "Sending…" : "Send request"}
          disabled={phase !== "idle" || !props.ready}
          onClick={prepare}
        />
        {prepared !== null && (
          <Prepared outcome={prepared} walletName={walletName} prompts={prompts} />
        )}
      </Card>

      {prepared?.ok === true && (
        <Card
          number={2}
          title="signMessage, then POST /v1/bunker/transaction and /send"
          host={`${walletName}, then ${feePayerName ?? "the local wallet"}`}
        >
          {feePayer !== null && <Snippets snippets={bunkerSendSnippets(feePayer)} />}
          {feePayer === null ? (
            <div className="callout callout-red">The request names no fee payer.</div>
          ) : (
            <RunButton
              label={signLabel(phase, walletName)}
              disabled={phase !== "idle" || connected === null || landed?.ok === true}
              onClick={() => signAndSend(prepared.value)}
            />
          )}
          {signed !== null && <Signed outcome={signed} />}
          {landed !== null && <SendResult outcome={landed} wallets={props.wallets} />}
        </Card>
      )}
    </div>
  );
}

function signLabel(phase: Phase, walletName: string): string {
  switch (phase) {
    case "signing":
      return `Waiting for ${walletName}…`;
    case "sending":
      return "Sending…";
    default:
      return `Sign in ${walletName} and send`;
  }
}

function Prepared(props: {
  outcome: Outcome<BunkerPrepared>;
  walletName: string;
  prompts: boolean;
}) {
  if (!props.outcome.ok) {
    return (
      <div className="result">
        <OutcomeHead outcome={props.outcome} okLabel="" />
        <div className="callout callout-red error-text">{props.outcome.error.message}</div>
      </div>
    );
  }

  const { text, owner } = props.outcome.value;

  return (
    <div className="result">
      <OutcomeHead outcome={props.outcome} okLabel="Prepared" />
      <div className="bunker-signs">
        <div className="bunker-signs-head">
          <span className="section-title">What the owner signs</span>
          <span className="section-sub">
            {new TextEncoder().encode(text).length} bytes of UTF-8, signed by <code>{owner}</code>
          </span>
        </div>
        <pre className="bunker-text">{text}</pre>
      </div>
      <div className="section-sub">
        {props.prompts
          ? `${props.walletName} shows this text in its signing prompt. The bunker runs nothing else.`
          : "The test key signs this text with no prompt. A real wallet shows it first. The bunker runs nothing else."}
      </div>
    </div>
  );
}

function Signed({ outcome }: { outcome: Outcome<string> }) {
  if (!outcome.ok) {
    return (
      <div className="result">
        <OutcomeHead outcome={outcome} okLabel="" />
        <div className="callout callout-red error-text">{outcome.error.message}</div>
      </div>
    );
  }

  return (
    <div className="result">
      <OutcomeHead outcome={outcome} okLabel="Signed" />
      <div className="data-row">
        <span className="dr-label">Signature, checked in the page</span>
        <span className="dr-value long-value">
          <code>{outcome.value}</code>
        </span>
      </div>
    </div>
  );
}

function feePayerOf(request: object): string | null {
  const payers: unknown = Reflect.get(request, "payers");
  const fee: unknown =
    typeof payers === "object" && payers !== null ? Reflect.get(payers, "fee") : null;

  return typeof fee === "string" ? fee : null;
}
