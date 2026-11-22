import { VerifyError } from "#/error";
import type {
  BunkerAddresses,
  LandedIntentOutputs,
  OwnerMessages,
  Range,
  ShieldedStatement,
  VerifiedIntent,
  VerifiedTransaction,
  VerifyStep,
} from "#/types";

interface RpcAccount {
  owner: string;
  lamports: number;
  data: [string, "base64"];
}

type RpcResponse =
  | { kind: "accounts"; accounts: (RpcAccount | null)[] }
  | { kind: "error"; message: string };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function position(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function range(value: unknown): value is Range {
  return record(value) && position(value.start) && position(value.end);
}

function note(value: unknown): boolean {
  return (
    record(value) &&
    typeof value.owner === "string" &&
    typeof value.asset === "string" &&
    typeof value.amount === "string" &&
    typeof value.data === "string"
  );
}

function leg(value: unknown): boolean {
  return (
    record(value) &&
    typeof value.account === "string" &&
    typeof value.asset === "string" &&
    typeof value.amount === "string"
  );
}

function shielded(value: unknown): value is ShieldedStatement {
  return (
    record(value) &&
    typeof value.protocol === "string" &&
    typeof value.spender === "string" &&
    record(value.circuit) &&
    typeof value.circuit.publisher === "string" &&
    typeof value.circuit.name === "string" &&
    typeof value.circuit.version === "string" &&
    typeof value.circuit.provingKeys === "string" &&
    Array.isArray(value.notes) &&
    value.notes.every(note) &&
    Array.isArray(value.deposits) &&
    value.deposits.every(leg) &&
    Array.isArray(value.withdrawals) &&
    value.withdrawals.every(leg)
  );
}

function intent(value: unknown): value is VerifiedIntent {
  return (
    record(value) &&
    position(value.verify) &&
    range(value.built) &&
    range(value.segment) &&
    (value.spend === null || shielded(value.spend))
  );
}

function verified(value: unknown): value is VerifiedTransaction {
  return (
    record(value) &&
    typeof value.message === "string" &&
    Array.isArray(value.intents) &&
    value.intents.every(intent) &&
    Array.isArray(value.unverified) &&
    value.unverified.every(position)
  );
}

function landedIntent(value: unknown): value is LandedIntentOutputs {
  return (
    record(value) &&
    record(value.outputs) &&
    record(value.absent) &&
    Object.values(value.outputs).every(
      (entry) => typeof entry === "string" || typeof entry === "boolean"
    ) &&
    Object.values(value.absent).every((entry) => typeof entry === "string")
  );
}

function answer(value: unknown): Record<string, unknown> {
  if (!record(value)) {
    throw new VerifyError("badOutput", "the verifier returned an invalid response");
  }

  if (
    record(value.error) &&
    typeof value.error.code === "string" &&
    typeof value.error.message === "string"
  ) {
    throw new VerifyError(value.error.code, value.error.message);
  }

  return value;
}

export function parseStep(value: unknown): VerifyStep {
  const response = answer(value);

  if (strings(response.fetch)) return { fetch: response.fetch };
  if (verified(response.verified)) return { verified: response.verified };

  throw new VerifyError("badOutput", "the verifier returned an invalid verification step");
}

export function parseLanded(value: unknown): LandedIntentOutputs[] {
  const response = answer(value);

  if (Array.isArray(response.intents) && response.intents.every(landedIntent))
    return response.intents;

  throw new VerifyError("badOutput", "the verifier returned invalid landed outputs");
}

export function parseBunker(value: unknown): BunkerAddresses {
  const response = answer(value);

  if (typeof response.bunker === "string" && typeof response.vault === "string") {
    return { bunker: response.bunker, vault: response.vault };
  }

  throw new VerifyError("badOutput", "the verifier returned invalid bunker addresses");
}

export function parseOwnerMessages(value: unknown): OwnerMessages {
  const response = answer(value);

  if (typeof response.derivation === "string") {
    if (response.spend === undefined) return { derivation: response.derivation };
    if (typeof response.spend === "string")
      return { derivation: response.derivation, spend: response.spend };
  }

  throw new VerifyError("badOutput", "the verifier returned invalid owner messages");
}

function rpcAccount(value: unknown): value is RpcAccount | null {
  return (
    value === null ||
    (record(value) &&
      typeof value.owner === "string" &&
      typeof value.lamports === "number" &&
      Number.isInteger(value.lamports) &&
      value.lamports >= 0 &&
      Array.isArray(value.data) &&
      value.data.length === 2 &&
      typeof value.data[0] === "string" &&
      value.data[1] === "base64")
  );
}

export function parseRpcResponse(value: unknown, status: number): RpcResponse {
  if (record(value)) {
    if (
      record(value.result) &&
      Array.isArray(value.result.value) &&
      value.result.value.every(rpcAccount)
    ) {
      return { kind: "accounts", accounts: value.result.value };
    }

    if (record(value.error) && typeof value.error.message === "string") {
      return { kind: "error", message: value.error.message };
    }
  }

  throw new VerifyError("rpc", `getMultipleAccounts returned an invalid response (${status})`);
}
