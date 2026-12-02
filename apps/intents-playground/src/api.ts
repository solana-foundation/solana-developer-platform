// The service's routes, as `intents/crates/service/src/lib.rs` lists them. The dev server forwards
// `/api` to the service. Every document comes from the service, which reads it from the registry.

/// Where a build proves its spend. The service's prover sees the spend; it cannot sign it.
export type Prover = "wallet" | "service";

export type Recipe =
  | "static"
  | "program"
  | "remote"
  | "remote transaction"
  | "shielded"
  | "flow"
  | "read"
  | "remote outputs";

/// An interface input as the form reads it. `amountMint` is the reference to the mint whose
/// decimals an amount uses, such as `{inputs.mint}` or `{outputs.shareMint}`. An amount of an
/// output mint takes a decimal only when the implementation binds the output to an account.
export interface Input {
  name: string;
  type: string;
  signer: boolean;
  optional: boolean;
  amountMint: string | null;
  /// The kind of the entries that the interface's suggestions offer for the input, such as `mint`.
  labelKind: string | null;
}

/// A local wallet's private balances, from its unspent notes in the privacy ring: SOL in lamports,
/// and each SPL asset's base units by mint.
export interface RingBalance {
  name: string;
  address: string;
  lamports: number;
  tokens: Record<string, string>;
}

/// What the form needs of an interface, from its definition. A read interface reads chain state
/// and builds no instructions (`DESIGN.md`, 4.20).
export interface InterfaceDocument {
  read: boolean;
  settlement: "atomic" | "async";
  display: string;
  inputs: Input[];
  outputs: { name: string; type: string }[];
  postConditions: string[];
  /// The organization list that suggests input values, such as `solana.org/assets`.
  suggestions: string | null;
}

/// An interface as `intents/definitions` writes it. The service decompiles it from the registry.
export interface InterfaceDefinition {
  id: string;
  version: string;
  read?: true;
  settlement?: "async";
  suggestions?: string;
  inputs: {
    name: string;
    type: string | { array: string };
    signer?: boolean;
    optional?: boolean;
    display?: { amount?: { mint: string } };
    labelKind?: string;
  }[];
  outputs: { name: string; type: string | { array: string } }[];
  display: string;
  postConditions: { message: string }[];
}

/// An implementation as `intents/definitions` writes it, with the fields that the playground reads.
export interface ImplementationDefinition {
  id: string;
  version: string;
  cluster: string;
  recipe: {
    kind: "static" | "program" | "remote" | "shielded" | "flow" | "read";
    returns?: "instructions" | "transaction" | "outputs";
  };
  /// What the signer reads. A request's message says who settles it, by when, and how to cancel it.
  message: string;
  /// What the implementation promises beyond the interface's guarantees.
  postConditions?: { message: string }[];
}

export interface VersionEntry {
  version: string;
  publishSlot: string;
  approved: boolean;
  removed: boolean;
  tier: number;
}

/// A publisher's notice that a document has a replacement, an end of life, or both.
export interface Deprecation {
  replacedBy: string | null;
  /// A UTC time.
  endOfLife: string | null;
}

/// "Deprecated. Use solana.org/x. Supported until 2027-06-30."
export function deprecationText(deprecation: Deprecation): string {
  const replacement = deprecation.replacedBy === null ? "" : ` Use ${deprecation.replacedBy}.`;
  const endOfLife =
    deprecation.endOfLife === null ? "" : ` Supported until ${deprecation.endOfLife.slice(0, 10)}.`;

  return `Deprecated.${replacement}${endOfLife}`;
}

/// An index as the service lists it. `shown` is the version that the playground shows: the head,
/// or the newest version that is not removed.
export interface ListedIndex {
  id: string;
  organization: string;
  name: string;
  address: string;
  head: string | null;
  updateAuthority: string;
  versions: VersionEntry[];
  shown: string | null;
  deprecation: Deprecation | null;
}

export interface ListedInterface extends ListedIndex {
  approveNewVersions: boolean;
  approveAuthority: string;
}

export interface ListedImplementation extends ListedIndex {
  /// The id of the interface that it implements.
  interface: string | null;
  approved: boolean;
}

