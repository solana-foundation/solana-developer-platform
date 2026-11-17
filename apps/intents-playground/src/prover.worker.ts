// Proves a bunker circuit with xark-wasm (`public/prover`, `just build-prover`), off the page's
// thread. The circuit's build and proving key come from the service once. Each proof streams the
// key, and on a cross-origin isolated page a pool of workers decompresses its points and runs the
// prover's FFTs and multi-scalar multiplications in parallel.

const GLUE = "/prover/xark_wasm.js";
const POOL = "/prover/pool.mjs";
const CIRCUITS = "/api/v1/bunker/private/circuits";

export interface ProveRequest {
  id: number;
  circuit: string;
  inputs: object;
}

export type ProveAnswer =
  | { id: number; ok: true; proof: Uint8Array; seconds: number; threads: number }
  | { id: number; ok: false; error: string };

interface ProofBundle {
  proof: Uint8Array;
  free(): void;
}

interface Xark {
  default: () => Promise<unknown>;
  proveStreaming: (
    circuit: Uint8Array,
    provingKey: Uint8Array,
    inputs: unknown,
    options: { pool?: Pool }
  ) => ProofBundle;
  encodeInputs: (schema: string, inputs: string) => unknown;
  solanaProof: (proof: Uint8Array) => Uint8Array;
}

interface Pool {
  threads: number;
}

interface PoolModule {
  parallelSupported: () => boolean;
  createPool: (options: { wasm: string }) => Promise<Pool>;
}

interface Loaded {
  circuit: string;
  build: Uint8Array;
  provingKey: Uint8Array;
  schema: string;
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<ProveRequest>) => void) | null;
  postMessage: (answer: ProveAnswer) => void;
}

const scope = self as unknown as WorkerScope;
let xark: Promise<Xark> | null = null;
let pool: Promise<Pool | undefined> | null = null;
let loaded: Loaded | null = null;

scope.onmessage = (event) => {
  const { id, circuit, inputs } = event.data;

  prove(circuit, inputs)
    .then((answer) => scope.postMessage({ id, ok: true, ...answer }))
    .catch((error: unknown) =>
      scope.postMessage({
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    );
};

async function prove(circuit: string, inputs: object) {
  const module = await glue();
  const parallel = await workerPool();
  const { build, provingKey, schema } = await artifacts(circuit);

  const started = performance.now();
  const encoded = module.encodeInputs(schema, JSON.stringify(inputs));
  const bundle = module.proveStreaming(build, provingKey, encoded, { pool: parallel });
  const proof = module.solanaProof(bundle.proof);
  bundle.free();

  return { proof, seconds: (performance.now() - started) / 1000, threads: parallel?.threads ?? 1 };
}

/// One circuit's files at a time: a proving key takes 96 to 180 MB.
async function artifacts(circuit: string): Promise<Loaded> {
  if (loaded?.circuit === circuit) return loaded;

  loaded = null;
  const [build, provingKey, schema] = await Promise.all([
    bytes(`${CIRCUITS}/${circuit}/circuit.xbc`),
    bytes(`${CIRCUITS}/${circuit}/pk.bin`),
    fetch(`${CIRCUITS}/${circuit}/schema.json`).then((response) => response.text()),
  ]);
  loaded = { circuit, build, provingKey, schema };

  return loaded;
}

function glue(): Promise<Xark> {
  if (xark === null) {
    xark = load<Xark>(GLUE).then(async (module) => {
      await module.default();
      return module;
    });
  }

  return xark;
}

function workerPool(): Promise<Pool | undefined> {
  if (pool === null) pool = startPool();

  return pool;
}

async function startPool(): Promise<Pool | undefined> {
  const module = await load<PoolModule>(POOL);

  return module.parallelSupported() ? module.createPool({ wasm: GLUE }) : undefined;
}

async function bytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);

  if (!response.ok) throw new Error(`${url}: ${await response.text()}`);

  return new Uint8Array(await response.arrayBuffer());
}

/// The prover's files sit in `public`, outside the bundle, so the worker imports them at run time.
function load<T>(url: string): Promise<T> {
  return import(/* @vite-ignore */ url) as Promise<T>;
}
