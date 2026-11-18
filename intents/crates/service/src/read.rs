//! `POST /v1/read`: the outputs of a read interface (`DESIGN.md`, 4.20). A read lands nothing, so
//! its outputs prove nothing onchain. A write that uses them bounds its amounts with its own
//! postconditions.

use serde_json::{json, Map, Value};

use sdp_intents_chain::{CachedRpc, Freshness};
use sdp_intents_client::{fresh_address, remote};
use sdp_intents_compiler::{format_version, IdRange};
use sdp_intents_planner::{
    outputs_with_amounts_json, AccountMap, Funder, PlanError, ReadRequest, ReadResult, ReadStep, Reader, RemoteCall,
};
use sdp_intents_spec::{Address, Implementation, Interface};

use crate::describe::recipe_name;
use crate::error::ServiceError;
use crate::registry::{catalog, IntentReference, Registry};
use crate::Service;

/// A read takes at most 4 `hasOne` levels and 4 builder rounds, and one fetch of the mints that its
/// templates name.
const MAX_READ_ROUNDS: usize = 10;

/// A body of `{ "interface", "implementation", "inputs", "allowUnapproved", "funder" }`. `funder`
/// names an account that pays a builder simulation, which a service that simulates over RPC needs.
pub async fn read(service: &Service, body: &Value) -> Result<Value, ServiceError> {
    let reference = reference(body)?;
    let documents = Registry { chain: &service.chain }
        .intent_documents(core::slice::from_ref(&reference))
        .await?
        .pop()
        .ok_or_else(|| ServiceError::not_found("unknownInterface", "the registry holds no such read"))?;
    let catalog = catalog([&documents.interface, &documents.implementation])?;
    let intent = json!({
        "spec": "sdp-intents@1.0",
        "kind": "intent",
        "interface": body.get("interface"),
        "implementation": body.get("implementation"),
        "inputs": body.get("inputs").cloned().unwrap_or_else(|| json!({})),
        "options": { "allowUnapproved": reference.allow_unapproved },
    });
    let text = crate::amounts::in_base_units(&service.chain, &catalog, &intent).await?.to_string();
    let compiled = catalog.compile_intent(&text).map_err(|report| ServiceError::compile(&report, &text))?;

    let request = ReadRequest {
        interface: &documents.interface.bytes,
        implementation: &documents.implementation.bytes,
        intent: &compiled.bytes,
        funder: funder(&service.chain, body)?,
    };
    let result = run(&service.chain, request).await?;

    let interface = Interface::parse(&documents.interface.bytes).map_err(PlanError::from)?;
    let implementation = Implementation::parse(&documents.implementation.bytes).map_err(PlanError::from)?;
    let interface_name = interface.name().map_err(PlanError::from)?;
    let implementation_name = implementation.name().map_err(PlanError::from)?;
    let id = |organization: &str, name: &[u8], version| {
        format!("{organization}/{}@{}", String::from_utf8_lossy(name), format_version(version))
    };

    Ok(json!({
        "interface": id(&documents.interface.organization, interface_name, interface.id().version),
        "implementation": id(&documents.implementation.organization, implementation_name, implementation.id().version),
        "recipe": recipe_name(implementation.recipe().map_err(PlanError::from)?),
        "outputs": Value::Object(outputs_with_amounts_json(&interface, &result.outputs, &result.amounts)?),
        "rawOutputs": sdp_intents_planner::json::hex(&result.outputs),
        "message": result.message,
        "display": result.display,
    }))
}

fn reference(body: &Value) -> Result<IntentReference, ServiceError> {
    let range = |key: &str| {
        let text = body.get(key).and_then(Value::as_str).ok_or_else(|| {
            ServiceError::invalid_request(format!("`{key}` is a range, such as `solana.org/token.balance@^1`"))
        })?;

        IdRange::parse(text).map_err(ServiceError::invalid_request)
    };

    Ok(IntentReference {
        interface: range("interface")?,
        implementation: range("implementation")?,
        allow_unapproved: body.get("allowUnapproved").and_then(Value::as_bool).unwrap_or(false),
    })
}

/// The service's simulator gives a fresh address the lamports. A simulation over RPC needs a funded
/// account that the caller names, and without one a program read fails.
fn funder(chain: &CachedRpc, body: &Value) -> Result<Option<Funder>, ServiceError> {
    let named = body.get("funder").and_then(Value::as_str);

    match (named, chain.simulates_in_process()) {
        (Some(text), _) => {
            let bytes = bs58::decode(text).into_vec().ok().and_then(|bytes| <[u8; 32]>::try_from(bytes).ok());
            let address = bytes.ok_or_else(|| ServiceError::invalid_request("`funder` is a base58 address"))?;

            Ok(Some(Funder::Account(Address(address))))
        }
        (None, true) => Ok(Some(Funder::Simulated(fresh_address()))),
        (None, false) => Ok(None),
    }
}

async fn run(chain: &CachedRpc, request: ReadRequest<'_>) -> Result<ReadResult, ServiceError> {
    let mut reader = Reader::new(request, fresh_address())?;
    let mut accounts = AccountMap::default();

    for _ in 0..MAX_READ_ROUNDS {
        match reader.next(&accounts)? {
            ReadStep::Fetch(addresses) => {
                let fetched = chain.accounts(&addresses, Freshness::Live).await?;
                accounts.insert_fetched(&addresses, fetched);
            }
            ReadStep::Simulate(simulation) => reader.simulated(chain.simulate(&simulation, &accounts).await?)?,
            ReadStep::Call(call) => reader.called(&call_endpoint(&call).await?)?,
            ReadStep::Done(result) => return Ok(*result),
        }
    }

    Err(ServiceError::refused("read", format!("the read needs more than {MAX_READ_ROUNDS} rounds")))
}

/// Calls a remote read's endpoint. The reader checks that each output is a value of its type.
async fn call_endpoint(call: &RemoteCall) -> Result<Map<String, Value>, ServiceError> {
    let failed = |error: reqwest::Error| {
        ServiceError::new(axum::http::StatusCode::BAD_GATEWAY, "remote", format!("the remote endpoint failed: {error}"))
    };
    let http = reqwest::Client::builder().timeout(remote::CALL_TIMEOUT).build().map_err(failed)?;
    let response = http.post(&call.url).json(&remote::read_request_body(call)).send().await.map_err(failed)?;
    let status = response.status().as_u16();
    let answer: Value = response.json().await.map_err(failed)?;

    Ok(remote::read_outputs(status, &answer)?)
}
