//! The bounds of the service's state and work against a mock RPC: what a stream of requests from
//! one caller can make the service hold, call, or run at once.

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::get;
use axum::{extract::State, Json};
use serde_json::Value;
use solana_rpc_client::mock_sender::MocksMap;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use tower::ServiceExt as _;

use sdp_intents_chain::{CachedRpc, FollowFootprint, SimulateIn, DEFAULT_MAX_AGE};
use sdp_intents_client::remote::{EndpointPolicy, RemoteTransport};

use crate::listing::Listed;
use crate::{router, FoundWitnesses, Metrics, RegistryListing, Service, ServiceError};

/// A service over a mock RPC that answers every account as absent.
fn service() -> Arc<Service> {
    service_with(MocksMap::default())
}

/// A service over a mock RPC that answers `mocks` first.
pub(crate) fn service_with(mocks: MocksMap) -> Arc<Service> {
    let rpc = RpcClient::new_mock_with_mocks_map("succeeds", mocks);
    let chain = CachedRpc::with_client(rpc, "ws://unused", DEFAULT_MAX_AGE, SimulateIn::Rpc);

    Arc::new(Service {
        chain,
        allow_tamper: false,
        metrics: Metrics::default(),
        prover: None,
        private_bunker: None,
        bunker_relay: None,
        found_witnesses: FoundWitnesses::default(),
        registry: RegistryListing::default(),
        remote: RemoteTransport::new(EndpointPolicy::Public).unwrap(),
    })
}

async fn get_json(service: &Arc<Service>, uri: &str) -> (StatusCode, Value) {
    let request = Request::builder().uri(uri).body(Body::empty()).unwrap();
    let response = router(Arc::clone(service)).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();

    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// An id that names no index still answers 404, and leaves nothing that the service follows.
#[tokio::test]
async fn a_thousand_unknown_ids_add_no_subscription() {
    let service = service();

    for name in 0..1_000 {
        let (status, body) = get_json(&service, &format!("/v1/interfaces/acme.org/n{name}")).await;

        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"]["code"], "unknownInterface");
    }

    assert_eq!(service.chain.footprint().follows, FollowFootprint::default());
    assert!(service.chain.footprint().entries <= 1_000);
}

/// A list route reads the listing through the cache, and never lists the registry itself.
#[tokio::test]
async fn the_list_routes_make_no_program_account_call() {
    let service = service();

    let (status, body) = get_json(&service, "/v1/registry").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["error"]["code"], "registryLoading");
    assert_eq!(get_json(&service, "/health").await.0, StatusCode::SERVICE_UNAVAILABLE);

    service.registry.set(Listed::default());
    assert_eq!(get_json(&service, "/health").await.0, StatusCode::OK);
    for uri in ["/v1/registry", "/v1/organizations", "/v1/interfaces", "/v1/implementations", "/v1/circuits"] {
        assert_eq!(get_json(&service, uri).await.0, StatusCode::OK, "{uri}");
    }

    let metrics = router(Arc::clone(&service))
        .oneshot(Request::builder().uri("/metrics").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let metrics =
        String::from_utf8(axum::body::to_bytes(metrics.into_body(), 1 << 20).await.unwrap().to_vec()).unwrap();
    assert!(metrics.contains("route=\"registry\",outcome=\"registryLoading\""));
    assert!(metrics.contains("route=\"registry\",outcome=\"ok\""));

    assert_eq!(service.chain.calls().get_program_accounts, 0);
}

/// The circuit route serves nothing without `--ring-indexer`.
#[tokio::test]
async fn the_circuit_route_needs_the_private_bunker() {
    let (status, body) = get_json(&service(), "/v1/bunker/private/circuits/bunker-register/pk.bin").await;

    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"]["code"], "private_bunker");
}

/// Past its concurrency, the router answers `503` at once and does not queue the request.
#[tokio::test]
async fn the_router_sheds_a_request_past_its_concurrency() {
    let release = Arc::new(tokio::sync::Notify::new());
    let held = Arc::clone(&release);
    let routes = axum::Router::new().route(
        "/slow",
        get(move || {
            let held = Arc::clone(&held);

            async move { held.notified().await }
        }),
    );
    let limited = crate::with_limits(routes, 1, Duration::from_secs(60));
    let call = |router: axum::Router| async move {
        router.oneshot(Request::builder().uri("/slow").body(Body::empty()).unwrap()).await.unwrap().status()
    };

    let first = tokio::spawn(call(limited.clone()));
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }

    let second = call(limited.clone()).await;
    release.notify_waiters();

    assert_eq!(second, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(first.await.unwrap(), StatusCode::OK);
}

/// A request that runs past its time gets `504`.
#[tokio::test]
async fn the_router_times_a_request_out() {
    let routes = axum::Router::new().route("/slow", get(|| tokio::time::sleep(Duration::from_secs(60))));
    let limited = crate::with_limits(routes, 4, Duration::from_millis(20));
    let request = Request::builder().uri("/slow").body(Body::empty()).unwrap();

    assert_eq!(limited.oneshot(request).await.unwrap().status(), StatusCode::GATEWAY_TIMEOUT);
}

/// A request past its budget gets `422 rpcBudget`, and not `502`.
#[tokio::test]
async fn a_spent_budget_is_the_request_s_refusal() {
    let error = ServiceError::from(sdp_intents_chain::ChainError::BudgetExceeded { limit: 20 });

    assert_eq!((error.status, error.code), (StatusCode::UNPROCESSABLE_ENTITY, "rpcBudget"));
    let service = service();
    let endpoint = crate::http::middleware::Endpoint::local("/budget", "budget", get(budgeted_lookup));
    let routes = endpoint.install(axum::Router::new(), &service).with_state(Arc::clone(&service));
    let response = routes.oneshot(Request::builder().uri("/budget").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["error"]["code"], "rpcBudget");
    assert_eq!(service.chain.calls().get_multiple_accounts, 0);
}

async fn budgeted_lookup(State(service): crate::Shared) -> Result<Json<Value>, ServiceError> {
    service.chain.accounts(&[sdp_intents_spec::Address([9; 32])], sdp_intents_chain::Freshness::Live).await?;

    Ok(Json(serde_json::json!({})))
}
