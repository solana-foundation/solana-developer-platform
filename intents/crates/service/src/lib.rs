//! The SDP intents service: the planner and the verifier over a cached view of the chain, behind a
//! JSON API. Every document comes from the registry on the chain.
//!
//! | Route | Body | Returns |
//! | :-- | :-- | :-- |
//! | `GET /health` | | `ok` once the service has listed the registry, and `503 registryLoading` before |
//! | `GET /metrics` | | Request, RPC, and cache counters, in the Prometheus text format |
//! | `GET /v1/registry` | | Every organization, interface, and implementation, without documents |
//! | `GET /v1/organizations` | | Every organization |
//! | `GET /v1/interfaces`, `GET /v1/implementations`, `GET /v1/circuits` | | Every index of that kind |
//! | `GET /v1/{kind}/{organization}/{name}` | | One index: its head, versions, and authorities |
//! | `GET /v1/{kind}/{organization}/{name}/versions/{version}` | | One version, with its document as definition JSON |
//! | `GET /v1/interfaces/{organization}/{name}/implementations` | | The implementations of the interface |
//! | `POST /v1/interfaces/{organization}/{name}/versions/{version}/matches` | `{ inputs, payers, all }` | `implementationsFor` |
//! | `POST /v1/intents` | A plan request with an optional `wallet: { address, type }` and `execution` | `{ progress, steps, next, transactions, pendingUntil }`, and the RPC calls |
//! | `POST /v1/intents/continue` | `{ progress, signatures? }` | The same, for the next step (`DESIGN.md`, 4.19) |
//! | `POST /v1/prepare` | A plan request | The plan of a request of one step, and the RPC calls that it made |
//! | `POST /v1/verify` | `{ message, expected }` or `{ transaction, expected }`, of any version | What the message proves to its signer |
//! | `POST /v1/read` | `{ interface, implementation, inputs }` | The outputs of a read interface, and the RPC calls that it made |
//! | `POST /v1/landed` | `{ signature, plan }` | The landed outputs of each intent of the plan, or `notFoundYet` (`DESIGN.md`, 4.1) |
//! | `/v1/intents/prover/*` | The Privacy Rings prover's API | The answer of the service's prover (`--prover`) |
//! | `GET /v1/labels/{organization}/{name}` | | An organization's labels list, which suggests input values |
//! | `GET /v1/labels/book/{owner}` | | A user's book, whose labels the user's messages print (`DESIGN.md`, 4.5) |
//! | `GET /v1/bunker/{owner}` | | The owner's bunker, its vault, its book, and its nonce |
//! | `POST /v1/wallets` | `{ type: "bunker", owner, execution?, payers? }` | The wallet and its setup transaction or submission signature |
//! | `/v1/bunker/private/*` | A bunker owner's private spends | See [`private_bunker`] |
//!
//! The service holds no signing key. Relay execution asks the configured relay to sign and submits the transaction.
//! A shielded step answers `build`, and the caller's wallet builds the spend. With `--allow-tamper`, `start`, `continue`, and
//! `prepare` take `x-sdp-tamper: 1`, for the playground.
//!
//! Every request has bounds that no caller can raise (`DESIGN.md`, 4.4):
//!
//! - Each API route runs within an [`RpcBudget`] of its own, which `observed` requires.
//! - The router answers `503` past [`MAX_CONCURRENT_REQUESTS`], and `504` past [`REQUEST_TIMEOUT`].
//! - A request cannot add to the state that outlives it: only the start-up read holds the
//!   cache's [`sdp_intents_chain::Follower`], and the cache's own sets have fixed capacities.

mod amounts;
mod bunker;
mod describe;
mod error;
mod flows;
mod implementations;
mod intents;
pub mod kora;
mod labels;
mod landed;
pub mod listing;
mod metrics;
mod nested;
pub mod private_bunker;
mod proposals;
pub mod prover;
mod read;
mod registry;
mod resources;
mod shielded;
#[cfg(test)]
mod tests;
mod wallets;
pub mod warm;

