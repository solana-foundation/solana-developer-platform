export interface Range {
  start: number;
  end: number;
}

/// Where one intent's segment is in the transaction.
export interface VerifiedIntent {
  verify: number;
  /// The instructions that the record built.
  built: Range;
  /// `verify_intent` and every instruction after it that the segment holds.
  segment: Range;
  /// The statement that a shielded intent requires, read from the registry. `null` for another
  /// recipe. Only the wallet that built the spend can check the notes against it.
  spend: ShieldedStatement | null;
}

/// What a shielded spend does (`DESIGN.md`, 4.17). Addresses are base58, amounts are decimal
/// strings, and note data is hexadecimal.
export interface ShieldedStatement {
  protocol: string;
  circuit: { publisher: string; name: string; version: string; provingKeys: string };
  spender: string;
  notes: { owner: string; asset: string; amount: string; data: string }[];
  deposits: { account: string; asset: string; amount: string }[];
  withdrawals: { account: string; asset: string; amount: string }[];
}

export interface VerifiedTransaction {
  /// The plan message that the transaction proves. A signer compares it with the message it signs.
  message: string;
  intents: VerifiedIntent[];
  /// The positions of the instructions that no segment holds, other than ComputeBudget ones.
  unverified: number[];
}

/// An account with its data decoded. `null` stands for an account that does not exist.
export interface Account {
  owner: string;
  lamports: bigint;
  data: Uint8Array;
}

export type VerifyStep = { fetch: string[] } | { verified: VerifiedTransaction };

/// The bytes that a private bunker's owner signs: the derivation message, and a spend's text padded
/// to its circuit's size, both in base64.
export interface OwnerMessages {
  derivation: string;
  spend?: string;
}

/// A bunker's accounts (`programs/bunker`), which derive from its owner's key.
export interface BunkerAddresses {
  bunker: string;
  vault: string;
}

/// One intent of a landed plan: its interface and implementation documents at the versions that the
/// intent names, the intent, the plan's outputs, all in base64, and the positions of its
/// instructions.
export interface LandedIntentInput {
  interface: string;
  implementation: string;
  intent: string;
  outputs: string;
  span: { start: number; end: number };
}

/// Each landed output in base units, and the reason for each output with none (`DESIGN.md`, 4.1).
export interface LandedIntentOutputs {
  outputs: Record<string, string | boolean>;
  absent: Record<string, string>;
}
