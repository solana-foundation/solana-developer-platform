// The Try it console: each HTTP call of a request as a numbered card, with its code and its answer.
// A request of one transaction is two calls: `POST /v1/intents`, then the wallet's `POST /send`. A
// flow adds a `continue` call after each step.

import { type ReactNode, useEffect, useRef, useState } from "react";

import {
  type Answer,
  api,
  knownIntents,
  type Prover,
  type Recipe,
  ServiceError,
  type SignStep,
  type TextStep,
  type Wallet,
} from "@/api";
import {
  connectedWallet,
  signedTransaction,
  signerAddresses,
  signTransaction,
} from "@/browser-wallet";
import { signText } from "@/bunker";
import { LabelForm } from "@/components/AddLabel";
import { Snippets } from "@/components/Code";
import { JsonView } from "@/components/JsonView";
import { Instructions, ProposedAs, StepRows } from "@/components/Plan";
import { base58, fromBase58, fromBase64, toBase64 } from "@/encoding";
import { errorMessage } from "@/errors";
import { explorerUrl, programError, shortAddress } from "@/known";
import { addressKind } from "@/labels";
import { balanceChanges } from "@/landed";
import { nameOf, sections, tokens } from "@/message";
import { useBook, useBunker } from "@/queries";
import { surfnetRpc } from "@/rpc";
import {
  type Action,
  type Call,
  type CallError,
  type Landed,
  latestAnswer,
  nextAction,
  type Outcome,
} from "@/run";
import {
  buildSnippet,
  bunkerSendSnippets,
  compileSnippets,
  continueSnippet,
  sendSnippets,
  signTextSnippets,
  startSnippets,
} from "@/snippets";
import { type Verified, verifyPlan } from "@/verifier";

interface Props {
  request: object;
  recipe: Recipe | null;
  tamper: boolean;
  ready: boolean;
  wallets: Wallet[];
  onSent: (signature: string) => void;
  /// Makes every call as soon as the console opens.
  autoRun?: boolean;
  /// Runs once, when the last call of the request lands.
  onFinished?: () => void;
}

/// The browser's verification of one step, by the step's message bytes.
type Check =
  | { state: "checking" }
  | { state: "done"; verified: Verified }
  | { state: "failed"; message: string };

/// What the caller chose for the next call: to stop a flow, or to sign instructions that no segment
/// holds.
interface Choice {
  stop?: boolean;
  acceptUnverified?: boolean;
}

export function Console(props: Props) {
  const run = useRun(props);
  const { calls, action } = run;
  const latest = latestAnswer(calls);
  const first = calls[0];
  const warnings =
    first?.kind === "service" && first.outcome.ok ? first.outcome.value.warnings : [];
  const last = calls.at(-1);
  const failed = last !== undefined && !last.outcome.ok;
  const finished = latest !== null && action === null && !failed;
  const reported = useRef(false);

  useEffect(() => {
    if (finished && !reported.current) {
      reported.current = true;
      props.onFinished?.();
    }
  });

  return (
    <div className="console">
      <div className="console-head">
        <div className="section-title">Try it</div>
        <div className="console-actions">
          {action !== null && action.kind !== "compile" && (
            <button
              type="button"
              className="btn btn-sec-sm"
              disabled={run.busy || !props.ready}
              onClick={run.runAll}
            >
              Run every call
            </button>
          )}
          {calls.length > 0 && (
            <button
              type="button"
              className="btn btn-sec-sm"
              disabled={run.busy}
              onClick={run.reset}
            >
              Start over
            </button>
          )}
        </div>
      </div>

      {(warnings ?? []).map((warning) => (
        <div key={warning} className="callout callout-amber">
          {warning}
        </div>
      ))}
      {latest !== null && latest.answer.steps.length > 1 && (
        <StepsBar steps={finished ? allDone(latest.answer.steps) : latest.answer.steps} />
      )}

      {calls.map((call, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a call's position in the run is its identity.
        <CallCard key={index} number={index + 1} call={call} run={run} wallets={props.wallets} />
      ))}
      {action !== null && (
        <ActionCard number={calls.length + 1} action={action} run={run} props={props} />
      )}
      {finished && latest.answer.next.kind === "done" && (
        <div className="callout callout-green">Done. {latest.answer.next.message}.</div>
      )}
    </div>
  );
}

