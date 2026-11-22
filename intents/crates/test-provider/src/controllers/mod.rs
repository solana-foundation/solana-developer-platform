mod deposits;
mod format;

use crate::provider::Provider;
use axum::{
    routing::{get, post},
    Router,
};

use std::sync::Arc;

pub(crate) fn router(provider: Arc<Provider>) -> Router {
    Router::new()
        .route("/deposit", post(deposits::deposit))
        .route("/format", get(format::get).post(format::set))
        .with_state(provider)
}