use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::error_handling::HandleErrorLayer;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{BoxError, Json, Router};
use serde_json::Value;
use tower::ServiceBuilder;

use sdp_intents_chain::{CachedRpc, RpcBudget};
use sdp_intents_client::remote::RemoteTransport;
use sdp_intents_compiler::{parse_version, Id};
use sdp_intents_spec::wire::DocumentKind;

pub use crate::error::ServiceError;
pub use crate::listing::RegistryListing;
pub use crate::metrics::Metrics;
pub use crate::proposals::FoundWitnesses;
use crate::registry::IndexKey;

/// The API requests that the service runs at once. Past it, a request gets `503` at once.
pub const MAX_CONCURRENT_REQUESTS: usize = 64;

/// A request that has no answer by then gets `504`. A remote endpoint can take
/// `remote::CALL_TIMEOUT`, 45 seconds, and the plan around it needs more.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);

/// The RPC calls of one request of each route.
mod budgets {
    use sdp_intents_chain::RpcBudget;

    /// A plan, a flow's step, a verify, or `implementationsFor`, which plans each candidate.
    pub const PLAN: RpcBudget = RpcBudget::calls(200);
    /// A read interface's outputs.
    pub const READ: RpcBudget = RpcBudget::calls(60);
    /// One registry resource, a book, a bunker, or a landed transaction.
    pub const LOOKUP: RpcBudget = RpcBudget::calls(20);
    /// A route that reads only what the service holds.
    pub const NONE: RpcBudget = RpcBudget::calls(0);
}

pub struct Service {
    pub chain: CachedRpc,
    /// Whether `x-sdp-tamper: 1` changes a plan, which only the playground asks for.
    pub allow_tamper: bool,
    pub metrics: Metrics,
    /// The prover that `/v1/intents/prover` forwards to, when the service runs one.
    pub prover: Option<prover::Prover>,
    /// A bunker owner's private spends, when the service reads a Privacy Rings indexer.
    pub private_bunker: Option<private_bunker::PrivateBunker>,
    /// The optional local Kora proof of concept. This service never holds its fee-payer key.
    pub bunker_relay: Option<kora::KoraRelay>,
    pub found_witnesses: FoundWitnesses,
    /// The registry's organizations and indexes, which the start-up read lists.
    pub registry: RegistryListing,
    /// Every remote recipe's call goes through it.
    pub remote: RemoteTransport,
}

type Shared = State<Arc<Service>>;

/// `/health` and `/metrics` stay outside the API's limits, so that a full service still reports.
pub fn router(service: Arc<Service>) -> Router {
    let prover = Router::new().route(
        "/v1/intents/prover/{*path}",
        any(prover::forward).layer(axum::extract::DefaultBodyLimit::max(prover::BODY_LIMIT)),
    );

    Router::new()
        .route("/health", get(health))
        .route(
            "/metrics",
            get(|State(service): Shared| async move {
                service.metrics.render(service.chain.calls(), service.chain.footprint())
            }),
        )
        .merge(with_limits(api(), MAX_CONCURRENT_REQUESTS, REQUEST_TIMEOUT))
        .merge(prover)
        .with_state(service)
}

/// `routes` with one concurrency limit across all of them, which sheds a request past it, and a
/// timeout for each request.
fn with_limits<S: Clone + Send + Sync + 'static>(
    routes: Router<S>,
    concurrency: usize,
    timeout: Duration,
) -> Router<S> {
    let limits = ServiceBuilder::new()
        .layer(HandleErrorLayer::new(refused_by_limits))
        .load_shed()
        .layer(tower::limit::GlobalConcurrencyLimitLayer::new(concurrency))
        .timeout(timeout);

    routes.layer(limits)
}

