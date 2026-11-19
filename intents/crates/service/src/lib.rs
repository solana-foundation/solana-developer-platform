//! The SDP intents service: the planner and the verifier over a cached view of the chain, behind a
//! JSON API. Every document comes from the registry on the chain.
//!
//! | Route | Body | Returns |
//! | :-- | :-- | :-- |
//! | `GET /health` | | `ok` |
//! | `GET /metrics` | | Request, RPC, and cache counters, in the Prometheus text format |
//! | `GET /v1/registry` | | Every organization, interface, and implementation, without documents |
//! | `GET /v1/organizations` | | Every organization |
//! | `GET /v1/interfaces`, `GET /v1/implementations`, `GET /v1/circuits` | | Every index of that kind |
//! | `GET /v1/{kind}/{organization}/{name}` | | One index: its head, versions, and authorities |
//! | `GET /v1/{kind}/{organization}/{name}/versions/{version}` | | One version, with its document as definition JSON |
//! | `GET /v1/interfaces/{organization}/{name}/implementations` | | The implementations of the interface |
//! | `POST /v1/interfaces/{organization}/{name}/versions/{version}/matches` | `{ inputs, payers, all }` | `implementationsFor` |
//! | `POST /v1/intents` | A plan request (`DESIGN.md`, 4.1), with `signer: { bunker }` for a bunker (4.7) | `{ progress, steps, next, pendingUntil }`, and the RPC calls |
//! | `POST /v1/intents/continue` | `{ progress, signatures? }` | The same, for the next step (`DESIGN.md`, 4.19) |
//! | `POST /v1/prepare` | A plan request | The plan of a request of one step, and the RPC calls that it made |
//! | `POST /v1/verify` | `{ message, expected }` or `{ transaction, expected }`, of any version | What the message proves to its signer |
//! | `POST /v1/read` | `{ interface, implementation, inputs }` | The outputs of a read interface, and the RPC calls that it made |
//! | `POST /v1/landed` | `{ signature, plan }` | The landed outputs of each intent of the plan, or `notFoundYet` (`DESIGN.md`, 4.1) |
//! | `/v1/intents/prover/*` | The Privacy Rings prover's API | The answer of the service's prover (`--prover`) |
//! | `GET /v1/bunker/{owner}` | | The owner's bunker, its vault, and its nonce |
//! | `/v1/bunker/private/*` | A bunker owner's private spends | See [`private_bunker`] |
//!
//! The service holds no key, sends nothing, and calls no key holder. A shielded step answers
//! `build`, and the caller's wallet builds the spend. With `--allow-tamper`, `start`, `continue`, and
//! `prepare` take `x-sdp-tamper: 1`, for the playground.

mod amounts;
mod bunker;
mod describe;
mod error;
mod flows;
mod implementations;
mod intents;
mod landed;
mod metrics;
mod nested;
pub mod private_bunker;
mod proposals;
pub mod prover;
mod read;
mod registry;
mod resources;
mod shielded;
pub mod warm;

use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::time::Instant;

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use serde_json::Value;

use sdp_intents_chain::CachedRpc;
use sdp_intents_compiler::{parse_version, Id};
use sdp_intents_spec::wire::DocumentKind;

pub use crate::error::ServiceError;
pub use crate::metrics::Metrics;
pub use crate::proposals::FoundWitnesses;
use crate::registry::IndexKey;

pub struct Service {
    pub chain: CachedRpc,
    /// Whether `x-sdp-tamper: 1` changes a plan, which only the playground asks for.
    pub allow_tamper: bool,
    pub metrics: Metrics,
    /// The prover that `/v1/intents/prover` forwards to, when the service runs one.
    pub prover: Option<prover::Prover>,
    /// A bunker owner's private spends, when the service reads a Privacy Rings indexer.
    pub private_bunker: Option<private_bunker::PrivateBunker>,
    pub found_witnesses: FoundWitnesses,
}

type Shared = State<Arc<Service>>;

