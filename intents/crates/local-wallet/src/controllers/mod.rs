mod ring;
mod transactions;

use std::sync::Arc;

use axum::{extract::State, routing::get, Json, Router};
use serde_json::Value;

use crate::Wallet;

pub fn router(wallet: Arc<Wallet>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/wallets", get(wallets))
        .merge(transactions::routes())
        .merge(ring::routes())
        .layer(axum::middleware::from_fn(crate::loopback::refuse_foreign_host))
        .with_state(wallet)
}

async fn health() -> &'static str {
    "ok"
}

async fn wallets(State(wallet): State<Arc<Wallet>>) -> Json<Value> {
    Json(wallet.keys.json())
}