type Run = ReturnType<typeof useRun>;

/// The calls of one run. The parent keys the console by its request, so a new request starts a new
/// run.
function useRun(props: Props) {
  const [calls, setCalls] = useState<Call[]>([]);
  const [busy, setBusy] = useState(false);
  const [prover, setProver] = useState<Prover>("wallet");
  const { checks, verify, clearChecks } = useChecks();
  const made = useRef<Call[]>([]);
  const mounted = useRef(true);
  const action = nextAction(calls);

  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, []);

  // A bunker's transaction has no segment to verify: the bunker checks the signed text onchain.
  const pending = action?.kind === "send" && !byBunker(action.step) ? action.step : null;
  const pendingKey = pending?.transaction?.messageBytes ?? null;

  // A step to sign is verified as soon as it arrives, so its card shows the result.
  useEffect(() => {
    if (pending !== null && pendingKey !== null && checks[pendingKey] === undefined) {
      verify(pending).catch(() => undefined);
    }
  });

  const perform = async (next: Action, choice: Choice): Promise<Call> => {
    setBusy(true);
    try {
      const call = await callFor(next, choice, { ...props, prover, verify });
      made.current = [...made.current, call];
      if (mounted.current) setCalls(made.current);

      return call;
    } finally {
      setBusy(false);
    }
  };

  const runAll = async () => {
    for (
      let next = nextAction(made.current);
      next !== null && next.kind !== "compile" && mounted.current;
      next = nextAction(made.current)
    ) {
      if (next.kind === "continue" && next.checkAfter !== null) {
        await sleepUntil(next.checkAfter);
      }

      await perform(next, {});
    }
  };

  const reset = () => {
    made.current = [];
    setCalls([]);
    clearChecks();
  };

  const approveText = async (step: TextStep) => {
    await perform({ kind: "signText", step }, {});
    const next = nextAction(made.current);
    if (next?.kind === "continue") await perform(next, {});
  };

  const autoStarted = useRef(false);

  useEffect(() => {
    if (props.autoRun === true && !autoStarted.current) {
      autoStarted.current = true;
      runAll().catch(() => undefined);
    }
  });

  return { calls, action, busy, checks, prover, setProver, perform, approveText, runAll, reset };
}

/// The browser's verification of each step to sign.
function useChecks() {
  const [checks, setChecks] = useState<Record<string, Check>>({});

  const verify = async (step: SignStep): Promise<Verified> => {
    const transaction = step.transaction;

    if (transaction === undefined) throw new Error("the step holds no transaction");

    const key = transaction.messageBytes;
    setChecks((all) => ({ ...all, [key]: { state: "checking" } }));
    try {
      const verified = await verifyPlan(step, transaction);
      setChecks((all) => ({ ...all, [key]: { state: "done", verified } }));

      return verified;
    } catch (error) {
      setChecks((all) => ({ ...all, [key]: { state: "failed", message: errorMessage(error) } }));
      throw error;
    }
  };

  return { checks, verify, clearChecks: () => setChecks({}) };
}

interface CallContext extends Props {
  prover: Prover;
  verify: (step: SignStep) => Promise<Verified>;
}

async function callFor(action: Action, choice: Choice, context: CallContext): Promise<Call> {
  switch (action.kind) {
    case "start": {
      const outcome = await timed(() => api.start(context.request, context.tamper));

      return { kind: "service", route: "start", body: context.request, outcome };
    }
    case "continue": {
      const body = choice.stop === true ? { ...action.body, stop: true } : action.body;

      const outcome = await timed(() => api.resume(body));
      if (outcome.ok) {
        for (const transaction of outcome.value.transactions) context.onSent(transaction.signature);
      }

      return { kind: "service", route: "continue", body, outcome };
    }
    case "build": {
      const { step, spend } = action;
      const outcome = await timed(() => api.build(spend, context.prover));

      return { kind: "build", step, spend, prover: context.prover, outcome };
    }
    case "send": {
      const outcome = await timed(() => send(action.step, choice, context));

      return { kind: "send", step: action.step, outcome };
    }
    case "signText": {
      const outcome = await timed(() => signWithWallet(action.step));

      return { kind: "signText", step: action.step, outcome };
    }
    case "compile":
      throw new Error("the caller compiles the instructions itself");
  }
}

