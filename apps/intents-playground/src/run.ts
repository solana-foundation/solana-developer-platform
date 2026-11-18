// One run of a request: each HTTP call that the caller makes, in order, and the call that the latest
// answer asks for next. A run lives only in memory, so a new request or a reload starts a new run.

import {
  type Answer,
  type ContinueBody,
  isTextStep,
  type Prover,
  type SignStep,
  type TextStep,
} from "@/api";
import type { BalanceChange } from "@/landed";

export interface CallError {
  /// The HTTP status, or `null` when the browser made no call, such as a failed verification.
  status: number | null;
  code: string;
  message: string;
  /// The simulation's logs, when the service's simulation refused the plan.
  logs: string[];
}

export type Outcome<T> =
  | { ok: true; value: T; ms: number }
  | { ok: false; error: CallError; ms: number };

export interface Landed {
  signature: string;
  changes: BalanceChange[];
}

/// One HTTP call: to the intents service, or to the caller's own wallet.
export type Call =
  | { kind: "service"; route: "start" | "continue"; body: object; outcome: Outcome<Answer> }
  | {
      kind: "build";
      step: string;
      spend: Record<string, unknown>;
      prover: Prover;
      outcome: Outcome<Record<string, unknown>>;
    }
  | { kind: "send"; step: SignStep; outcome: Outcome<Landed> }
  /// The connected wallet's signature of a bunker's text, in base58.
  | { kind: "signText"; step: TextStep; outcome: Outcome<string> };

/// The call that the caller makes next. `compile` asks the caller to compile the instructions
/// itself, which the playground does not do.
export type Action =
  | { kind: "start" }
  | { kind: "continue"; body: ContinueBody; checkAfter: string | null; flow: boolean }
  | { kind: "build"; step: string; spend: Record<string, unknown> }
  | { kind: "send"; step: SignStep }
  | { kind: "signText"; step: TextStep }
  | { kind: "compile"; step: SignStep };

/// The latest answer of the service, with the calls that the caller made after it.
export function latestAnswer(calls: Call[]): { answer: Answer; after: Call[] } | null {
  const at = calls.map((call) => call.kind).lastIndexOf("service");
  const answered = calls[at];

  return answered?.kind === "service" && answered.outcome.ok
    ? { answer: answered.outcome.value, after: calls.slice(at + 1) }
    : null;
}

/// What the latest answer asks for. `null` when the request is done or a call failed.
export function nextAction(calls: Call[]): Action | null {
  const last = calls.at(-1);

  if (last === undefined) return { kind: "start" };

  if (!last.outcome.ok) return null;

  const latest = latestAnswer(calls);

  if (latest === null) return null;

  const { answer, after } = latest;
  const { next } = answer;
  const flow = answer.steps.length > 1;

  switch (next.kind) {
    case "done":
      return null;
    case "wait":
      return {
        kind: "continue",
        body: continueBody(answer, {}),
        checkAfter: next.checkAfter,
        flow,
      };
    case "build": {
      const built = after.find((call) => call.kind === "build");

      return built?.kind === "build" && built.outcome.ok
        ? {
            kind: "continue",
            body: continueBody(answer, { built: built.outcome.value }),
            checkAfter: null,
            flow,
          }
        : { kind: "build", step: next.step, spend: next.spend };
    }
    case "sign": {
      const signatures = after.flatMap((call) => {
        if (!call.outcome.ok) return [];
        if (call.kind === "send") return [call.outcome.value.signature];
        if (call.kind === "signText") return [call.outcome.value];

        return [];
      });
      const step = next.steps[signatures.length];

      if (step !== undefined) {
        if (isTextStep(step)) return { kind: "signText", step };

        return step.transaction === undefined ? { kind: "compile", step } : { kind: "send", step };
      }

      return next.then === "done"
        ? null
        : { kind: "continue", body: continueBody(answer, { signatures }), checkAfter: null, flow };
    }
  }
}

/// The body that continues from `answer`, with what the caller did for its `next`.
function continueBody(
  answer: Answer,
  done: { signatures?: string[]; built?: Record<string, unknown> }
): ContinueBody {
  return {
    progress: answer.progress,
    ...(done.signatures === undefined ? {} : { signatures: done.signatures }),
    ...(done.built === undefined ? {} : { built: done.built }),
  };
}
