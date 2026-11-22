use crate::{
    error::ProviderError,
    provider::Provider,
    requests::{Body, DepositRequest},
};

use axum::{extract::State, Json};
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) async fn deposit(
    State(provider): State<Arc<Provider>>,
    Body(request): Body<DepositRequest>,
) -> Result<Json<Value>, ProviderError> {
    let transaction = provider.deposit(&request).await?;

    Ok(Json(json!({ "kind": "transaction", "transaction": sdp_intents_client::json::base64(&transaction) })))
}