/// The connected wallet signs a bunker's text, and the page checks the signature.
async function signWithWallet(step: TextStep): Promise<string> {
  const connected = connectedWallet.get();

  if (connected === null) throw new Error("connect the bunker's owner wallet to sign its text");

  if (connected.account.address !== step.signer) {
    throw new Error(
      `the text is for ${step.signer}, and ${connected.account.address} is connected`
    );
  }

  return signText(connected, step.text);
}

/// A hint for the page's labels only. The service sets `checkedBy`, so it never decides what the
/// wallet signs.
function byBunker(step: SignStep): boolean {
  return step.checkedBy === "bunker";
}

/// Signs only a step whose verification proves its message. Instructions in no segment need the
/// caller's consent, and the wallet checks the same list again. A bunker's transaction carries its
/// owner's signed text, which the bunker checks onchain. The page sends it with no list: the wallet
/// reads its relay shape itself and signs it with the fee payer's key alone.
async function send(step: SignStep, choice: Choice, context: CallContext): Promise<Landed> {
  const transaction = step.transaction;

  if (transaction === undefined) throw new Error("the step holds no transaction");

  const accepted = byBunker(step)
    ? { unverified: [], intents: [] }
    : await acceptedBySigner(step, choice, context);
  const { signature } = await signAndSend(transaction, accepted.unverified, accepted.intents);
  context.onSent(signature);

  return { signature, changes: await balanceChanges(signature) };
}

/// The instructions in no segment that the signer accepts, and the intents that the wallet checks.
async function acceptedBySigner(
  step: SignStep,
  choice: Choice,
  context: CallContext
): Promise<{ unverified: number[]; intents: string[] }> {
  const verified = await context.verify(step);

  if (!verified.matches || verified.intents.length === 0) {
    throw new Error(
      "The transaction does not prove the step's message, so the wallet does not sign."
    );
  }

  if (verified.unverified.length > 0 && choice.acceptUnverified !== true) {
    throw new Error(`Instructions ${verified.unverified.join(", ")} are in no checked segment.`);
  }

  return { unverified: verified.unverified, intents: knownIntents(step) };
}

/// The connected browser wallet signs first when the transaction names it. The page sends a
/// transaction that holds every signature, and the local wallet adds the signatures of its own keys.
async function signAndSend(
  transaction: NonNullable<SignStep["transaction"]>,
  unverified: number[],
  intents: string[]
): Promise<{ signature: string }> {
  const message = fromBase64(transaction.messageBytes);
  const connected = connectedWallet.get();

  if (connected === null || !signerAddresses(message).includes(connected.account.address)) {
    return api.send(transaction, unverified, intents);
  }

  const presigned = transaction.presigned.map((entry) => ({
    address: entry.address,
    signature: fromBase58(entry.signature),
  }));
  const signature = await signTransaction(connected, message, presigned);
  const all = [...presigned, { address: connected.account.address, signature }];
  const complete = signedTransaction(message, all);

  if (complete === null) {
    return api.send(
      {
        ...transaction,
        presigned: all.map((entry) => ({ ...entry, signature: base58(entry.signature) })),
      },
      unverified,
      intents
    );
  }

  return { signature: await sendRaw(complete) };
}

async function sendRaw(transaction: Uint8Array): Promise<string> {
  const body = await surfnetRpc("sendTransaction", [
    toBase64(transaction),
    { encoding: "base64", preflightCommitment: "confirmed" },
  ]);
  const result = typeof body === "object" && body !== null ? Reflect.get(body, "result") : null;

  if (typeof result !== "string")
    throw new Error(`the surfnet refused the transaction: ${JSON.stringify(body)}`);

  return result;
}

export async function timed<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);

  try {
    const value = await run();

    return { ok: true, value, ms: ms() };
  } catch (error) {
    return { ok: false, error: callError(error), ms: ms() };
  }
}

function callError(error: unknown): CallError {
  if (error instanceof ServiceError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      logs: logsOf(error.details),
    };
  }

  return { status: null, code: "error", message: errorMessage(error), logs: [] };
}

