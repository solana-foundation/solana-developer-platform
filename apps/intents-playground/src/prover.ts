// The page's side of the bunker's prover: one worker (`prover.worker.ts`), and a promise for each
// proof that it runs.

import type { ProveAnswer, ProveRequest } from "@/prover.worker";

export interface Proved {
  /// The 256-byte proof that the ring program reads.
  proof: Uint8Array;
  seconds: number;
  threads: number;
}

let worker: Worker | null = null;
let next = 0;
const pending = new Map<
  number,
  { resolve: (proved: Proved) => void; reject: (error: Error) => void }
>();

/// Proves `circuit` with `inputs`, the JSON that the service answered, in the worker.
export function prove(circuit: string, inputs: object): Promise<Proved> {
  const id = next++;
  const request: ProveRequest = { id, circuit, inputs };

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    proverWorker().postMessage(request);
  });
}

function proverWorker(): Worker {
  if (worker !== null) return worker;

  const started = new Worker(new URL("./prover.worker.ts", import.meta.url), { type: "module" });
  started.onmessage = (event: MessageEvent<ProveAnswer>) => {
    const answer = event.data;
    const waiting = pending.get(answer.id);
    pending.delete(answer.id);

    if (waiting === undefined) return;

    if (answer.ok)
      waiting.resolve({ proof: answer.proof, seconds: answer.seconds, threads: answer.threads });
    else waiting.reject(new Error(answer.error));
  };
  worker = started;

  return started;
}
