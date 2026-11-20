mod bunker;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::ServiceError;
use crate::Service;

pub(crate) use bunker::create;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Wallet {
    Bunker { address: String },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Execution {
    #[default]
    Wallet,
    Relay {
        relay: Relay,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Relay {
    #[serde(rename = "local-kora")]
    LocalKora,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Signer {
    owner: sdp_intents_spec::Address,
    execution: Execution,
    nonce: u64,
}

impl Signer {
    pub(crate) fn owner(&self) -> &sdp_intents_spec::Address {
        &self.owner
    }

    pub(crate) fn execution(&self) -> Execution {
        self.execution
    }

    pub(crate) fn nonce(&self) -> u64 {
        self.nonce
    }
}

pub(crate) fn take_wallet(request: &mut Value) -> Result<Option<Wallet>, ServiceError> {
    if request.get("signer").is_some() {
        return Err(ServiceError::invalid_request("use wallet: { address: <vault address>, type: bunker }"));
    }

    request
        .as_object_mut()
        .and_then(|fields| fields.shift_remove("wallet"))
        .map(serde_json::from_value)
        .transpose()
        .map_err(ServiceError::from)
}

pub(crate) fn take_execution(request: &mut Value) -> Result<Execution, ServiceError> {
    request
        .as_object_mut()
        .and_then(|fields| fields.shift_remove("execution"))
        .map(serde_json::from_value)
        .transpose()
        .map(Option::unwrap_or_default)
        .map_err(ServiceError::from)
}

pub(crate) async fn resolve(
    service: &Service,
    wallet: Option<&Wallet>,
    execution: Execution,
    request: &mut Value,
) -> Result<Option<Signer>, ServiceError> {
    let Some(Wallet::Bunker { address }) = wallet else {
        return match execution {
            Execution::Wallet => Ok(None),
            Execution::Relay { .. } => {
                Err(ServiceError::invalid_request("relay execution requires a supported wallet"))
            }
        };
    };
    let identity = bunker::identity(service, address).await?;
    crate::bunker::configure_request(request, &identity.owner)?;

    if let Execution::Relay { relay: Relay::LocalKora } = execution {
        let relay = service
            .bunker_relay
            .as_ref()
            .ok_or_else(|| ServiceError::not_found("relayDisabled", "local-kora is unavailable"))?;
        let payers = request
            .get_mut("payers")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| ServiceError::invalid_request("payers must be an object"))?;
        let fee = Value::String(sdp_intents_client::json::base58(&relay.payer()));

        if payers.get("fee").is_some_and(|chosen| chosen != &fee) {
            return Err(ServiceError::invalid_request("payers.fee conflicts with the selected relay"));
        }

        payers.insert("fee".to_owned(), fee);
    }

    Ok(Some(Signer { owner: identity.owner, execution, nonce: identity.nonce }))
}
