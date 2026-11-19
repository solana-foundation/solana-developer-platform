//! What a landed transaction reports for each intent of its plan (`DESIGN.md`, 4.1), and
//! `POST /v1/landed`. A landed output is an accounting value from the transaction's events or token
//! balances. The chain's record of the transaction is offchain history, so this proves nothing
//! onchain, and the plan's postconditions still bound what moved.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use sdp_intents_chain::{CachedRpc, Freshness};
use sdp_intents_client::message::LandedKeys;
use sdp_intents_compiler::{mint_decimals, MintAccount};
use sdp_intents_planner::{landed_json, landed_mints, landed_outputs, LandedIntent, LandedTransaction};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{Address, Intent, Interface};

use crate::error::ServiceError;
use crate::registry::{Registry, VersionChoice};
use crate::Service;

/// What one landed transaction reported, which `progress` keeps so that each step's transaction is
/// read once.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LandedRecord {
    pub signature: String,
    pub slot: u64,
    /// One entry for each intent of the plan, in order: `{ outputs, absent }`.
    pub intents: Vec<Value>,
    /// Why the transaction's outputs do not read, such as an event that does not fit its layout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// `{ signature, plan }`: the plan, or a `sign` step, whose transaction landed with `signature`. The
/// answer is `notFoundYet` while the RPC does not hold the transaction, which the caller asks again
/// for. An RPC that pruned it answers the same.
pub async fn landed_route(service: &Service, body: &Value) -> Result<Value, ServiceError> {
    let signature = body
        .get("signature")
        .and_then(Value::as_str)
        .ok_or_else(|| ServiceError::invalid_request("the body holds the transaction's `signature`"))?;
    let plan =
        body.get("plan").ok_or_else(|| ServiceError::invalid_request("the body holds the `plan` that landed"))?;

    Ok(match landed(service, plan, signature).await? {
        Some(record) => json!({ "status": "landed", "slot": record.slot.to_string(), "intents": record.intents }),
        None => json!({ "status": "notFoundYet" }),
    })
}

/// The landed outputs of each intent of `plan`, or `None` while the RPC does not hold the
/// transaction. One `getTransaction`, one read of the documents, and one of the mints.
pub async fn landed(service: &Service, plan: &Value, signature: &str) -> Result<Option<LandedRecord>, ServiceError> {
    let Some(answer) = service.chain.landed_with_meta(signature).await? else { return Ok(None) };
    let transaction = read(&answer)?;
    let planned = planned_intents(plan)?;
    let documents = documents(&service.chain, &planned).await?;
    let shared = planned.len() > 1;

    let intents = planned
        .iter()
        .zip(&documents)
        .map(|(intent, [interface, implementation])| LandedIntent {
            interface,
            implementation,
            intent: &intent.intent,
            outputs: &intent.outputs,
            span: intent.span.clone(),
            shared,
        })
        .collect::<Vec<_>>();
    let mints = intents.iter().map(landed_mints).collect::<Result<Vec<_>, _>>()?;
    let decimals = decimals(&service.chain, &mints.iter().flatten().map(|mint| mint.mint).collect::<Vec<_>>()).await?;

    let entries = intents
        .iter()
        .zip(&mints)
        .map(|(intent, mints)| {
            let outputs = landed_outputs(intent, &transaction)?;
            let interface = Interface::parse(intent.interface).map_err(spec_error)?;
            let amounts: Vec<_> = mints
                .iter()
                .filter_map(|mint| Some((*mint, *decimals.iter().find(|(known, _)| *known == mint.mint)?.1.as_ref()?)))
                .collect();

            Ok(landed_json(&outputs, &interface, &amounts))
        })
        .collect::<Result<Vec<_>, ServiceError>>()?;

    Ok(Some(LandedRecord { signature: signature.to_owned(), slot: transaction.slot, intents: entries, error: None }))
}

