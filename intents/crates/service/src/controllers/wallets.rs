use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json,
};
use serde_json::{json, Value};

use crate::http::{middleware::Endpoint, Body};
use crate::requests::wallets::{CreateWallet, RelayRequest, SettingsRequest};
use crate::{bunker, kora, wallets, ServiceError, Shared};

type Answer = Result<Json<Value>, ServiceError>;

pub(super) fn routes() -> Vec<Endpoint> {
    vec![
        Endpoint::lookup("/v1/bunker/{owner}", "bunker", get(bunker_of)),
        Endpoint::plan("/v1/wallets", "create_wallet", post(create)),
        Endpoint::plan("/v1/wallets/{address}/settings", "wallet_settings", post(settings)),
        Endpoint::lookup("/v1/bunker/relay", "bunker_relay", post(relay)),
    ]
}

async fn bunker_of(State(service): Shared, Path(owner): Path<String>) -> Answer {
    bunker::of(&service, &owner).await.map(Json)
}

async fn create(State(service): Shared, Body(body): Body<CreateWallet>) -> Answer {
    wallets::create(&service, body).await.map(Json)
}

async fn settings(State(service): Shared, Path(address): Path<String>, Body(body): Body<SettingsRequest>) -> Answer {
    wallets::settings::handle(&service, &address, body).await.map(Json)
}

async fn relay(State(service): Shared, Body(body): Body<RelayRequest>) -> Answer {
    let signature = kora::submit(&service, &body.message_bytes).await?;

    Ok(Json(json!({ "signature": signature })))
}