export interface Registry {
  organizations: { name: string; address: string; authority: string }[];
  interfaces: ListedInterface[];
  implementations: ListedImplementation[];
  circuits: ListedIndex[];
}

/// What a shielded recipe proves with: its proving keys and prover module by SHA-256, and where to
/// fetch them (`DESIGN.md`, 4.17).
export interface CircuitDefinition {
  id: string;
  version: string;
  protocol: string;
  proofSystem: string;
  provingKeys: string;
  module?: string;
  sources: string[];
}

/// One published version, with its document decompiled from the registry's bytes.
export interface Published<Definition> extends VersionEntry {
  id: string;
  address: string;
  document: Definition;
  bytes: string;
}

export interface Wallet {
  name: string;
  address: string;
  /// The connected browser wallet's account, or its bunker's vault in bunker mode.
  mine?: boolean;
}

/// Whether an implementation applies to the inputs: its `applies` checks hold, one fails, or the inputs do
/// not compile.
export type CandidateStatus = "applies" | "doesNotApply" | "invalidInputs" | "unknown";

export interface Candidate {
  id: string;
  version: string;
  recipe: Recipe;
  approved: boolean;
  deprecation: Deprecation | null;
  status: CandidateStatus;
  reason: string | null;
}

export interface PlannedInstruction {
  programAddress: string;
  accounts: { address: string; role: number }[];
  data: string;
}

/// The intent that a stored transaction holds, which the service read from the transaction that
/// proposed it (`DESIGN.md`, 4.7). Its amounts are in base units.
export interface FoundWitness {
  interface: string;
  implementation: string;
  inputs: Record<string, unknown>;
  options: Record<string, boolean>;
  rentPayer: string;
}

/// `instructions` and `computeBudget` are absent for a provider's signed transaction. `transaction`
/// is absent when the request asks for the instructions alone.
export interface Plan {
  message: string;
  intents: {
    /// The whole intent, base64. A private intent goes onchain with its private inputs blanked, so
    /// the verifier and the wallet read its message from this.
    intent: string;
    display: string;
    builder: { program: string } | null;
    verify: number | null;
    span: { start: number; end: number };
    builderSimulations: number;
    /// The witnesses that the request did not hold, which the service read from the stored
    /// transaction's first check.
    foundWitnesses?: FoundWitness[];
  }[];
  /// The flow's whole intent, base64, when the plan is a step of a flow. `verify_intent` holds it
  /// with the inputs that the step does not show blanked.
  flowIntent: string | null;
  request: unknown;
  signers: { address: string; role: string }[];
  priorityFeeLamports: string;
  instructions?: PlannedInstruction[];
  computeBudget?: Record<string, string>;
  transaction?: {
    version: "legacy" | 0 | 1;
    messageBytes: string;
    lastValidBlockHeight: string | null;
    presigned: { address: string; signature: string }[];
  };
  /// `unitsByInstruction` is `null` for a builtin program, which logs no units.
  simulation: { unitsConsumed: string; unitsByInstruction: (string | null)[] };
  rpcCalls: Record<string, number>;
}

/// Every whole intent that a plan holds, base64, which a verifier and a wallet render from.
export function knownIntents(plan: Pick<Plan, "intents" | "flowIntent">): string[] {
  const intents = plan.intents.map((planned) => planned.intent);

  return plan.flowIntent === null ? intents : [...intents, plan.flowIntent];
}

/// One step of a `sign`: a plan, named, with what its signer signs.
export interface SignStep extends Omit<Plan, "request" | "rpcCalls"> {
  name: string;
  signs: "transaction" | "digest" | "message";
  /// `bunker` when the transaction runs a bunker's signed text: the bunker checks the text onchain,
  /// so no segment is there for a verifier to check. The service sets it, so the page reads it as
  /// a label only. The wallet reads a relay's shape from the transaction itself.
  checkedBy?: "bunker";
}

/// A bunker's text (`programs/bunker`): the owner's wallet signs it in place of a transaction, and
/// the caller sends the signature back in `continue`.
export interface TextStep {
  name: string;
  signs: "text";
  signer: string;
  text: string;
  bunker: { account: string; vault: string; nonce: string };
  display: string[];
}

export function isTextStep(step: SignStep | TextStep): step is TextStep {
  return step.signs === "text";
}

