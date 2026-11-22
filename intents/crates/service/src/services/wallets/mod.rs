mod bunker;
pub(crate) mod settings;

use serde::{Deserialize, Serialize};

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
    maximum: sdp_intents_client::bunker::MessageAge,
}

impl Signer {
    pub(crate) fn owner(&self) -> &sdp_intents_spec::Address {
        &self.owner
    }

    pub(crate) fn execution(&self) -> Execution {
        self.execution
    }

    pub(crate) fn maximum(&self) -> sdp_intents_client::bunker::MessageAge {
        self.maximum
    }

    pub(crate) fn nonce(&self) -> u64 {
        self.nonce
    }
}

pub(crate) async fn resolve(
    service: &Service,
    wallet: Option<&Wallet>,
    execution: Execution,
    request: &mut crate::requests::plan::PlanRequest,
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
    crate::bunker::configure_request(request, &identity.owner, identity.maximum)?;

    if let Execution::Relay { relay: Relay::LocalKora } = execution {
        let relay = service
            .bunker_relay
            .as_ref()
            .ok_or_else(|| ServiceError::not_found("relayDisabled", "local-kora is unavailable"))?;
        let payers = request.payers.get_or_insert_default();
        let fee = sdp_intents_client::json::base58(&relay.payer());
        if payers.fee.as_ref().is_some_and(|chosen| chosen != &fee) {
            return Err(ServiceError::invalid_request("payers.fee conflicts with the selected relay"));
        }

        payers.fee = Some(fee);
    }

    Ok(Some(Signer { owner: identity.owner, execution, nonce: identity.nonce, maximum: identity.maximum }))
}
