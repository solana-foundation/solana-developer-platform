use sdp_intents_client::bunker::{self, MessageAge, MessageWindow, Settings};
use sdp_intents_client::json::base64;
use sdp_intents_client::message::{MessageVersion, WireMessage};
use serde_json::{json, Value};

use super::{bunker::identity, Execution};
use crate::requests::wallets::{SettingsAuthorization, SettingsRequest};
use crate::{Service, ServiceError};

pub(crate) async fn handle(service: &Service, vault: &str, body: SettingsRequest) -> Result<Value, ServiceError> {
    let identity = identity(service, vault).await?;
    let now = crate::bunker::now(service).await?;
    let (authorization, signature) = match body {
        SettingsRequest::Prepare { max_message_age_seconds, execution, payers } => {
            let issued_at = now;
            let duration = identity.maximum.seconds().min(MessageAge::DEFAULT.seconds());
            let expires_at = issued_at.checked_add(u64::from(duration)).ok_or_else(|| invalid("invalid expiry"))?;

            (
                SettingsAuthorization {
                    max_message_age_seconds,
                    issued_at,
                    expires_at,
                    nonce: identity.nonce.to_string(),
                    execution,
                    payers,
                },
                None,
            )
        }
        SettingsRequest::Submit { authorization, signature } => (authorization, Some(signature)),
    };

    if authorization.nonce != identity.nonce.to_string() {
        return Err(invalid("the wallet nonce changed; prepare the settings change again"));
    }

    let window = MessageWindow::new(authorization.issued_at, authorization.expires_at, now, identity.maximum)
        .map_err(|_| invalid("the settings authorization is outside the wallet's message lifetime"))?;
    let maximum = MessageAge::try_from(authorization.max_message_age_seconds)
        .map_err(|_| invalid("maxMessageAgeSeconds must be positive"))?;
    let settings = Settings { owner: &identity.owner, nonce: identity.nonce, cluster: "mainnet", window, maximum };
    let call = bunker::settings_call(&settings).map_err(invalid)?;
    let payer = payer(service, &authorization)?;
    let Some(signature) = signature else {
        return Ok(json!({ "kind": "sign", "text": call.text, "authorization": authorization }));
    };

    submit(service, &settings, &call, authorization.execution, payer, &signature).await
}

async fn submit(
    service: &Service,
    settings: &Settings<'_>,
    call: &bunker::BunkerCall,
    execution: Execution,
    payer: sdp_intents_spec::Address,
    signature: &str,
) -> Result<Value, ServiceError> {
    let signature = bs58::decode(signature)
        .into_vec()
        .ok()
        .and_then(|bytes| <[u8; 64]>::try_from(bytes).ok())
        .ok_or_else(|| invalid("signature must be a base58 Ed25519 signature"))?;
    if !solana_signature::Signature::from(signature).verify(&settings.owner.0, call.text.as_bytes()) {
        return Err(invalid("the signature does not authorize this settings change"));
    }

    let transaction = bunker::signed_transaction(call, &signature, &payer).map_err(invalid)?;
    let recent = service.chain.latest_blockhash().await?;
    let message = WireMessage::compile(&transaction, recent.blockhash, MessageVersion::V1, &[]).map_err(invalid)?;
    match execution {
        Execution::Relay { .. } => {
            let signature = crate::kora::configure_wallet(service, &message, settings, &signature).await?;

            Ok(json!({ "kind": "done", "signature": signature, "transaction": null }))
        }
        Execution::Wallet => Ok(json!({ "kind": "done", "signature": null, "transaction": {
            "version": 1, "messageBytes": base64(message.bytes()), "presigned": [],
            "lastValidBlockHeight": recent.last_valid_block_height.to_string() } })),
    }
}

fn payer(service: &Service, authorization: &SettingsAuthorization) -> Result<sdp_intents_spec::Address, ServiceError> {
    let explicit = authorization
        .payers
        .as_ref()
        .map(|payers| {
            sdp_intents_client::json::from_base58(&payers.fee)
                .ok_or_else(|| invalid("payers.fee is not a base58 address"))
        })
        .transpose()?;

    match authorization.execution {
        Execution::Wallet => explicit.ok_or_else(|| invalid("settings require payers.fee or relay execution")),
        Execution::Relay { .. } => {
            let payer = service.bunker_relay.as_ref().ok_or_else(|| invalid("local-kora is unavailable"))?.payer();
            if explicit.is_some_and(|explicit| explicit != payer) {
                return Err(invalid("payers.fee conflicts with the selected relay"));
            }

            Ok(payer)
        }
    }
}

fn invalid(error: impl core::fmt::Display) -> ServiceError {
    ServiceError::invalid_request(error.to_string())
}