/// What the caller does next (`DESIGN.md`, 4.1).
export type Next =
  /// `then` is `done` when the request is done once these transactions land.
  | {
      kind: "sign";
      land: "inOrder" | "bundle";
      steps: (SignStep | TextStep)[];
      then: "done" | "continue";
    }
  | { kind: "build"; step: string; spend: Record<string, unknown> }
  | {
      kind: "wait";
      step: string;
      until: Record<string, unknown>;
      message: string;
      checkAfter: string;
    }
  | { kind: "done"; message: string };

/// Every call of the loop answers the same shape. The caller keeps `progress` and sends it back
/// unchanged.
export interface Answer {
  transactions: { step: string; signature: string }[];
  progress: Record<string, unknown>;
  /// Each step of the request, for a wizard. A request that is not a flow has one step.
  steps: { name: string; state: "done" | "current" | "pending" | "stopped" }[];
  /// The first answer warns of each deprecated document that the request pins.
  warnings?: string[];
  next: Next;
  pendingUntil: { blockHeight: string } | null;
  rpcCalls: Record<string, number>;
}

/// The body of `POST /v1/read`: a read interface, its implementation, and the inputs.
export interface ReadBody {
  interface: string;
  implementation: string;
  inputs: Record<string, unknown>;
  allowUnapproved?: boolean;
}

/// An output with an `amount` display, as Solana RPC gives a token amount.
export interface ReadAmount {
  /// The base units.
  amount: string;
  decimals: number;
  /// The amount with its decimals, such as `1.5`.
  uiAmountString: string;
  mint: string;
}

/// What a read returned. `outputs` holds each output in base units, and an amount also with its
/// mint's decimals. `message` and `display` render them. The outputs prove nothing onchain.
export interface ReadAnswer {
  interface: string;
  implementation: string;
  recipe: Recipe;
  outputs: Record<string, unknown>;
  /// The outputs in borsh, as hex.
  rawOutputs: string;
  message: string;
  display: string;
  rpcCalls: Record<string, number>;
}

/// The body of `POST /v1/intents/continue`.
export interface ContinueBody {
  progress: Record<string, unknown>;
  signatures?: string[];
  /// The spend that the caller's wallet built for the last `build`.
  built?: Record<string, unknown>;
  /// Stops the flow. The service then plans the recovery of the last step that landed.
  stop?: boolean;
}

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown
  ) {
    super(message);
  }
}

interface ErrorBody {
  error?: { code: string; message: string; details: unknown };
}

/// An owner's bunker (`programs/bunker`): its account, and its vault, which holds the funds. The
/// nonce is `null` before the bunker's first intent opens it.
export interface Bunker {
  maxMessageAgeSeconds: number;
  walletRegistered: boolean;
  owner: string;
  bunker: string;
  vault: string;
  /// The vault's book, whose labels the bunker's text prints.
  book: string;
  nonce: string | null;
  relay?: { feePayer: string; recipient: string; mint: string; amount: string } | null;
}

/// One entry of a labels list: the label that names an address, and the kind of the address.
export interface LabelEntry {
  address: string;
  label: string;
  kind: string;
}

/// A labels list: an organization's list, or a user's book. A list that does not exist yet has no
/// entries.
export interface LabelList {
  address: string;
  entries: LabelEntry[];
}

export interface BunkerTransaction {
  transaction: NonNullable<Plan["transaction"]>;
  instructions: number;
}

/// A bunker owner's private side (`/v1/bunker/private`): the derivation message that the owner's
/// wallet signs once, and the shared PDA that owns every bunker owner's notes.
export interface PrivateBunker {
  owner: string;
  /// Base64.
  derivationMessage: string;
  sharedOwner: string;
  users: string;
}

export interface PrivateNotes {
  registered: boolean;
  leaf: string;
  notes: { mint: string; amount: string }[];
}

/// A private call before its proof: the proof goes at `proofOffset` of the instruction's data.
export interface PrivateCall {
  instruction: unknown;
  proofOffset: number;
}

/// What the page proves in its worker: a circuit, and its inputs as xark's JSON.
export interface PrivateProving {
  circuit: string;
  inputs: Record<string, unknown>;
  call: PrivateCall;
}

