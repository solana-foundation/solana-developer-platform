use std::sync::Arc;

use axum::{
    extract::State,
    response::Response,
    routing::{get, post},
    Router,
};

use crate::{
    http::{blocking, Body, Operation},
    requests::{AssetRequest, ShieldRequest},
    Wallet,
};

pub(super) fn routes() -> Router<Arc<Wallet>> {
    Router::new().route("/ring", get(balances)).route("/ring/shield", post(shield)).route("/ring/asset", post(asset))
}

async fn balances(State(wallet): State<Arc<Wallet>>) -> Response {
    blocking(wallet, Operation::Balances).await
}

async fn shield(State(wallet): State<Arc<Wallet>>, Body(request): Body<ShieldRequest>) -> Response {
    blocking(wallet, Operation::Shield(request)).await
}

async fn asset(State(wallet): State<Arc<Wallet>>, Body(request): Body<AssetRequest>) -> Response {
    blocking(wallet, Operation::Asset(request)).await
}