function logsOf(details: unknown): string[] {
  const logs =
    typeof details === "object" && details !== null && "logs" in details ? details.logs : [];

  return Array.isArray(logs) ? logs.filter((log): log is string => typeof log === "string") : [];
}

function sleepUntil(time: string): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Date.parse(time) - Date.now())));
}

export function Card(props: { number: number; title: string; host: string; children: ReactNode }) {
  return (
    <section className="call">
      <header className="call-head">
        <span className="call-number">{props.number}</span>
        <span className="call-title">{props.title}</span>
        <span className="call-host">{props.host}</span>
      </header>
      {props.children}
    </section>
  );
}

export function RunButton(props: { label: string; disabled: boolean; onClick: () => void }) {
  return (
    <div className="call-run">
      <button
        type="button"
        className="btn btn-pri"
        disabled={props.disabled}
        onClick={props.onClick}
      >
        {props.label}
      </button>
    </div>
  );
}

function CallCard(props: { number: number; call: Call; run: Run; wallets: Wallet[] }) {
  const { number, call } = props;

  switch (call.kind) {
    case "service":
      return (
        <Card number={number} title={serviceTitle(call.route)} host="intents service">
          <Snippets
            snippets={
              call.route === "start"
                ? startSnippets(call.body)
                : { curl: continueSnippet(call.body) }
            }
          />
          <ServiceResult outcome={call.outcome} />
        </Card>
      );
    case "build":
      return (
        <Card number={number} title="POST /shielded/build" host="your wallet">
          <Snippets snippets={{ curl: buildSnippet(call.spend, call.prover) }} />
          <OutcomeHead outcome={call.outcome} okLabel="Built and proved" />
          {call.outcome.ok && <JsonView value={call.outcome.value} />}
        </Card>
      );
    case "send":
      return (
        <Card number={number} title="POST /send" host="your wallet">
          <SendBody step={call.step} run={props.run} wallets={props.wallets} />
          <SendResult outcome={call.outcome} wallets={props.wallets} />
        </Card>
      );
    case "signText":
      return (
        <Card number={number} title="signMessage" host="your wallet">
          <TextView step={call.step} wallets={props.wallets} />
          <Snippets snippets={signTextSnippets()} />
          <OutcomeHead outcome={call.outcome} okLabel="Signed" />
          {call.outcome.ok && (
            <div className="data-rows">
              <div className="data-row">
                <span className="dr-label">Signature, checked in the page</span>
                <span className="dr-value long-value">
                  <code>{call.outcome.value}</code>
                </span>
              </div>
            </div>
          )}
        </Card>
      );
  }
}

/// What a send shows: the browser's verification of the step, or for a bunker's transaction, the
/// text that the bunker checks onchain.
function SendBody(props: { step: SignStep; run: Run; wallets: Wallet[] }) {
  const { step } = props;
  const compiled = step.transaction?.messageBytes ?? "";

  if (byBunker(step)) {
    return (
      <>
        <div className="check-line check-good">
          ✓ The bunker checks the owner's signed text onchain.
        </div>
        <Snippets snippets={bunkerSendSnippets(compiled)} />
      </>
    );
  }

  return (
    <>
      <SignView step={step} check={checkOf(props.run, step)} wallets={props.wallets} />
      <Snippets snippets={sendSnippets(compiled)} />
    </>
  );
}

/// A bunker's text as the owner's wallet shows it, byte for byte.
function TextView(props: { step: TextStep; wallets: Wallet[] }) {
  const bytes = new TextEncoder().encode(props.step.text).length;

  return (
    <>
      <Approval message={props.step.text} wallets={props.wallets} />
      <div className="section-sub">
        {bytes} bytes of UTF-8, signed by {props.step.signer}. The bunker runs nothing else.
      </div>
    </>
  );
}

function serviceTitle(route: "start" | "continue"): string {
  return route === "start" ? "POST /v1/intents" : "POST /v1/intents/continue";
}

function checkOf(run: Run, step: SignStep): Check | undefined {
  return step.transaction === undefined ? undefined : run.checks[step.transaction.messageBytes];
}

