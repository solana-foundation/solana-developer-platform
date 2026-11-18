// The calls of the Try it tab as curl, TypeScript, Rust, and the CLI.

import type { Snippet } from "@/components/Code";

const SERVICE = "http://127.0.0.1:8787";
const RPC = "http://127.0.0.1:8899";
const WALLET = "http://127.0.0.1:8794";

// A single quote ends the shell's quoted string, so each one closes, escapes, and reopens it.
function shellJson(value: object): string {
  return `'${JSON.stringify(value, null, 2).replace(/'/g, "'\\''")}'`;
}

export function startSnippets(request: object): Record<string, string> {
  const body = JSON.stringify(request, null, 2);

  return {
    curl: startCurl(request),
    TypeScript: `const answer = await fetch("${SERVICE}/v1/intents", {\n  method: "POST",\n  headers: { "content-type": "application/json" },\n  body: JSON.stringify(${body.replace(/\n/g, "\n  ")}),\n}).then((response) => response.json());\n// Keep answer.progress, and do what answer.next says.`,
    Rust: `let request = serde_json::json!(${body});\nlet answer: serde_json::Value = reqwest::blocking::Client::new()\n    .post("${SERVICE}/v1/intents")\n    .json(&request)\n    .send()?\n    .json()?;\n// Keep answer["progress"], and do what answer["next"] says.`,
  };
}

export function startCurl(request: object): string {
  return `curl -s ${SERVICE}/v1/intents \\\n  -H 'content-type: application/json' \\\n  -d ${shellJson(request)}`;
}

/// The service renders the text that the bunker's owner signs, for the plan request.
export function bunkerPrepareSnippets(owner: string, request: object): Record<string, string> {
  const body = { owner, request };
  const json = JSON.stringify(body, null, 2);

  return {
    curl: `curl -s ${SERVICE}/v1/bunker/prepare \\\n  -H 'content-type: application/json' \\\n  -d ${shellJson(body)}`,
    TypeScript: `const prepared = await fetch("${SERVICE}/v1/bunker/prepare", {\n  method: "POST",\n  headers: { "content-type": "application/json" },\n  body: JSON.stringify(${json.replace(/\n/g, "\n  ")}),\n}).then((response) => response.json());\n// prepared.text is what the owner's wallet shows and signs.`,
  };
}

/// The owner's wallet signs the text, and the service builds the transaction that any fee payer
/// sends. The bunker checks the intent onchain, so the fee payer verifies nothing.
export function bunkerSendSnippets(feePayer: string): Record<string, string> {
  const body = {
    owner: "<prepared.owner>",
    call: "<prepared.call>",
    signature: "<base58 signature of prepared.text>",
    feePayer,
  };

  return {
    TypeScript: `const text = new TextEncoder().encode(prepared.text);\nconst { signature } = await wallet.signMessage(text);\nconst built = await fetch("${SERVICE}/v1/bunker/transaction", {\n  method: "POST",\n  headers: { "content-type": "application/json" },\n  body: JSON.stringify({\n    owner: prepared.owner,\n    call: prepared.call,\n    signature: bs58.encode(signature),\n    feePayer: "${feePayer}",\n  }),\n}).then((response) => response.json());\n// The fee payer signs built.transaction and sends it.`,
    curl: `curl -s ${SERVICE}/v1/bunker/transaction \\\n  -H 'content-type: application/json' \\\n  -d ${shellJson(body)}`,
  };
}

export function readSnippets(body: object): Record<string, string> {
  const json = JSON.stringify(body, null, 2);

  return {
    curl: `curl -s ${SERVICE}/v1/read \\\n  -H 'content-type: application/json' \\\n  -d ${shellJson(body)}`,
    TypeScript: `const read = await fetch("${SERVICE}/v1/read", {\n  method: "POST",\n  headers: { "content-type": "application/json" },\n  body: JSON.stringify(${json.replace(/\n/g, "\n  ")}),\n}).then((response) => response.json());\n// read.outputs holds each output in base units, and an amount as { amount, decimals, uiAmountString, mint }.`,
  };
}