/// A list route needs the registry listing, so the service is ready once it has one.
async fn health(State(service): Shared) -> Response {
    match service.registry.get() {
        Ok(_) => "ok".into_response(),
        Err(error) => error.into_response(),
    }
}

/// What a limit layer answers in place of the route.
async fn refused_by_limits(error: BoxError) -> Response {
    let refused = match error.is::<tower::timeout::error::Elapsed>() {
        true => ServiceError::new(StatusCode::GATEWAY_TIMEOUT, "timeout", "the request ran past its time"),
        false => ServiceError::new(StatusCode::SERVICE_UNAVAILABLE, "busy", "the service runs its most requests"),
    };

    refused.into_response()
}

fn api() -> Router<Arc<Service>> {
    Router::new()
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
        .route("/v1/labels/book/{owner}", get(labels_book))
        .route("/v1/labels/{organization}/{name}", get(labels_list))
        .route("/v1/bunker/{owner}", get(bunker_of))
        .route("/v1/wallets", post(create_wallet))
        .route("/v1/bunker/relay", post(kora::send))
        .route("/v1/bunker/private/{owner}", get(private_of))
        .route("/v1/bunker/private/notes", post(private_notes))
        .route("/v1/bunker/private/register", post(private_register))
        .route("/v1/bunker/private/prepare", post(private_prepare))
        .route("/v1/bunker/private/transaction", post(private_transaction))
        .route("/v1/bunker/private/circuits/{circuit}/{file}", get(private_circuit_file))
}

async fn registry(State(service): Shared) -> Response {
    observed(&service, "registry", budgets::LOOKUP, resources::registry(&service.chain, &service.registry)).await
}

async fn organizations(State(service): Shared) -> Response {
    observed(&service, "organizations", budgets::LOOKUP, resources::organizations(&service.chain, &service.registry))
        .await
}

async fn interfaces(State(service): Shared) -> Response {
    let list = resources::kind_list(&service.chain, &service.registry, DocumentKind::Interface);

    observed(&service, "interfaces", budgets::LOOKUP, list).await
}

async fn implementations(State(service): Shared) -> Response {
    let list = resources::kind_list(&service.chain, &service.registry, DocumentKind::Implementation);

    observed(&service, "implementations", budgets::LOOKUP, list).await
}

async fn circuits(State(service): Shared) -> Response {
    let list = resources::kind_list(&service.chain, &service.registry, DocumentKind::Circuit);

    observed(&service, "circuits", budgets::LOOKUP, list).await
}

async fn circuit(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async { resources::index(&service.chain, IndexKey::circuit(&path_id(&path)?)).await };

    observed(&service, "circuit", budgets::LOOKUP, read).await
}

async fn circuit_version(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read =
        async { resources::version(&service.chain, IndexKey::circuit(&path_id(&path)?), path_version(&path)?).await };

    observed(&service, "circuitVersion", budgets::LOOKUP, read).await
}

async fn interface(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async { resources::index(&service.chain, IndexKey::interface(&path_id(&path)?)).await };

    observed(&service, "interface", budgets::LOOKUP, read).await
}

async fn implementation(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async { resources::index(&service.chain, IndexKey::implementation(&path_id(&path)?)).await };

    observed(&service, "implementation", budgets::LOOKUP, read).await
}

async fn interface_version(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read =
        async { resources::version(&service.chain, IndexKey::interface(&path_id(&path)?), path_version(&path)?).await };

    observed(&service, "interfaceVersion", budgets::LOOKUP, read).await
}

async fn implementation_version(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async {
        resources::version(&service.chain, IndexKey::implementation(&path_id(&path)?), path_version(&path)?).await
    };

    observed(&service, "implementationVersion", budgets::LOOKUP, read).await
}

