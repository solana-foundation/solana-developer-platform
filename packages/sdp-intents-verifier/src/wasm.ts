import { VerifyError } from "#/error";

interface Exports {
  memory: WebAssembly.Memory;
  input(len: number): number;
  verify(): number;
  landed(): number;
  bunker(): number;
  ownerMessages(): number;
  output(): number;
}

async function fetchModule(url: URL | string): Promise<ArrayBuffer> {
  const response = await fetch(url);

  if (!response.ok) {
    throw new VerifyError("noModule", `the verifier module at ${url} answered ${response.status}`);
  }

  return response.arrayBuffer();
}

function exportsOf(instance: WebAssembly.Instance): Exports {
  const { memory, input, verify, landed, bunker, owner_messages, output } = instance.exports;

  if (
    !(memory instanceof WebAssembly.Memory) ||
    typeof input !== "function" ||
    typeof verify !== "function" ||
    typeof landed !== "function" ||
    typeof bunker !== "function" ||
    typeof owner_messages !== "function" ||
    typeof output !== "function"
  ) {
    throw new VerifyError("noModule", "the module is not the SDP verifier");
  }

  return {
    memory,
    input: (len) => Number(input(len)),
    verify: () => Number(verify()),
    landed: () => Number(landed()),
    bunker: () => Number(bunker()),
    ownerMessages: () => Number(owner_messages()),
    output: () => Number(output()),
  };
}

type Entry = "verify" | "landed" | "bunker" | "ownerMessages";

export class WasmModule {
  readonly #exports: Exports;

  private constructor(exports: Exports) {
    this.#exports = exports;
  }

  static async load(module: BufferSource | URL | string): Promise<WasmModule> {
    const bytes =
      module instanceof URL || typeof module === "string" ? await fetchModule(module) : module;
    const { instance } = await WebAssembly.instantiate(bytes);

    return new WasmModule(exportsOf(instance));
  }

  call(input: Uint8Array, entry: Entry): unknown {
    const inputAt = this.#exports.input(input.length) >>> 0;
    // An input allocation can replace the memory buffer.
    new Uint8Array(this.#exports.memory.buffer, inputAt, input.length).set(input);

    const length = this.#exports[entry]() >>> 0;
    const output = new Uint8Array(
      this.#exports.memory.buffer,
      this.#exports.output() >>> 0,
      length
    );
    const answer: unknown = JSON.parse(new TextDecoder().decode(output));

    return answer;
  }
}
