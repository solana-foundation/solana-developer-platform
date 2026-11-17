// The Try it console in bunker mode: the service prepares the text, the browser wallet signs that
// text, and a local wallet sends the transaction and pays its fees. The text is all that the owner
// signs, so the card shows it byte for byte.

import { useState } from "react";

import { api, type BunkerPrepared, type Wallet } from "@/api";
import { sendSigned, signText } from "@/bunker";
import { Card, OutcomeHead, RunButton, SendResult, timed } from "@/components/Console";
import { balanceChanges } from "@/landed";
import { useConnectedWallet } from "@/queries";
import type { Landed, Outcome } from "@/run";

interface Props {
  request: object;
  owner: string;
  ready: boolean;
  wallets: Wallet[];
  onSent: (signature: string) => void;
}

export function BunkerConsole(props: Props) {
  const connected = useConnectedWallet();
  const [prepared, setPrepared] = useState<Outcome<BunkerPrepared> | null>(null);
  const [landed, setLanded] = useState<Outcome<Landed> | null>(null);
  const [busy, setBusy] = useState(false);
  const walletName = connected?.wallet.name ?? "the wallet";
  const feePayer = feePayerOf(props.request);

  const prepare = async () => {
    setBusy(true);
    setLanded(null);
    setPrepared(await timed(() => api.bunkerPrepare(props.owner, props.request)));
    setBusy(false);
  };

  const signAndSend = async (text: BunkerPrepared) => {
    if (connected === null || feePayer === null) return;

    setBusy(true);
    const outcome = await timed(async () => {
      const signature = await sendSigned(text, await signText(connected, text), feePayer);
      props.onSent(signature);

      return { signature, changes: await balanceChanges(signature) };
    });
    setLanded(outcome);
    setBusy(false);
  };

  return (
    <div className="console">
      <div className="console-head">
        <div className="section-title">Try it</div>
      </div>

      <Card number={1} title="POST /v1/bunker/prepare" host="intents service">
        <RunButton
          label={busy ? "Sending…" : "Send request"}
          disabled={busy || !props.ready}
          onClick={prepare}
        />
        {prepared !== null && <Prepared outcome={prepared} walletName={walletName} />}
      </Card>

      {prepared?.ok === true && (
        <Card
          number={2}
          title={`signMessage, then POST /send`}
          host={`${walletName}, then the local wallet`}
        >
          {feePayer === null ? (
            <div className="callout callout-red">The request names no fee payer.</div>
          ) : (
            <RunButton
              label={busy ? `Waiting for ${walletName}…` : `Sign in ${walletName} and send`}
              disabled={busy || connected === null || landed?.ok === true}
              onClick={() => signAndSend(prepared.value)}
            />
          )}
          {landed !== null && <SendResult outcome={landed} wallets={props.wallets} />}
        </Card>
      )}
    </div>
  );
}

function Prepared({
  outcome,
  walletName,
}: {
  outcome: Outcome<BunkerPrepared>;
  walletName: string;
}) {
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
      <OutcomeHead outcome={outcome} okLabel="Prepared" />
      <div className="section-sub">
        {walletName} shows this text and signs it. The bunker runs nothing else.
      </div>
      <div className="code">
        <pre className="bunker-text">{outcome.value.text}</pre>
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