export interface PrivateRegistration extends PrivateProving {
  leaf: string;
}

/// A spend before the owner signs: the text that the wallet shows, and `message`, the padded
/// bytes that it signs, in base64.
export interface PrivatePrepared extends PrivateProving {
  text: string;
  message: string;
}

export type PrivateAction =
  | { kind: "shield"; mint: string; amount: string }
  | { kind: "transfer"; mint: string; amount: string; recipient: string };

/// `base` is `/api` for the intents service, or `/wallet` for the local wallet, which holds the keys.
async function call<T>(path: string, init?: RequestInit, base = "/api"): Promise<T> {
  const response = await fetch(`${base}${path}`, init);
  const body = (await response.json()) as T & ErrorBody;

  if (body.error !== undefined) {
    throw new ServiceError(
      response.status,
      body.error.code,
      body.error.message,
      body.error.details
    );
  }

  return body;
}

function post<T>(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  base = "/api"
): Promise<T> {
  return call<T>(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    },
    base
  );
}

function shown(index: Omit<ListedIndex, "shown">): string | null {
  return index.head ?? index.versions.filter((entry) => !entry.removed).at(-1)?.version ?? null;
}

/// `solana.org/token.transfer` as the path `solana.org/token.transfer`, with each part encoded.
function idPath(id: string): string {
  return id.split("/").map(encodeURIComponent).join("/");
}

export const api = {
  registry: () =>
    call<Registry>("/v1/registry").then((registry) => ({
      ...registry,
      interfaces: registry.interfaces.map((listed) => ({ ...listed, shown: shown(listed) })),
      implementations: registry.implementations.map((listed) => ({
        ...listed,
        shown: shown(listed),
      })),
    })),
  circuitVersion: (id: string, version: string) =>
    call<Published<CircuitDefinition>>(`/v1/circuits/${idPath(id)}/versions/${version}`),
  interfaceVersion: (id: string, version: string) =>
    call<Published<InterfaceDefinition>>(`/v1/interfaces/${idPath(id)}/versions/${version}`),
  implementationVersion: (id: string, version: string) =>
    call<Published<ImplementationDefinition>>(
      `/v1/implementations/${idPath(id)}/versions/${version}`
    ),
  wallets: () =>
    call<{ wallets: Wallet[] }>("/wallets", undefined, "/wallet").then((body) => body.wallets),
  matches: (interfaceId: string, version: string, body: unknown) =>
    post<{ implementations: Candidate[] }>(
      `/v1/interfaces/${idPath(interfaceId)}/versions/${version}/matches`,
      body
    ).then((answer) => answer.implementations),
  start: (request: unknown, tamper: boolean) =>
    post<Answer>("/v1/intents", request, tamper ? { "x-sdp-tamper": "1" } : {}),
  resume: (body: ContinueBody) => post<Answer>("/v1/intents/continue", body),
  read: (body: ReadBody) => post<ReadAnswer>("/v1/read", body),
  /// The wallet builds the spend that a `build` names, and proves it with its own prover or the
  /// service's. Only the caller talks to its wallet.
  build: (spend: Record<string, unknown>, prover: Prover) =>
    post<Record<string, unknown>>("/shielded/build", { spend, prover }, {}, "/wallet"),
  /// `unverified` lists the instructions in no segment that the caller accepts. The wallet refuses
  /// the transaction unless the list equals what its own verification finds.
  send: (
    transaction: NonNullable<Plan["transaction"]>,
    unverified: number[],
    intents: string[] = []
  ) =>
    post<{ signature: string }>(
      "/send",
      { message: transaction.messageBytes, presigned: transaction.presigned, unverified, intents },
      {},
      "/wallet"
    ),
  bunker: (owner: string) => call<Bunker>(`/v1/bunker/${owner}`),
  prepareWalletSettings: (vault: string, maxMessageAgeSeconds: number, feePayer: string | null) =>
    post<{
      kind: "sign";
      text: string;
      authorization: {
        maxMessageAgeSeconds: number;
        issuedAt: number;
        expiresAt: number;
        nonce: string;
        execution: unknown;
        payers: unknown;
      };
    }>(`/v1/wallets/${vault}/settings`, {
      kind: "prepare",
      maxMessageAgeSeconds,
      ...(feePayer === null
        ? { execution: { type: "relay", relay: "local-kora" } }
        : { payers: { fee: feePayer } }),
    }),
  submitWalletSettings: (vault: string, authorization: unknown, signature: string) =>
    post<{
      kind: "done";
      signature: string | null;
      transaction: NonNullable<Plan["transaction"]> | null;
    }>(`/v1/wallets/${vault}/settings`, { kind: "submit", authorization, signature }),
  createBunkerWallet: (owner: string, feePayer: string | null) =>
    post<{
      wallet: { address: string; type: "bunker" };
      signature: string | null;
      transaction: NonNullable<Plan["transaction"]> | null;
    }>("/v1/wallets", {
      type: "bunker",
      owner,
      ...(feePayer === null
        ? { execution: { type: "relay", relay: "local-kora" } }
        : { payers: { fee: feePayer } }),
    }),
  /// An organization's list by its id, such as `solana.org/assets`.
  labelList: (id: string) => call<LabelList>(`/v1/labels/${idPath(id)}`),
  book: (owner: string) => call<LabelList>(`/v1/labels/book/${owner}`),
  privateBunker: (owner: string) => call<PrivateBunker>(`/v1/bunker/private/${owner}`),
  privateNotes: (owner: string, derivation: string) =>
    post<PrivateNotes>("/v1/bunker/private/notes", { owner, derivation }),
  /// `feePayer` pays the rent of the registration's record, which makes a proof register once.
  privateRegister: (owner: string, derivation: string, feePayer: string) =>
    post<PrivateRegistration>("/v1/bunker/private/register", { owner, derivation, feePayer }),
  privatePrepare: (body: {
    owner: string;
    derivation: string;
    feePayer: string;
    action: PrivateAction;
  }) => post<PrivatePrepared>("/v1/bunker/private/prepare", body),
  /// `proof` is the 256-byte proof, in base64.
  privateTransaction: (body: { call: PrivateCall; proof: string; feePayer: string }) =>
    post<BunkerTransaction>("/v1/bunker/private/transaction", body),
  ring: () =>
    call<{ wallets: RingBalance[] }>("/ring", undefined, "/wallet").then((body) => body.wallets),
  shield: (address: string, lamports: number) =>
    post<{ lamports: number }>("/ring/shield", { address, lamports }, {}, "/wallet"),
  /// The Jupiter wrapper's switch that adds an approval to an attacker.
  adapterMode: (malicious: boolean) =>
    fetch("/adapter/mode", { method: "POST", body: JSON.stringify({ malicious }) }).then(
      (response) => response.ok
    ),
};

