use crate::{
    error::ProviderError,
    provider::Provider,
    requests::{Body, Format},
};

use axum::{extract::State, Json};
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) async fn get(State(provider): State<Arc<Provider>>) -> Result<Json<Value>, ProviderError> {
    let format = provider.format()?;

    Ok(Json(
        json!({ "version": format.version.json(), "lookupTable": format.lookup_table.map(sdp_intents_client::rpc::base58) }),
    ))
}

pub(super) async fn set(
    State(provider): State<Arc<Provider>>,
    Body(request): Body<Format>,
) -> Result<Json<Value>, ProviderError> {
    provider.set_format(request)?;

    get(State(provider)).await
}