function ActionCard(props: { number: number; action: Action; run: Run; props: Props }) {
  const { number, action, run } = props;
  const perform = (choice: Choice) => () => {
    run.perform(action, choice).catch(() => undefined);
  };

  switch (action.kind) {
    case "start":
      return (
        <Card number={number} title="POST /v1/intents" host="intents service">
          <Snippets snippets={startSnippets(props.props.request)} />
          <RunButton
            label={run.busy ? "Sending…" : "Send request"}
            disabled={run.busy || !props.props.ready}
            onClick={perform({})}
          />
        </Card>
      );
    case "continue":
      return <ContinueCard {...props} action={action} onRun={(stop) => perform({ stop })()} />;
    case "build":
      return <BuildCard number={number} action={action} run={run} onRun={perform({})} />;
    case "send":
      return <SendCard number={number} step={action.step} run={run} props={props.props} />;
    case "signText":
      return (
        <Card number={number} title="signMessage" host="your wallet">
          <TextView step={action.step} wallets={props.props.wallets} />
          <Snippets snippets={signTextSnippets()} />
          <RunButton
            label={run.busy ? "Signing…" : "Sign the text in your wallet"}
            disabled={run.busy}
            onClick={() => {
              run.approveText(action.step).catch(() => undefined);
            }}
          />
        </Card>
      );
    case "compile":
      return (
        <Card number={number} title="Compile, verify, and send" host="your code">
          <div className="section-sub">The plan holds the instructions alone.</div>
          <Snippets snippets={compileSnippets()} />
        </Card>
      );
  }
}

function SendCard(props: { number: number; step: SignStep; run: Run; props: Props }) {
  const { step, run } = props;
  const check = checkOf(run, step);
  const verified = check?.state === "done" ? check.verified : null;
  const proves = byBunker(step) || (verified?.matches === true && verified.intents.length > 0);
  const unverified = byBunker(step) ? 0 : (verified?.unverified.length ?? 0);

  return (
    <Card number={props.number} title="POST /send" host="your wallet">
      <SendBody step={step} run={run} wallets={props.props.wallets} />
      <RunButton
        label={
          run.busy
            ? "Signing…"
            : unverified > 0
              ? `Sign with ${unverified} unchecked instruction${unverified === 1 ? "" : "s"}`
              : "Sign and send"
        }
        disabled={run.busy || !proves}
        onClick={() => {
          run
            .perform({ kind: "send", step }, { acceptUnverified: unverified > 0 })
            .catch(() => undefined);
        }}
      />
    </Card>
  );
}

function ContinueCard(props: {
  number: number;
  action: Extract<Action, { kind: "continue" }>;
  run: Run;
  onRun: (stop: boolean) => void;
}) {
  const { action, run } = props;
  const latest = latestAnswer(run.calls);
  const next = latest?.answer.next;
  const stopped = latest?.answer.steps.some((step) => step.state === "stopped") ?? false;

  return (
    <Card number={props.number} title="POST /v1/intents/continue" host="intents service">
      {next?.kind === "wait" && (
        <div className="section-sub">
          Waits until {next.message}. Ask again after{" "}
          {new Date(next.checkAfter).toLocaleTimeString()}.
        </div>
      )}
      <Snippets snippets={{ curl: continueSnippet(action.body) }} />
      <div className="call-run">
        {action.flow && !stopped && (
          <button
            type="button"
            className="btn btn-sec"
            disabled={run.busy}
            onClick={() => props.onRun(true)}
          >
            Stop and recover
          </button>
        )}
        <button
          type="button"
          className="btn btn-pri"
          disabled={run.busy}
          onClick={() => props.onRun(false)}
        >
          {run.busy ? "Sending…" : "Continue"}
        </button>
      </div>
    </Card>
  );
}

function BuildCard(props: {
  number: number;
  action: Extract<Action, { kind: "build" }>;
  run: Run;
  onRun: () => void;
}) {
  const { action, run } = props;

  return (
    <Card number={props.number} title="POST /shielded/build" host="your wallet">
      <div className="section-sub">
        Step <code>{action.step}</code> spends private funds, so your wallet builds and proves it.
      </div>
      <label className="inline-choice">
        Prove
        <select
          className="select"
          value={run.prover}
          onChange={(event) => run.setProver(event.target.value as Prover)}
        >
          <option value="wallet">in the wallet</option>
          <option value="service">on the service, which then sees the spend</option>
        </select>
      </label>
      <Snippets snippets={{ curl: buildSnippet(action.spend, run.prover) }} />
      <RunButton
        label={run.busy ? "Building and proving…" : "Build and prove"}
        disabled={run.busy}
        onClick={props.onRun}
      />
    </Card>
  );
}

