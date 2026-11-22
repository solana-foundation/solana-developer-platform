use super::step::{needs_build, planned, Planning};
use crate::{Service, ServiceError};
use base64::Engine as _;
use sdp_intents_chain::{CachedRpc, Freshness};
use sdp_intents_client::message::{read_transaction, LookupTable, WireMessage};
use sdp_intents_client::{json as plan_json, remote};
use sdp_intents_planner::{
    verify_transaction_labeled, AccountMap, ProviderSignature, RemoteAnswer, VerifiedProvider, VerifiedTransaction,
    VerifyStep,
};
use sdp_intents_spec::Address;
use serde_json::{json, Value};

const MAX_VERIFY_ROUNDS: usize = 8;

/// A body of `{ "message": base64, "expected": text }`, or of `{ "transaction": base64 }` with a
/// whole transaction in wire form, whose signatures it ignores. Either is of any version.
/// `expected` is the plan's message, when the caller has one. A provider's transaction also holds
/// `presigned` and the plan's `request`, and is planned again with the transaction as the
/// endpoint's answer.
pub async fn verify(service: &Service, body: &crate::requests::planning::VerifyRequest) -> Result<Value, ServiceError> {
    let chain = &service.chain;
    let encoded = serde_json::to_value(body)?;
    let message = message_of(&encoded)?;
    let tables = lookup_tables(chain, &message.lookup_tables()).await?;
    let expected = body.expected.as_deref();
    let presigned = presigned(&encoded)?;

    let known = plan_json::known_intents(encoded.get("intents")).map_err(ServiceError::invalid_request)?;
    let labels = encoded.get("labels").or_else(|| encoded.pointer("/request/labels"));
    let book = plan_json::book(labels).map_err(ServiceError::invalid_request)?;

    if presigned.is_empty() {
        let transaction = message.decode(&tables)?;

        return Ok(plan_json::verified(&verified(chain, &transaction, &known, book.as_ref()).await?, expected));
    }

    let request = body
        .request
        .as_ref()
        .ok_or_else(|| ServiceError::invalid_request("a provider's transaction needs its `request`"))?;
    let frozen = remote::frozen_from_parts(&message, presigned, &tables)?;
    let answer = RemoteAnswer::transaction(frozen, Vec::new());
    let replanned = match planned(service, request, None, Some(answer)).await? {
        Planning::Planned(planned) => VerifiedProvider::of(planned.plan, message.bytes())?,
        Planning::Build(_) => return Err(needs_build()),
    };

    Ok(json!({
        "message": replanned.message(),
        "matches": expected.map(|expected| expected == replanned.message()),
        "intents": [],
        "unverified": [],
        "checkedBy": "simulation",
    }))
}

/// The message of `message`, or of the wire transaction in `transaction`.
pub fn message_of(body: &Value) -> Result<WireMessage, ServiceError> {
    let base64_of = |key: &str| {
        body.get(key).and_then(Value::as_str).map(|text| {
            base64::engine::general_purpose::STANDARD
                .decode(text)
                .map_err(|error| ServiceError::invalid_request(format!("`{key}` is not base64: {error}")))
        })
    };

    match (base64_of("message"), base64_of("transaction")) {
        (Some(message), None) => Ok(WireMessage::parse(&message?)?),
        (None, Some(transaction)) => Ok(read_transaction(&transaction?)?.message),
        _ => Err(ServiceError::invalid_request(
            "the body holds `message`, the base64 of a message, or `transaction`, the base64 of a transaction",
        )),
    }
}

/// The lookup tables at `addresses`, read live, because a table can grow.
pub(crate) async fn lookup_tables(chain: &CachedRpc, addresses: &[Address]) -> Result<Vec<LookupTable>, ServiceError> {
    if addresses.is_empty() {
        return Ok(Vec::new());
    }

    let fetched = chain.accounts(addresses, Freshness::Live).await?;

    Ok(addresses
        .iter()
        .zip(&fetched)
        .map(|(address, account)| LookupTable::read(*address, account.as_ref()))
        .collect::<Result<Vec<_>, _>>()?)
}

/// `known` are the caller's whole intents, which a private intent's message and a flow's part
/// render from.
async fn verified(
    chain: &CachedRpc,
    transaction: &sdp_intents_planner::Transaction,
    known: &[Vec<u8>],
    book: Option<&Address>,
) -> Result<VerifiedTransaction, ServiceError> {
    let mut accounts = AccountMap::default();
    let known: Vec<&[u8]> = known.iter().map(Vec::as_slice).collect();

    for _ in 0..MAX_VERIFY_ROUNDS {
        match verify_transaction_labeled(transaction, &accounts, &known, book)? {
            VerifyStep::Fetch(addresses) => {
                let fetched = chain.accounts(&addresses, Freshness::Live).await?;
                accounts.insert_fetched(&addresses, fetched);
            }
            VerifyStep::Done(verified) => return Ok(*verified),
        }
    }

    Err(ServiceError::refused(
        "verify",
        format!("the verifier asked for accounts in more than {MAX_VERIFY_ROUNDS} rounds"),
    ))
}

/// The provider's signatures that a plan of a provider's transaction holds, as `presigned`.
fn presigned(body: &Value) -> Result<Vec<ProviderSignature>, ServiceError> {
    sdp_intents_planner::json::presigned_from_json(body.get("presigned")).map_err(ServiceError::invalid_request)
}
