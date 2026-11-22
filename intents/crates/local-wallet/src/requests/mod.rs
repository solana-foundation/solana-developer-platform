pub(crate) mod build;
mod send;

pub(crate) use build::BuildRequest;
pub(crate) use send::SendRequest;

use std::num::NonZeroU64;

use sdp_intents_spec::Address;
use serde::{de::DeserializeOwned, Deserialize, Deserializer};

use crate::WalletError;

#[derive(Deserialize)]
pub(crate) struct ShieldRequest {
    #[serde(deserialize_with = "address")]
    pub address: Address,
    pub lamports: NonZeroU64,
}

#[derive(Deserialize)]
pub(crate) struct AssetRequest {
    #[serde(deserialize_with = "address")]
    pub payer: Address,
    #[serde(deserialize_with = "address")]
    pub mint: Address,
}

pub(crate) fn parse<T: DeserializeOwned>(body: &serde_json::Value) -> Result<T, WalletError> {
    serde_json::from_value(body.clone()).map_err(|error| WalletError::invalid_request(error.to_string()))
}

fn address<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Address, D::Error> {
    let text = String::deserialize(deserializer)?;

    sdp_intents_client::json::from_base58(&text).ok_or_else(|| serde::de::Error::custom("expected a base58 address"))
}

fn amount<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    String::deserialize(deserializer)?.parse().map_err(serde::de::Error::custom)
}

fn hex<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
    let text = String::deserialize(deserializer)?;

    let (pairs, remainder) = text.as_bytes().as_chunks::<2>();

    if !remainder.is_empty() {
        return Err(serde::de::Error::custom("expected hexadecimal bytes"));
    }

    pairs
        .iter()
        .map(|pair| {
            let pair = core::str::from_utf8(pair).map_err(serde::de::Error::custom)?;

            u8::from_str_radix(pair, 16).map_err(serde::de::Error::custom)
        })
        .collect()
}
