use base64::Engine as _;
use sdp_intents_planner::ProviderSignature;
use sdp_intents_spec::Address;
use serde::{Deserialize, Deserializer};

#[derive(Deserialize)]
pub(crate) struct SendRequest {
    #[serde(deserialize_with = "message")]
    pub message: Vec<u8>,
    #[serde(default)]
    pub unverified: Vec<usize>,
    #[serde(default, deserialize_with = "intents")]
    pub intents: Vec<Vec<u8>>,
    #[serde(default, deserialize_with = "presigned")]
    pub presigned: Vec<ProviderSignature>,
    #[serde(default, deserialize_with = "labels")]
    pub labels: Option<Address>,
}

#[derive(Deserialize)]
struct Presigned {
    #[serde(deserialize_with = "super::address")]
    address: Address,
    signature: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum KnownIntent {
    Base64(String),
    Planned { intent: String },
}

fn message<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
    decode(&String::deserialize(deserializer)?)
}

fn decode<E: serde::de::Error>(text: &str) -> Result<Vec<u8>, E> {
    base64::engine::general_purpose::STANDARD.decode(text).map_err(E::custom)
}

fn intents<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<Vec<u8>>, D::Error> {
    Vec::<KnownIntent>::deserialize(deserializer)?
        .into_iter()
        .map(|intent| match intent {
            KnownIntent::Base64(text) | KnownIntent::Planned { intent: text } => decode(&text),
        })
        .collect()
}

fn presigned<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<ProviderSignature>, D::Error> {
    Vec::<Presigned>::deserialize(deserializer)?
        .into_iter()
        .map(|entry| {
            let mut signature = [0; 64];
            let written = bs58::decode(entry.signature).onto(&mut signature).map_err(serde::de::Error::custom)?;

            if written != signature.len() {
                return Err(serde::de::Error::custom("expected a 64-byte signature"));
            }

            Ok(ProviderSignature { signer: entry.address, signature })
        })
        .collect()
}

fn labels<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Address>, D::Error> {
    Option::<String>::deserialize(deserializer)?
        .map(|text| {
            sdp_intents_client::json::from_base58(&text)
                .ok_or_else(|| serde::de::Error::custom("expected a base58 label book"))
        })
        .transpose()
}