/// What the signer reads, the browser's verification of it, and the step's instructions.
function SignView(props: { step: SignStep; check: Check | undefined; wallets: Wallet[] }) {
  const { step } = props;

  return (
    <>
      <Approval message={step.message} wallets={props.wallets} />
      <CheckLine check={props.check} />
      <ProposedAs step={step} />
      <details className="inside">
        <summary>
          What is inside: {step.instructions?.length ?? "no"} instructions,{" "}
          {Number(step.simulation.unitsConsumed).toLocaleString()} compute units
        </summary>
        <StepRows step={step} recipe={null} />
        {step.instructions !== undefined && <Instructions step={step} />}
      </details>
    </>
  );
}

/// The message as a wallet shows it, closed to one line of what the intent does. Open, it shows the
/// cluster, the expiry, the payer, and what the chain checks. In bunker mode each address takes a
/// label in the bunker's book.
function Approval({ message, wallets }: { message: string; wallets: Wallet[] }) {
  const [what = [], ...rest] = sections(message);
  const [labeling, setLabeling] = useState<string | null>(null);
  const book = useBook().data?.entries ?? [];
  const onLabel = (useBunker().data ?? null) === null ? null : setLabeling;
  const labeled = new Set(book.map((entry) => entry.address));

  return (
    <details className="approval">
      <summary>
        <span className="approval-label">The signer reads</span>
        <span className="approval-preview">
          <Parts parts={what} wallets={wallets} labeled={labeled} onLabel={null} />
        </span>
      </summary>
      <div className="approval-body">
        <div className="approval-what">
          <Parts parts={what} wallets={wallets} labeled={labeled} onLabel={onLabel} />
        </div>
        {rest.map((section) => (
          <div key={section.join("|")} className="approval-meta">
            <Parts parts={section} wallets={wallets} labeled={labeled} onLabel={onLabel} />
          </div>
        ))}
        {labeling !== null && (
          <LabelForm
            key={labeling}
            address={labeling}
            kind={addressKind(labeling)}
            onClose={() => setLabeling(null)}
          />
        )}
        <details className="approval-exact">
          <summary>Exact text</summary>
          <code>{message}</code>
        </details>
      </div>
    </details>
  );
}

/// The text of each part as it is. An address that the text holds in full shows short, with the
/// name that the playground knows for it. An address that the book already labels takes no new label.
function Parts(props: {
  parts: string[];
  wallets: Wallet[];
  labeled: Set<string>;
  onLabel: ((address: string) => void) | null;
}) {
  const { onLabel } = props;

  return props.parts.map((part, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a part's position in its section is its identity.
    <span key={index} className="approval-part">
      {tokens(part, props.wallets).map((token, at) =>
        "text" in token ? (
          token.text
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: a token's position is its identity.
          <span key={at} className="name-chip" title={token.address}>
            {shortAddress(token.address)}
            {token.name !== null && <span className="name-chip-known"> {token.name}</span>}
            {onLabel !== null && !props.labeled.has(token.address) && (
              <button
                type="button"
                className="chip-label"
                title="Add label"
                aria-label={`Add a label for ${token.address}`}
                onClick={() => onLabel(token.address)}
              >
                +
              </button>
            )}
          </span>
        )
      )}
    </span>
  ));
}

function CheckLine({ check }: { check: Check | undefined }) {
  if (check === undefined || check.state === "checking") {
    return <div className="check-line">Checking in your browser…</div>;
  }

  if (check.state === "failed") {
    return <div className="check-line check-bad">✗ {check.message}</div>;
  }

  const { verified } = check;

  if (verified.intents.length === 0) {
    return <div className="check-line check-bad">✗ Nothing onchain checks this transaction.</div>;
  }

  if (!verified.matches) {
    return (
      <div className="check-line check-bad">✗ The transaction does not do what this says.</div>
    );
  }

  return verified.unverified.length > 0 ? (
    <div className="check-line check-warn">
      ! Instructions {verified.unverified.join(", ")} are outside every checked segment.
    </div>
  ) : (
    <div className="check-line check-good">
      ✓ Your browser read the transaction against the registry: it does exactly this.
    </div>
  );
}

