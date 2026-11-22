// Run against the playground service with local Kora enabled. The owner signs text only.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  call,
  fromBase58,
  expect,
  poll,
  rpcClient,
  SYSTEM,
  TOKEN_PROGRAM,
  USDC,
  textSigner,
  tokenAmount,
} from "./surfnet.mjs";

const registryIdl = JSON.parse(readFileSync(new URL("../programs/target/idl/registry.json", import.meta.url), "utf8"));
const AUTHORIZATION_ERROR = `0x${registryIdl.errors.find((error) => error.name === "WrongAuthorization").code.toString(16)}`;

const RPC = process.argv[2] ?? "http://127.0.0.1:8899";
const SERVICE = process.argv[3] ?? "http://127.0.0.1:8787";
const rpc = rpcClient(RPC);
const owner = await textSigner();
const recipient = await textSigner();
const bunker = await call(SERVICE, `/v1/bunker/${owner.address}`);
const fee = bunker.relay;
if (!fee) throw new Error("The service needs --bunker-kora");

const ACTION_AMOUNT = 1_000_000n;
const balance = async (address) => BigInt((await rpc("getBalance", [address])).value);
const feeBalance = async () =>
  fee.mint === SYSTEM ? balance(bunker.vault) : tokenAmount(rpc, bunker.vault, fee.mint);
const feeProgram =
  fee.mint === SYSTEM
    ? null
    : (await rpc("getAccountInfo", [fee.mint, { encoding: "base64" }])).value.owner;
await rpc("surfnet_setAccount", [bunker.vault, { lamports: 1_000_000_000 }]);
await rpc("surfnet_setAccount", [recipient.address, { lamports: 1_000_000_000 }]);
if (fee.mint !== SYSTEM) {
  await rpc("surfnet_setTokenAccount", [
    bunker.vault,
    fee.mint,
    { amount: 10_000_000, state: "initialized" },
    feeProgram,
  ]);
}

await call(SERVICE, "/v1/wallets", {
  type: "bunker",
  owner: owner.address,
  execution: { type: "relay", relay: "local-kora" },
});
const reopened = await call(SERVICE, "/v1/wallets", {
  type: "bunker",
  owner: owner.address,
  execution: { type: "relay", relay: "local-kora" },
});
expect(reopened.signature === null, "wallet setup is idempotent");

const request = {
  spec: "sdp-intents@1.0",
  kind: "plan",
  wallet: { address: bunker.vault, type: "bunker" },
  execution: { type: "relay", relay: "local-kora" },
  options: { validForSeconds: 300 },
  intents: [
    {
      interface: "solana.org/token.transfer@^1",
      implementation: "solana.org/system.token.transfer@^1",
      inputs: {
        from: bunker.vault,
        to: recipient.address,
        mint: SYSTEM,
        amount: ACTION_AMOUNT.toString(),
      },
    },
  ],
};

async function prepare(edit = () => {}, source = request, renderText = (text) => text) {
  const started = await call(SERVICE, "/v1/intents", source);
  const [step] = started.next.steps;
  const text = renderText(step.text);
  const signature = await owner.signText(text);
  const progress = structuredClone(started.progress);
  // Adversarial tests obtain bytes without asking continue to submit them.
  progress.execution = { type: "wallet" };
  progress.steps[step.name].text.call.text = text;
  edit(progress.steps[step.name].text.call);
  const answer = await call(SERVICE, "/v1/intents/continue", { progress, signatures: [signature] });

  return { text, transaction: answer.next.steps[0].transaction };
}

function compactCheck(call) {
  const execute = call.instructions.at(-1);
  const data = Buffer.from(execute.data, "base64");
  const length = data.readUInt32LE(16);
  const encoded = data.subarray(20, 20 + length);
  const firstAccount = execute.accounts[5].address === SYSTEM ? 6 : 9;
  const accounts = execute.accounts.slice(firstAccount).map((account) => Buffer.from(fromBase58(account.address)));
  const chunks = [];
  for (let at = 3; at < encoded.length;) {
    const tag = encoded[at++];
    if (tag < 128) {
      chunks.push(encoded.subarray(at, at + tag + 1));
      at += tag + 1;
    } else {
      chunks.push(accounts[tag === 255 ? encoded[at++] : tag - 128]);
    }
  }
  const bytes = Buffer.concat(chunks);
  expect(bytes.length === encoded.readUInt16LE(1), "the compact invocation has its declared length");

  return { execute, data, length, bytes, accounts };
}