/// `progress` is large, and the caller sends it back unchanged, so the shown call names it.
export function continueSnippet(body: object): Snippet {
  const shown = { ...body, progress: "<progress from the last answer>" };
  const curl = (value: object) =>
    `curl -s ${SERVICE}/v1/intents/continue \\\n  -H 'content-type: application/json' \\\n  -d ${shellJson(value)}`;

  return { shown: curl(shown), copied: curl(body) };
}

/// The local wallet builds and proves the spend. Only the caller talks to its wallet.
export function buildSnippet(spend: object, prover: string): Snippet {
  const curl = (value: object) =>
    `curl -s ${WALLET}/shielded/build \\\n  -H 'content-type: application/json' \\\n  -d ${shellJson(value)}`;

  return { shown: curl({ spend: "<next.spend>", prover }), copied: curl({ spend, prover }) };
}

/// The signer verifies against its own RPC, not against the service that planned the transaction.
/// The TypeScript library runs the Rust client's verifier, compiled to WebAssembly.
function verifySnippets(message: { typescript: string; rust: string }) {
  return {
    TypeScript: `import { Verifier } from "@sdp/intents-verifier";\nimport verifierWasm from "@sdp/intents-verifier/verifier.wasm?url";\n\n// Node passes the module's bytes to \`Verifier.load\`, in place of its URL.\nconst verifier = await Verifier.load(verifierWasm);\n${message.typescript}\nconst verified = await verifier.verifyMessage(message, "${RPC}");\n\nif (verified.message !== step.message || verified.unverified.length > 0) {\n  throw new Error("the transaction does not prove the step's message");\n}`,
    Rust: `use base64::Engine as _;\n\nlet client = sdp_intents_client::Client::new("${RPC}");\n${message.rust}\nlet verified = client.verify_message(&message)?;\n\nif verified.message != step.message || !verified.unverified.is_empty() {\n    return Err("the transaction does not prove the step's message".into());\n}`,
  };
}

/// A plan of instructions alone: the caller compiles it to a message of any version, then verifies
/// that message.
export function compileSnippets(): Record<string, string> {
  return {
    CLI: `# Compile the instructions as a legacy, v0, or v1 transaction, then verify and send it.\nsdp-intents verify plan.json --rpc ${RPC} --version 0 --lookup-table <table>\nsdp-intents send plan.json --rpc ${RPC} --version 0 --lookup-table <table> --keypair <signer.json>`,
    ...verifySnippets({
      typescript:
        "// The message that the caller compiled, of any version.\nconst message = compiledMessage;",
      rust: "// The message that the caller compiled, of any version.\nlet message = compiled_message;",
    }),
  };
}

/// The wallet's call comes first: the local wallet verifies the transaction again, signs it with its
/// keys, and sends it. The service holds no key.
export function sendSnippets(compiled: string): Record<string, string | Snippet> {
  const verify = verifySnippets({
    typescript:
      // biome-ignore lint/security/noSecrets: a code sample, not a secret.
      "const message = Uint8Array.from(atob(step.transaction.messageBytes), (c) => c.charCodeAt(0));",
    rust: `let message = base64::engine::general_purpose::STANDARD.decode("${compiled.slice(0, 24)}…")?;`,
  });
  const curl = (message: string) =>
    `curl -s ${WALLET}/send \\\n  -H 'content-type: application/json' \\\n  -d ${shellJson({ message })}`;

  return {
    curl: { shown: curl(`${compiled.slice(0, 32)}…`), copied: curl(compiled) },
    TypeScript: verify.TypeScript,
    Rust: `${verify.Rust}\n\nlet signature = client.send_message(&message, &[&fee_payer, &owner])?;`,
    CLI: `# The client's verifier reads the registry over RPC, with no service.\nsdp-intents verify plan.json --rpc ${RPC}\nsdp-intents send plan.json --rpc ${RPC} --keypair <signer.json>`,
  };
}
