use axum::{
    extract::{FromRequest, Request},
    Json,
};

use sdp_intents_client::message::MessageVersion;
use sdp_intents_spec::Address;
use serde::{de::DeserializeOwned, Deserialize, Deserializer};

use crate::error::ProviderError;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DepositRequest {
    pub inputs: DepositInputs,
    pub payers: Payers,
    #[serde(deserialize_with = "amount")]
    pub priority_fee_lamports: u64,
}

#[derive(Deserialize)]
pub(crate) struct DepositInputs {
    #[serde(deserialize_with = "address")]
    pub owner: Address,
    #[serde(deserialize_with = "address")]
    pub asset: Address,
    #[serde(deserialize_with = "amount")]
    pub amount: u64,
}

#[derive(Deserialize)]
pub(crate) struct Payers {
    #[serde(deserialize_with = "address")]
    pub fee: Address,
    #[serde(deserialize_with = "address")]
    pub rent: Address,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Format {
    #[serde(deserialize_with = "version")]
    pub version: MessageVersion,
    #[serde(default, deserialize_with = "optional_address")]
    pub lookup_table: Option<Address>,
}

fn address<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Address, D::Error> {
    let text = String::deserialize(deserializer)?;

    sdp_intents_client::json::from_base58(&text).ok_or_else(|| serde::de::Error::custom("expected a base58 address"))
}

fn optional_address<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Address>, D::Error> {
    Option::<String>::deserialize(deserializer)?
        .map(|text| {
            sdp_intents_client::json::from_base58(&text)
                .ok_or_else(|| serde::de::Error::custom("expected a base58 lookup table"))
        })
        .transpose()
}

fn amount<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    String::deserialize(deserializer)?.parse().map_err(serde::de::Error::custom)
}

fn version<'de, D: Deserializer<'de>>(deserializer: D) -> Result<MessageVersion, D::Error> {
    let text = String::deserialize(deserializer)?;

    MessageVersion::parse(&text).ok_or_else(|| serde::de::Error::custom("expected legacy, 0, or 1"))
}

pub(crate) struct Body<T>(pub T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequest<S> for Body<T> {
    type Rejection = ProviderError;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        let Json(body) = Json::<T>::from_request(request, state)
            .await
            .map_err(|error| ProviderError::invalid_request(error.body_text()))?;

        Ok(Self(body))
    }
}
