//! The JSON forms of a plan and of a verified transaction, which the CLI prints and the service
//! returns.

use base64::Engine as _;
use serde_json::{json, Value};

use sdp_intents_planner::{Instruction, Plan, PlannedIntent, VerifiedTransaction};
use sdp_intents_spec::Address;

use sdp_intents_planner::json::verified_json;
pub use sdp_intents_planner::json::{base58, from_base58, hex, spend_json as spend};

use crate::Prepared;

/// A plan in the shape of `DESIGN.md`, section 4.1. `request` is the plan request as JSON.
/// `transaction` is there when the request asks for it. A provider's transaction has no
/// `instructions` and no `computeBudget`, because the provider signed every byte of its message.
pub fn plan(prepared: &Prepared, request: Value) -> Value {
    let plan = &prepared.plan;
    let budget = plan.transaction.budget;
    let signers: Vec<Value> = plan
        .signatures
        .iter()
        .map(|signature| json!({ "address": base58(&signature.address), "role": signature.role.as_text() }))
        .collect();

    let built = plan.frozen.is_none().then(|| {
        [
            ("instructions", plan.transaction.instructions.iter().map(instruction).collect::<Value>()),
            (
                "computeBudget",
                json!({
                    "unitLimit": budget.compute_unit_limit.to_string(),
                    "loadedAccountsDataSizeLimit": budget.loaded_accounts_data_size_limit.to_string(),
                    "heapSize": budget.heap_size.to_string(),
                }),
            ),
        ]
    });
    let transaction = prepared.compiled.as_ref().map(|compiled| {
        let transaction = json!({
            "version": compiled.message.version().json(),
            "messageBytes": base64(compiled.message.bytes()),
            "lastValidBlockHeight": compiled.last_valid_block_height.map(|height| height.to_string()),
            "presigned": presigned(prepared),
        });

        ("transaction", transaction)
    });

    let fields = [
        ("spec", json!("sdp-intents@1.0")),
        ("kind", json!("plan")),
        ("request", request),
        ("message", json!(plan.message)),
        ("intents", plan.intents.iter().map(intent_json).collect::<Value>()),
        ("flowIntent", plan.flow_intent.as_deref().map_or(Value::Null, |intent| json!(base64(intent)))),
        ("signers", Value::Array(signers)),
        ("priorityFeeLamports", json!(plan.transaction.priority_fee_lamports.to_string())),
    ]
    .into_iter()
    .chain(built.into_iter().flatten())
    .chain(transaction)
    .chain([("simulation", simulation_json(plan))]);

    Value::Object(fields.map(|(key, value)| (key.to_owned(), value)).collect())
}

/// The units of the whole run, and of each instruction. A builtin program logs no units, so its
/// entry is `null`.
fn simulation_json(plan: &Plan) -> Value {
    let units: Vec<Value> = plan
        .units_by_instruction
        .iter()
        .map(|units| units.map_or(Value::Null, |units| json!(units.to_string())))
        .collect();

    json!({ "unitsConsumed": plan.units_consumed.to_string(), "unitsByInstruction": units })
}

/// `verify` and `span` are positions in the transaction's instructions.
fn intent_json(intent: &PlannedIntent) -> Value {
    json!({
        "intent": base64(&intent.intent),
        "display": intent.display,
        "digests": { "interface": digest(&intent.digests.interface), "implementation": digest(&intent.digests.implementation) },
        "builder": intent.builder.map(|program| json!({ "program": base58(&program) })),
        "outputs": base64(&intent.outputs),
        "verify": intent.verify,
        "span": { "start": intent.span.start, "end": intent.span.end },
        "builderSimulations": intent.builder_simulations,
        "labels": intent.labels.as_ref().map(|labels| json!({ "book": base58(&labels.book), "hints": labels.hints })),
    })
}

/// The `EarnVaultInstruction` shape: base58 addresses, numeric roles, and base64 data.
pub fn instruction(instruction: &Instruction) -> Value {
    let accounts: Vec<Value> = instruction
        .accounts
        .iter()
        .map(|meta| json!({ "address": base58(&meta.address), "role": u8::from(meta.role) }))
        .collect();

    json!({ "programAddress": base58(&instruction.program), "accounts": accounts, "data": base64(&instruction.data) })
}

/// The whole intents that a caller knows, from a list of base64 intents or of a plan's intents,
/// each with its `intent`. A private intent's message renders from one of them.
pub fn known_intents(list: Option<&Value>) -> Result<Vec<Vec<u8>>, String> {
    let Some(list) = list else { return Ok(Vec::new()) };
    let entries = list.as_array().ok_or("`intents` is not a list")?;

    entries
        .iter()
        .map(|entry| {
            let text = entry.as_str().or_else(|| entry.get("intent").and_then(Value::as_str));
            let text = text.ok_or("each of `intents` is a base64 intent, or a plan's intent with `intent`")?;

            base64::engine::general_purpose::STANDARD
                .decode(text)
                .map_err(|error| format!("an intent is not base64: {error}"))
        })
        .collect()
}

/// Every whole intent that a plan's JSON holds: each of its `intents`, then its `flowIntent`.
pub fn plan_known_intents(plan: &Value) -> Result<Vec<Vec<u8>>, String> {
    let flow_intent = plan.get("flowIntent").filter(|intent| !intent.is_null()).map(|intent| json!([intent]));
    let flow_intent = known_intents(flow_intent.as_ref())?;

    Ok([known_intents(plan.get("intents"))?, flow_intent].concat())
}

/// The signer's book of labels that a body or a plan request names as `labels`, in base58.
pub fn book(labels: Option<&Value>) -> Result<Option<Address>, String> {
    let Some(labels) = labels.filter(|labels| !labels.is_null()) else { return Ok(None) };
    let text = labels.as_str().ok_or("`labels` is the base58 address of a book")?;

    from_base58(text).map(Some).ok_or_else(|| "`labels` is not a base58 address".to_owned())
}

pub fn base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn digest(digest: &[u8; 32]) -> String {
    format!("sha256:{}", hex(digest))
}

/// The provider's signatures of a plan that is a provider's transaction.
fn presigned(prepared: &Prepared) -> Vec<Value> {
    let signatures = prepared.plan.frozen.iter().flat_map(|frozen| &frozen.signatures);

    signatures
        .map(|signed| json!({ "address": base58(&signed.signer), "signature": bs58::encode(signed.signature).into_string() }))
        .collect()
}

/// What a transaction proves to its signer. `matches` compares the message with `expected`, the
/// message of the plan, when the caller has one.
pub fn verified(verified: &VerifiedTransaction, expected: Option<&str>) -> Value {
    let mut fields = verified_json(verified);
    fields.shift_insert(1, "matches".to_owned(), json!(expected.map(|expected| expected == verified.message)));

    Value::Object(fields)
}
