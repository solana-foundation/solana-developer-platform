mod context;
mod json;
pub(crate) mod middleware;

pub(crate) use context::Body;
pub(crate) use context::RequestContext;
pub(crate) use json::RpcJson;
pub(crate) use middleware::ErrorCode;

use crate::{controllers, prover, Service, ServiceError, Shared};
use axum::{
    error_handling::HandleErrorLayer,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{any, get},
    BoxError, Router,
};
use std::{sync::Arc, time::Duration};
use tower::ServiceBuilder;

/// The API requests that the service runs at once. Past it, a request gets `503` at once.
pub const MAX_CONCURRENT_REQUESTS: usize = 64;

/// A request that has no answer by then gets `504`. A remote endpoint can take
/// `remote::CALL_TIMEOUT`, 45 seconds, and the plan around it needs more.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);

pub fn router(service: Arc<Service>) -> Router {
    let api =
        controllers::routes().into_iter().fold(Router::new(), |router, endpoint| endpoint.install(router, &service));
    let prover = Router::new().route(
        "/v1/intents/prover/{*path}",
        any(prover::forward).layer(axum::extract::DefaultBodyLimit::max(prover::BODY_LIMIT)),
    );

    Router::new()
        .route("/health", get(health))
        .route("/metrics", get(metrics))
        .merge(with_limits(api, MAX_CONCURRENT_REQUESTS, REQUEST_TIMEOUT))
        .merge(prover)
        .with_state(service)
}

async fn health(State(service): Shared) -> Response {
    match service.registry.get() {
        Ok(_) => "ok".into_response(),
        Err(error) => error.into_response(),
    }
}

async fn metrics(State(service): Shared) -> String {
    service.metrics.render(service.chain.calls(), service.chain.footprint())
}

/// `routes` with one concurrency limit across all of them, which sheds a request past it, and a
/// timeout for each request.
pub(crate) fn with_limits<S: Clone + Send + Sync + 'static>(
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

/// What a limit layer answers in place of the route.
async fn refused_by_limits(error: BoxError) -> Response {
    let refused = match error.is::<tower::timeout::error::Elapsed>() {
        true => ServiceError::new(StatusCode::GATEWAY_TIMEOUT, "timeout", "the request ran past its time"),
        false => ServiceError::new(StatusCode::SERVICE_UNAVAILABLE, "busy", "the service runs its most requests"),
    };

    refused.into_response()
}