function encodedCheck(bytes, accounts) {
  const parts = [Buffer.from([1, bytes.length & 255, bytes.length >> 8])];
  const referenceAt = (at) => accounts.findIndex((account) => bytes.subarray(at, at + 32).equals(account));
  for (let at = 0; at < bytes.length;) {
    const account = referenceAt(at);
    if (account >= 0) {
      parts.push(Buffer.from(account < 127 ? [128 + account] : [255, account]));
      at += 32;
    } else {
      const first = at++;
      while (at < bytes.length && at - first < 128 && referenceAt(at) < 0) at++;
      parts.push(Buffer.from([at - first - 1]), bytes.subarray(first, at));
    }
  }

  return Buffer.concat(parts);
}

function setRentCap(call, amount) {
  const compact = compactCheck(call);
  let offset = 2 + compact.bytes.readUInt16LE(0);
  for (let vector = 0; vector < 3; vector++) offset += 4 + compact.bytes.readUInt32LE(offset);
  compact.bytes.writeBigUInt64LE(amount, offset);
  const encoded = encodedCheck(compact.bytes, compact.accounts);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(encoded.length);
  compact.execute.data = Buffer.concat([
    compact.data.subarray(0, 16), length, encoded, compact.data.subarray(20 + compact.length),
  ]).toString("base64");
}

async function relay(prepared) {
  return call(SERVICE, "/v1/bunker/relay", { messageBytes: prepared.transaction.messageBytes });
}

// These calls bypass the gateway to test the onchain authorization boundary itself.
async function koraDirect(prepared) {
  const apiKey = readFileSync(
    new URL("../target/playground/kora/api-key", import.meta.url),
    "utf8"
  ).trim();
  const transaction = Buffer.concat([
    Buffer.from(prepared.transaction.messageBytes, "base64"),
    Buffer.alloc(64),
  ]).toString("base64");
  const response = await fetch("http://127.0.0.1:18081", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "signTransaction",
      params: { transaction, signer_key: fee.feePayer },
    }),
  });
  const answer = await response.json();
  if (answer.error) throw new Error(answer.error.message);

  return answer.result;
}

async function nextNonce(text) {
  const used = BigInt(/ \| nonce (\d+) \| /.exec(text)[1]);
  const found = await poll(
    () => call(SERVICE, `/v1/bunker/${owner.address}`),
    (value) => value.nonce !== null && BigInt(value.nonce) > used,
    { attempts: 40, intervalMs: 100 }
  );
  expect(found !== undefined, "the nonce advances after the relay sends");
}

async function refused(label, run, expectedCode = null) {
  const before = await feeBalance();
  const recipientBefore = await balance(recipient.address);
  const error = await run().then(
    () => null,
    (error) => error
  );
  expect(error !== null, label);
  if (expectedCode !== null) {
    expect(
      error.message.includes(`custom program error: ${expectedCode}`),
      "the expected onchain check rejects the call"
    );
  }

  expect((await feeBalance()) === before, "the refused call charges no relay fee");
  expect(
    (await balance(recipient.address)) === recipientBefore,
    "the refused call moves no action funds"
  );
}