export function OutcomeHead<T>({ outcome, okLabel }: { outcome: Outcome<T>; okLabel: string }) {
  return (
    <div className="result-head">
      <span className={`badge ${outcome.ok ? "badge-green" : "badge-red"}`}>
        {outcome.ok ? okLabel : (outcome.error.status ?? "refused")}
      </span>
      {!outcome.ok && <span className="result-code">{outcome.error.code}</span>}
      <span className="result-time">{outcome.ms} ms</span>
    </div>
  );
}

function ServiceResult({ outcome }: { outcome: Outcome<Answer> }) {
  return (
    <div className="result">
      <div className="result-head">
        <span className={`badge ${outcome.ok ? "badge-green" : "badge-red"}`}>
          {outcome.ok ? 200 : outcome.error.status}
        </span>
        {outcome.ok ? (
          <span>
            next: <b>{outcome.value.next.kind}</b>
          </span>
        ) : (
          <span className="result-code">{outcome.error.code}</span>
        )}
        <span className="result-time">{outcome.ms} ms</span>
      </div>
      {outcome.ok ? (
        <>
          {outcome.value.transactions.map((transaction) => (
            <div className="section-sub" key={`${transaction.step}:${transaction.signature}`}>
              Step {transaction.step}:{" "}
              <a href={explorerUrl("tx", transaction.signature)} target="_blank" rel="noreferrer">
                View transaction
              </a>
            </div>
          ))}
          <JsonView value={outcome.value} />
        </>
      ) : (
        <ErrorView error={outcome.error} />
      )}
    </div>
  );
}

export function SendResult({ outcome, wallets }: { outcome: Outcome<Landed>; wallets: Wallet[] }) {
  if (!outcome.ok) {
    return (
      <div className="result">
        <OutcomeHead outcome={outcome} okLabel="" />
        <ErrorView error={outcome.error} />
      </div>
    );
  }

  const { signature, changes } = outcome.value;
  const shown = changes.filter(
    (change) => change.asset !== "SOL" || nameOf(change.owner, wallets) !== null
  );

  return (
    <div className="result">
      <div className="result-head">
        <span className="badge badge-green">Landed</span>
        <a href={explorerUrl("tx", signature)} target="_blank" rel="noreferrer">
          {shortAddress(signature)} ↗
        </a>
        <span className="result-time">{outcome.ms} ms</span>
      </div>
      {shown.length > 0 && (
        <ul className="changes">
          {shown.map((change) => (
            <li key={`${change.owner} ${change.asset}`}>
              <span title={change.owner}>
                {nameOf(change.owner, wallets) ?? shortAddress(change.owner)}
              </span>
              <span className={change.delta.startsWith("-") ? "change-out" : "change-in"}>
                {change.delta}{" "}
                {change.asset.length > 12 ? shortAddress(change.asset) : change.asset}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/// A refusal that names a program's error leads with it. The whole error follows, folded.
export function ErrorView({ error }: { error: CallError }) {
  const whole = [error.message, ...error.logs].join("\n");
  const refused = programError(whole);
  const [headline = ""] = error.message.split("\n");

  return (
    <div className="callout callout-red error-view">
      <div className="error-headline">
        {refused === null ? headline : `${refused}. Nothing landed.`}
      </div>
      {(refused !== null || whole.includes("\n")) && (
        <details>
          <summary className="error-more">Full error</summary>
          <div className="error-text">{whole}</div>
        </details>
      )}
    </div>
  );
}

/// Once the last step lands, every step that did not stop is done.
function allDone(steps: Answer["steps"]): Answer["steps"] {
  return steps.map((step) => (step.state === "stopped" ? step : { ...step, state: "done" }));
}

/// The request's steps as a wizard: done, current, and pending.
function StepsBar({ steps }: { steps: Answer["steps"] }) {
  return (
    <ol className="steps-bar">
      {steps.map((step, index) => (
        <li key={step.name} className={`steps-bar-step ${step.state}`}>
          <span className="steps-bar-number">{index + 1}</span>
          {step.name}
        </li>
      ))}
    </ol>
  );
}