pub fn router(service: Arc<Service>) -> Router {
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/metrics", get(|State(service): Shared| async move { service.metrics.render(service.chain.calls()) }))
        .route("/v1/registry", get(registry))
        .route("/v1/organizations", get(organizations))
        .route("/v1/interfaces", get(interfaces))
        .route("/v1/interfaces/{organization}/{name}", get(interface))
        .route("/v1/interfaces/{organization}/{name}/versions/{version}", get(interface_version))
        .route("/v1/interfaces/{organization}/{name}/versions/{version}/matches", post(matches))
        .route("/v1/interfaces/{organization}/{name}/implementations", get(implementations_of))
        .route("/v1/implementations", get(implementations))
        .route("/v1/circuits", get(circuits))
        .route("/v1/circuits/{organization}/{name}", get(circuit))
        .route("/v1/circuits/{organization}/{name}/versions/{version}", get(circuit_version))
        .route("/v1/implementations/{organization}/{name}", get(implementation))
        .route("/v1/implementations/{organization}/{name}/versions/{version}", get(implementation_version))
        .route("/v1/prepare", post(prepare))
        .route("/v1/intents", post(start))
        .route("/v1/intents/continue", post(resume))
        .route("/v1/verify", post(verify))
        .route("/v1/read", post(read))
        .route("/v1/landed", post(landed))
        .route("/v1/bunker/{owner}", get(bunker_of))
        .route("/v1/bunker/private/{owner}", get(private_of))
        .route("/v1/bunker/private/notes", post(private_notes))
        .route("/v1/bunker/private/register", post(private_register))
        .route("/v1/bunker/private/prepare", post(private_prepare))
        .route("/v1/bunker/private/transaction", post(private_transaction))
        .route("/v1/bunker/private/circuits/{circuit}/{file}", get(private_circuit_file))
        .route(
            "/v1/intents/prover/{*path}",
            any(prover::forward).layer(axum::extract::DefaultBodyLimit::max(prover::BODY_LIMIT)),
        )
        .with_state(service)
}

async fn registry(State(service): Shared) -> Response {
    observed(&service, "registry", resources::registry(&service.chain)).await
}

async fn organizations(State(service): Shared) -> Response {
    observed(&service, "organizations", resources::organizations(&service.chain)).await
}

async fn interfaces(State(service): Shared) -> Response {
    observed(&service, "interfaces", resources::kind_list(&service.chain, DocumentKind::Interface)).await
}

async fn implementations(State(service): Shared) -> Response {
    observed(&service, "implementations", resources::kind_list(&service.chain, DocumentKind::Implementation)).await
}

async fn circuits(State(service): Shared) -> Response {
    observed(&service, "circuits", resources::kind_list(&service.chain, DocumentKind::Circuit)).await
}

async fn circuit(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async { resources::index(&service.chain, IndexKey::circuit(&path_id(&path)?)).await };

    observed(&service, "circuit", read).await
}

async fn circuit_version(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read =
        async { resources::version(&service.chain, IndexKey::circuit(&path_id(&path)?), path_version(&path)?).await };

    observed(&service, "circuitVersion", read).await
}

async fn interface(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async { resources::index(&service.chain, IndexKey::interface(&path_id(&path)?)).await };

    observed(&service, "interface", read).await
}

async fn implementation(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async { resources::index(&service.chain, IndexKey::implementation(&path_id(&path)?)).await };

    observed(&service, "implementation", read).await
}

async fn interface_version(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read =
        async { resources::version(&service.chain, IndexKey::interface(&path_id(&path)?), path_version(&path)?).await };

    observed(&service, "interfaceVersion", read).await
}

async fn implementation_version(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async {
        resources::version(&service.chain, IndexKey::implementation(&path_id(&path)?), path_version(&path)?).await
    };

    observed(&service, "implementationVersion", read).await
}

async fn implementations_of(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async { resources::implementations_of(&service.chain, &path_id(&path)?).await };

    observed(&service, "implementationsOf", read).await
}

/// The interface version comes from the path, as an exact range of the body's `interface`.
async fn matches(
    State(service): Shared,
    Path(path): Path<HashMap<String, String>>,
    Json(mut body): Json<Value>,
) -> Response {
    let read = async {
        let interface = format!("{}@{}", path_id(&path)?, path_text(&path, "version")?);
        body.as_object_mut()
            .ok_or_else(|| ServiceError::invalid_request("the body is a JSON object"))?
            .insert("interface".to_owned(), Value::String(interface));

        implementations::implementations_for(&service.chain, &body).await
    };

    observed(&service, "matches", read).await
}

fn path_text<'p>(path: &'p HashMap<String, String>, key: &str) -> Result<&'p str, ServiceError> {
    path.get(key).map(String::as_str).ok_or_else(|| ServiceError::invalid_request(format!("the path has no {key}")))
}