console.log(`Kora pays; the bunker reimburses ${fee.amount} units of ${fee.mint}`);
expect(
  !JSON.stringify(request).includes(owner.address),
  "the operation request contains no owner key"
);
await refused("an unregistered vault cannot claim bunker authorization", () =>
  call(SERVICE, "/v1/intents", {
    ...request,
    wallet: { address: recipient.address, type: "bunker" },
  })
);
await refused("the wallet hint cannot supply another authority", () =>
  call(SERVICE, "/v1/intents", {
    ...request,
    wallet: { ...request.wallet, owner: recipient.address },
  })
);
await refused("an unsupported relay cannot select a signing endpoint", () =>
  call(SERVICE, "/v1/intents", { ...request, execution: { type: "relay", relay: "unknown" } })
);
await refused("a fee payer cannot conflict with the selected relay", () =>
  call(SERVICE, "/v1/intents", { ...request, payers: { fee: recipient.address } })
);
const before = await feeBalance();
const recipientBefore = await balance(recipient.address);
const started = await call(SERVICE, "/v1/intents", request);
const [authorization] = started.next.steps;
expect(authorization.signer === owner.address, "the chain resolves the vault's controlling owner");
expect(authorization.relay === undefined, "the client needs no relay routing hint");
const signature = await owner.signText(authorization.text);
const completed = await call(SERVICE, "/v1/intents/continue", {
  progress: started.progress,
  signatures: [signature],
});
expect(completed.next.kind === "done", "continue relays and confirms without another signing step");
expect(
  completed.transactions.length === 1,
  "the result includes the submitted transaction signature"
);
const first = { text: authorization.text };
expect(
  first.text.includes("paying transaction fee of") && first.text.includes(fee.recipient),
  "the signed text names the fee and relay"
);
console.log(first.text);
const sent = completed.transactions[0];
console.log(`landed ${sent.signature}`);
const landedBytes = await rpc("getTransaction", [sent.signature, {
  encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed",
}]);
const transactionBytes = Buffer.from(landedBytes.transaction[0], "base64");
expect(!transactionBytes.includes(Buffer.from(first.text)), "the transaction omits the full signed text");
console.log(`  compact transaction: ${transactionBytes.length} bytes; readable text: ${Buffer.byteLength(first.text)} bytes`);
await nextNonce(first.text);
expect(
  (await balance(recipient.address)) - recipientBefore === ACTION_AMOUNT,
  "the action transfers its exact amount"
);
const expectedDebit = BigInt(fee.amount) + (fee.mint === SYSTEM ? ACTION_AMOUNT : 0n);
expect(
  before - (await feeBalance()) === expectedDebit,
  "the vault pays the action and the exact quoted relay fee"
);

await refused("a replay fails", () =>
  call(SERVICE, "/v1/intents/continue", {
    progress: started.progress,
    signatures: [signature],
  })
);
await refused("a changed fee fails", async () =>
  relay(
    await prepare((call) => {
      const execute = call.instructions.at(-1);
      const data = Buffer.from(execute.data, "base64");
      data.writeBigUInt64LE(BigInt(fee.amount) + 1n, 8);
      execute.data = data.toString("base64");
    })
  )
);
await refused("an extra outer instruction fails", async () =>
  relay(
    await prepare((call) => {
      call.instructions.unshift({ programAddress: SYSTEM, accounts: [], data: "" });
    })
  )
);
await koraDirect(await prepare());
console.log("  ok: the direct Kora test accepts an unchanged paid execute");
await refused("the program rejects text that the registry did not render", async () =>
  koraDirect(await prepare(() => {}, request, (text) => text.replace("transfer 0.001 SOL", "transfer 0.002 SOL"))),
  AUTHORIZATION_ERROR
);
await refused("the program rejects a changed input account", async () =>
  koraDirect(await prepare((call) => {
    for (const account of call.instructions.at(-1).accounts) {
      if (account.address === recipient.address) account.address = fee.recipient;
    }
  })), AUTHORIZATION_ERROR
);
await refused("the program rejects an unsupported compact format", async () =>
  koraDirect(await prepare((call) => {
    const execute = call.instructions.at(-1);
    const data = Buffer.from(execute.data, "base64");
    data[20] = 2;
    execute.data = data.toString("base64");
  }))
);
await refused("the program rejects a changed fee even without the gateway", async () =>
  koraDirect(
    await prepare((call) => {
      const execute = call.instructions.at(-1);
      const data = Buffer.from(execute.data, "base64");
      data.writeBigUInt64LE(BigInt(fee.amount) + 1n, 8);
      execute.data = data.toString("base64");
    })
  )
);
await refused("the fee clause cannot authorize an unpaid execute", async () =>
  koraDirect(
    await prepare((call) => {
      const execute = call.instructions.at(-1);
      const data = Buffer.from(execute.data, "base64");
      const discriminator = createHash("sha256").update("global:execute_compact").digest().subarray(0, 8);
      execute.data = Buffer.concat([discriminator, data.subarray(16)]).toString("base64");
      execute.accounts.splice(4, fee.mint === SYSTEM ? 2 : 5);
    })
  )
);

