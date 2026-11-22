use std::sync::Arc;

use axum::{
    extract::{FromRequest, Request},
    response::{IntoResponse, Response},
    Json,
};

use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::{
    requests::{AssetRequest, BuildRequest, SendRequest, ShieldRequest},
    Wallet, WalletError,
};

pub(crate) enum Operation {
    Send(SendRequest),
    Build(BuildRequest),
    Balances,
    Shield(ShieldRequest),
    Asset(AssetRequest),
}

impl Operation {
    fn run(self, wallet: &Wallet) -> Result<Value, WalletError> {
        match self {
            Self::Send(request) => wallet.send_request(request),
            Self::Build(request) => wallet.build_request(request),
            Self::Balances => wallet.balances(),
            Self::Shield(request) => wallet.shield_request(request),
            Self::Asset(request) => wallet.asset_request(request),
        }
    }
}

pub(crate) async fn blocking(wallet: Arc<Wallet>, operation: Operation) -> Response {
    match tokio::task::spawn_blocking(move || operation.run(&wallet)).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(error)) => error.into_response(),
        Err(error) => WalletError::failed("wallet", error.to_string()).into_response(),
    }
}

pub(crate) struct Body<T>(pub T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequest<S> for Body<T> {
    type Rejection = WalletError;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        let Json(body) = Json::<T>::from_request(request, state)
            .await
            .map_err(|error| WalletError::invalid_request(error.body_text()))?;

        Ok(Self(body))
    }
}