/// The form's view of an interface definition.
export function interfaceForm(definition: InterfaceDefinition): InterfaceDocument {
  return {
    read: definition.read === true,
    settlement: definition.settlement ?? "atomic",
    display: definition.display,
    inputs: definition.inputs.map((input) => ({
      name: input.name,
      type: typeName(input.type),
      signer: input.signer ?? false,
      optional: input.optional ?? false,
      amountMint: input.display?.amount?.mint ?? null,
      labelKind: input.labelKind ?? null,
    })),
    outputs: definition.outputs.map((output) => ({
      name: output.name,
      type: typeName(output.type),
    })),
    postConditions: definition.postConditions.map((condition) => condition.message),
    suggestions: definition.suggestions ?? null,
  };
}

/// `address[]` for an array of addresses.
function typeName(type: string | { array: string }): string {
  return typeof type === "string" ? type : `${type.array}[]`;
}

const REMOTE_RECIPES: Record<NonNullable<ImplementationDefinition["recipe"]["returns"]>, Recipe> = {
  instructions: "remote",
  transaction: "remote transaction",
  outputs: "remote outputs",
};

export function recipeOf(definition: ImplementationDefinition): Recipe {
  return definition.recipe.kind === "remote"
    ? REMOTE_RECIPES[definition.recipe.returns ?? "instructions"]
    : definition.recipe.kind;
}

export function isReadAmount(value: unknown): value is ReadAmount {
  return (
    typeof value === "object" && value !== null && "uiAmountString" in value && "amount" in value
  );
}