async fn implementations_of(State(service): Shared, Path(path): Path<HashMap<String, String>>) -> Response {
    let read = async { resources::implementations_of(&service.chain, &service.registry, &path_id(&path)?).await };

    observed(&service, "implementationsOf", budgets::LOOKUP, read).await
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

        implementations::implementations_for(&service.chain, &service.registry, &body).await
    };

    observed(&service, "matches", budgets::PLAN, read).await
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

    observed_with_calls(&service, "prepare", budgets::PLAN, flows::prepare(&service, &body, tamper)).await
}

async fn start(State(service): Shared, headers: HeaderMap, body: String) -> Response {
    let tamper = service.allow_tamper && headers.get("x-sdp-tamper").is_some_and(|value| value == "1");

    observed_with_calls(&service, "start", budgets::PLAN, intents::start(&service, &body, tamper)).await
}

async fn resume(State(service): Shared, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    let tamper = service.allow_tamper && headers.get("x-sdp-tamper").is_some_and(|value| value == "1");

    observed_with_calls(&service, "continue", budgets::PLAN, intents::resume(&service, &body, tamper)).await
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

async fn labels_list(State(service): Shared, Path((organization, name)): Path<(String, String)>) -> Response {
    observed(&service, "labels", budgets::LOOKUP, labels::list(&service, &organization, &name)).await
}

async fn labels_book(State(service): Shared, Path(owner): Path<String>) -> Response {
    observed(&service, "labels", budgets::LOOKUP, labels::book(&service, &owner)).await
}

async fn bunker_of(State(service): Shared, Path(owner): Path<String>) -> Response {
    observed(&service, "bunker", budgets::LOOKUP, bunker::of(&service, &owner)).await
}

async fn create_wallet(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "create_wallet", budgets::PLAN, wallets::create(&service, &body)).await
}

async fn private_of(State(service): Shared, Path(owner): Path<String>) -> Response {
    observed(&service, "private_bunker", budgets::NONE, private_bunker::of(&owner)).await
}

async fn private_notes(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "private_notes", budgets::NONE, private_bunker::notes(&service, &body)).await
}

async fn private_register(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "private_register", budgets::NONE, private_bunker::register(&service, &body)).await
}

async fn private_prepare(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "private_prepare", budgets::NONE, private_bunker::prepare(&service, &body)).await
}

async fn private_transaction(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "private_transaction", budgets::LOOKUP, private_bunker::transaction(&service, &body)).await
}

async fn private_circuit_file(State(service): Shared, Path((circuit, file)): Path<(String, String)>) -> Response {
    private_bunker::circuit_file(&service, &circuit, &file).await
}

async fn read(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed_with_calls(&service, "read", budgets::READ, read::read(&service, &body)).await
}

async fn landed(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed_with_calls(&service, "landed", budgets::LOOKUP, landed::landed_route(&service, &body)).await
}

async fn verify(State(service): Shared, Json(body): Json<Value>) -> Response {
    observed(&service, "verify", budgets::PLAN, flows::verify(&service, &body)).await
}

/// Runs one route within `budget`, and counts it by its outcome.
async fn observed(
    service: &Service,
    route: &'static str,
    budget: RpcBudget,
    run: impl Future<Output = Result<Value, ServiceError>>,
) -> Response {
    let started = Instant::now();
    let result = sdp_intents_chain::counted(budget, run).await.output;

    respond(service, route, started, result)
}

/// [`observed`], with the RPC calls that the route made in its answer.
async fn observed_with_calls(
    service: &Service,
    route: &'static str,
    budget: RpcBudget,
    run: impl Future<Output = Result<Value, ServiceError>>,
) -> Response {
    let started = Instant::now();
    let result = with_calls(sdp_intents_chain::counted(budget, run).await);

    respond(service, route, started, result)
}

fn respond(service: &Service, route: &'static str, started: Instant, result: Result<Value, ServiceError>) -> Response {
    let outcome = result.as_ref().map_or_else(|error| error.code, |_| "ok");
    service.metrics.observe(route, outcome, started.elapsed());

    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => error.into_response(),
    }
}