/// A `getTransaction` answer, read by the keys and the programs of its own message.
pub(crate) fn read(answer: &Value) -> Result<LandedTransaction, ServiceError> {
    let encoded = answer
        .pointer("/transaction/0")
        .and_then(Value::as_str)
        .ok_or_else(|| ServiceError::refused("landed", "the RPC answered the transaction without base64"))?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|error| ServiceError::refused("landed", format!("the landed transaction is not base64: {error}")))?;
    let keys = LandedKeys::read(&bytes).map_err(|error| ServiceError::refused("landed", error.to_string()))?;

    LandedTransaction::read(answer, keys.landed_message()).map_err(|reason| ServiceError::refused("landed", reason))
}

/// An intent of a plan's JSON: its document, its outputs, and its span.
struct PlannedIntent {
    intent: Vec<u8>,
    outputs: Vec<u8>,
    span: core::ops::Range<usize>,
}

fn planned_intents(plan: &Value) -> Result<Vec<PlannedIntent>, ServiceError> {
    let refused = |what: &str| ServiceError::invalid_request(format!("each of the plan's `intents` holds {what}"));
    let base64 = |entry: &Value, key: &str| -> Result<Vec<u8>, ServiceError> {
        let text = entry.get(key).and_then(Value::as_str).ok_or_else(|| refused(&format!("`{key}`")))?;

        base64::engine::general_purpose::STANDARD.decode(text).map_err(|_| refused(&format!("`{key}` in base64")))
    };
    let position = |entry: &Value, key: &str| -> Result<usize, ServiceError> {
        let number =
            entry.pointer(&format!("/span/{key}")).and_then(Value::as_u64).ok_or_else(|| refused("a `span`"))?;

        usize::try_from(number).map_err(|_| refused("a `span`"))
    };
    let entries = plan.get("intents").and_then(Value::as_array).ok_or_else(|| refused("an intent"))?;

    entries
        .iter()
        .map(|entry| {
            Ok(PlannedIntent {
                intent: base64(entry, "intent")?,
                outputs: base64(entry, "outputs")?,
                span: position(entry, "start")?..position(entry, "end")?,
            })
        })
        .collect()
}

/// The interface and the implementation at the exact versions that each intent names, in one read.
async fn documents(chain: &CachedRpc, planned: &[PlannedIntent]) -> Result<Vec<[Vec<u8>; 2]>, ServiceError> {
    let choices = planned
        .iter()
        .map(|planned| {
            let intent = Intent::parse(&planned.intent).map_err(spec_error)?;
            let choice = |kind, id: &sdp_intents_spec::wire::DocumentIdV1| VersionChoice {
                kind,
                organization: id.publisher,
                name_hash: id.name_hash,
                version: id.version,
            };

            Ok([
                choice(DocumentKind::Interface, intent.interface()),
                choice(DocumentKind::Implementation, intent.implementation()),
            ])
        })
        .collect::<Result<Vec<_>, ServiceError>>()?;
    let flat: Vec<VersionChoice> = choices.into_iter().flatten().collect();
    let documents = Registry { chain }.documents(&flat).await?;

    Ok(documents.as_chunks::<2>().0.to_vec())
}

/// The decimals of each mint, or `None` for an account that is not a mint.
async fn decimals(chain: &CachedRpc, mints: &[Address]) -> Result<Vec<(Address, Option<u8>)>, ServiceError> {
    if mints.is_empty() {
        return Ok(Vec::new());
    }

    let accounts = chain.accounts(mints, Freshness::Published).await?;

    Ok(mints
        .iter()
        .zip(accounts)
        .map(|(mint, account)| {
            let account = account.as_ref().map(|account| MintAccount { owner: &account.owner, data: &account.data });

            (*mint, mint_decimals(mint, account))
        })
        .collect())
}

fn spec_error(error: sdp_intents_spec::SpecError) -> ServiceError {
    ServiceError::refused("badDocument", error.to_string())
}