await rpc("surfnet_setTokenAccount", [
  bunker.vault,
  USDC,
  { amount: 10_000_000, state: "initialized" },
  TOKEN_PROGRAM,
]);
const rentRequest = structuredClone(request);
rentRequest.intents[0].implementation = "solana.org/splToken.transfer@^1";
rentRequest.intents[0].inputs.mint = USDC;
rentRequest.intents[0].inputs.memo = null;
await refused(
  "the program rejects a changed rent cap",
  async () => koraDirect(await prepare((call) => setRentCap(call, 1n), rentRequest)),
  AUTHORIZATION_ERROR
);
await refused(
  "the signed rent cap bounds account creation",
  async () =>
    koraDirect(
      await prepare(
        (call) => setRentCap(call, 0n),
        rentRequest,
        (text) => text.replace(/ \| rent up to [\d.]+ SOL from /, " | rent up to 0 SOL from ")
      )
    ),
  "0x179d"
);
const rentBefore = await balance(bunker.vault);
const payerBefore = await balance(fee.feePayer);
const createAccount = await prepare(() => {}, rentRequest);
const accountRent = BigInt(await rpc("getMinimumBalanceForRentExemption", [165]));
const rentSol =
  `${accountRent / 1_000_000_000n}.${(accountRent % 1_000_000_000n).toString().padStart(9, "0")}`.replace(
    /0+$/,
    ""
  );
expect(
  createAccount.text.includes(`rent up to ${rentSol} SOL from ${bunker.vault}`),
  "the signed text binds the vault and its account-creation rent cap"
);
await relay(createAccount);
await nextNonce(createAccount.text);
const accounts = await rpc("getTokenAccountsByOwner", [
  recipient.address,
  { mint: USDC },
  { encoding: "base64" },
]);
const rentPaid = BigInt(accounts.value[0].account.lamports);
expect(
  (await tokenAmount(rpc, recipient.address, USDC)) === ACTION_AMOUNT,
  "the transfer creates and credits the recipient's token account"
);
expect(
  rentBefore - (await balance(bunker.vault)) ===
    rentPaid + (fee.mint === SYSTEM ? BigInt(fee.amount) : 0n),
  "the vault pays the account rent and any SOL relay fee"
);
expect(
  payerBefore - (await balance(fee.feePayer)) ===
    (fee.mint === SYSTEM ? 5000n - BigInt(fee.amount) : 5000n),
  "Kora pays only the network fee and receives the relay payment"
);

const longRequest = structuredClone(request);
const labeledKeys = await Promise.all(Array.from({ length: 9 }, () => textSigner()));
longRequest.intents = [{
  interface: "solana.org/labels.add@^1", implementation: "solana.org/sdp.labels.add@^1",
  inputs: { owner: bunker.vault, addresses: labeledKeys.map((key) => key.address),
    labels: labeledKeys.map((_, index) => `label-${index}-` + "m".repeat(20)),
    kinds: labeledKeys.map(() => "wallet") },
}];
const longStarted = await call(SERVICE, "/v1/intents", longRequest);
const [longStep] = longStarted.next.steps;
expect(Buffer.byteLength(longStep.text) > 1024, "the readable message exceeds the CPI return-data limit");
const longCall = longStarted.progress.steps[longStep.name].text.call.instructions.at(-1);
expect(labeledKeys.every((key) => longCall.accounts.some((account) => account.address === key.address)),
  "public-key array inputs use the account table");
const longSignature = await owner.signText(longStep.text);
const longCompleted = await call(SERVICE, "/v1/intents/continue", {
  progress: longStarted.progress, signatures: [longSignature],
});
expect(longCompleted.next.kind === "done", "the canonical long message verifies without returning it through CPI");

const pending = await prepare();
if (fee.mint === SYSTEM) {
  await rpc("surfnet_setAccount", [bunker.vault, { lamports: Number(ACTION_AMOUNT) }]);
} else {
  await rpc("surfnet_setTokenAccount", [
    bunker.vault,
    fee.mint,
    { amount: 0, state: "initialized" },
    feeProgram,
  ]);
}

await refused("an unpaid relay fee rolls the action back", () => relay(pending));
console.log("The owner used no transaction signature and no local-wallet signing endpoint.");