fn path_id(path: &HashMap<String, String>) -> Result<Id, ServiceError> {
    let id = format!("{}/{}", path_text(path, "organization")?, path_text(path, "name")?);

    Id::parse(&id).map_err(ServiceError::invalid_request)
}

fn path_version(path: &HashMap<String, String>) -> Result<sdp_intents_spec::wire::SemverV1, ServiceError> {
    parse_version(path_text(path, "version")?).map_err(ServiceError::invalid_request)
}

/// `x-sdp-tamper: 1` asks for a transaction that `verify_intent` refuses. Only a service started with
/// `--allow-tamper` honors it, because only the playground needs it.
async fn prepare(State(service): Shared, headers: HeaderMap, body: String) -> Response {
    let tamper = service.allow_tamper && headers.get("x-sdp-tamper").is_some_and(|value| value == "1");
    let counted = sdp_intents_chain::counted(flows::prepare(&service, &body, tamper)).await;
    let prepared = counted.output.map(|mut plan| {
        if let Some(plan) = plan.as_object_mut() {
            plan.insert("rpcCalls".to_owned(), flows::calls_json(counted.calls));
        }

        plan
    });

    observed(&service, "prepare", async { prepared }).await
}

async fn start(State(service): Shared, headers: HeaderMap, body: String) -> Response {
    let tamper = service.allow_tamper && headers.get("x-sdp-tamper").is_some_and(|value| value == "1");
    let counted = sdp_intents_chain::counted(intents::start(&service, &body, tamper)).await;

    observed(&service, "start", async { with_calls(counted) }).await
}

async fn resume(State(service): Shared, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    let tamper = service.allow_tamper && headers.get("x-sdp-tamper").is_some_and(|value| value == "1");
    let counted = sdp_intents_chain::counted(intents::resume(&service, &body, tamper)).await;

    observed(&service, "continue", async { with_calls(counted) }).await
}

/// The answer, with the RPC calls that it made. `progress` stays the last field.
fn with_calls(counted: sdp_intents_chain::Counted<Result<Value, ServiceError>>) -> Result<Value, ServiceError> {
    counted.output.map(|mut answer| {
        if let Some(object) = answer.as_object_mut() {
            object.insert("rpcCalls".to_owned(), flows::calls_json(counted.calls));

            if let Some(progress) = object.shift_remove("progress") {
                object.insert("progress".to_owned(), progress);
            }
        }

        answer
    })
}

async fn bunker_of(State(service): Shared, Path(owner): Path<String>) -> Response {
    observed(&service, "bunker", bunker::of(&service, &owner)).await
}

async fn private_of(State(service): Shared, Path(owner): Path<String>) -> Response {
    observed(&service, "private_bunker", private_bunker::of(&owner)).await
}

async fn private_notes(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "private_notes", private_bunker::notes(&service, &body)).await
}

async fn private_register(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "private_register", private_bunker::register(&service, &body)).await
}

async fn private_prepare(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "private_prepare", private_bunker::prepare(&service, &body)).await
}

async fn private_transaction(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "private_transaction", private_bunker::transaction(&service, &body)).await
}

async fn private_circuit_file(Path((circuit, file)): Path<(String, String)>) -> Response {
    private_bunker::circuit_file(&circuit, &file).await
}

async fn read(State(service): Shared, Json(body): Json<Value>) -> Response {
    let counted = sdp_intents_chain::counted(read::read(&service, &body)).await;

    observed(&service, "read", async { with_calls(counted) }).await
}

async fn landed(State(service): Shared, Json(body): Json<Value>) -> Response {
    let counted = sdp_intents_chain::counted(landed::landed_route(&service, &body)).await;

    observed(&service, "landed", async { with_calls(counted) }).await
}

async fn verify(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "verify", flows::verify(&service, &body)).await
}

/// Runs one route, and counts it by its outcome.
async fn observed(
    service: &Service,
    route: &'static str,
    run: impl Future<Output = Result<Value, ServiceError>>,
) -> Response {
    let started = Instant::now();
    let result = run.await;
    let outcome = result.as_ref().map_or_else(|error| error.code, |_| "ok");
    service.metrics.observe(route, outcome, started.elapsed());

    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => error.into_response(),
    }
}
