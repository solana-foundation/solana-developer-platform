use serde::Deserialize;
use serde_json::{json, Value};

use sdp_intents_chain::Freshness;
use sdp_intents_client::bunker::{self, BUNKER_PROGRAM};
use sdp_intents_client::json::{base58, base64, from_base58};
use sdp_intents_client::message::{MessageVersion, WireMessage};
use sdp_intents_planner::{Account, Budget, Transaction};
use sdp_intents_spec::Address;

use super::{Execution, Relay};
use crate::{Service, ServiceError};

pub(super) struct Identity {
    pub owner: Address,
    pub nonce: u64,
}

pub(super) async fn identity(service: &Service, vault: &str) -> Result<Identity, ServiceError> {
    let vault =
        from_base58(vault).ok_or_else(|| ServiceError::invalid_request("wallet.address is not a base58 address"))?;
    let lookup = bunker::wallet_lookup_address(&vault).map_err(refused)?;
    let found = service.chain.accounts(&[lookup], Freshness::Live).await?;
    let lookup = found
        .first()
        .and_then(Option::as_ref)
        .filter(|account| account.owner == BUNKER_PROGRAM)
        .ok_or_else(|| refused("the vault has no registered bunker wallet lookup"))?;
    let owner = bunker::wallet_lookup_owner(&lookup.data).ok_or_else(|| refused("the wallet lookup is invalid"))?;
    let addresses = bunker::addresses(&owner).map_err(refused)?;

    if addresses.vault != vault {
        return Err(refused("the wallet lookup belongs to another vault"));
    }

    let found = service.chain.accounts(&[addresses.bunker], Freshness::Live).await?;
    let control = found
        .first()
        .and_then(Option::as_ref)
        .filter(|account| account.owner == BUNKER_PROGRAM)
        .ok_or_else(|| refused("the wallet has no bunker state"))?;

    if bunker::bunker_owner(&control.data) != Some(owner) {
        return Err(refused("the bunker state names another owner"));
    }

    let nonce = bunker::nonce(&control.data).ok_or_else(|| refused("the bunker nonce is invalid"))?;

    Ok(Identity { owner, nonce })
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum CreateWallet {
    Bunker {
        owner: String,
        #[serde(default)]
        execution: Execution,
        #[serde(default)]
        payers: Option<SetupPayers>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetupPayers {
    fee: String,
}

pub(crate) async fn create(service: &Service, body: &Value) -> Result<Value, ServiceError> {
    let CreateWallet::Bunker { owner, execution, payers } = serde_json::from_value(body.clone())?;
    let payer = setup_payer(service, execution, payers.as_ref())?;

    let owner = from_base58(&owner).ok_or_else(|| ServiceError::invalid_request("owner is not a base58 address"))?;
    let addresses = bunker::addresses(&owner).map_err(refused)?;
    let lookup_address = bunker::wallet_lookup_address(&addresses.vault).map_err(refused)?;
    let found = service.chain.accounts(&[lookup_address, addresses.bunker], Freshness::Live).await?;
    let state = registration(&owner, &found)?;
    if state == Registration::Ready {
        return Ok(
            json!({ "wallet": { "address": base58(&addresses.vault), "type": "bunker" }, "signature": null, "transaction": null }),
        );
    }

    let opened = state == Registration::LookupMissing;
    let setup = setup_transaction(service, payer, &owner, opened).await?;
    let result = match execution {
        Execution::Wallet => SetupResult {
            signature: None,
            transaction: Some(json!({
                "version": setup.message.version().json(),
                "messageBytes": base64(setup.message.bytes()),
                "lastValidBlockHeight": setup.last_valid_block_height.to_string(),
                "presigned": [],
            })),
        },
        Execution::Relay { .. } => SetupResult {
            signature: Some(crate::kora::register_wallet(service, &setup.message, &owner, opened).await?),
            transaction: None,
        },
    };

    if let Some(signature) = &result.signature {
        let registered = service
            .chain
            .accounts_after_write(&[lookup_address, addresses.bunker])
            .await
            .map_err(|error| ServiceError::confirmed_read(signature, error))?;
        if registration(&owner, &registered)? != Registration::Ready {
            return Err(refused("the confirmed registration has no wallet accounts"));
        }
    }

    Ok(
        json!({ "wallet": { "address": base58(&addresses.vault), "type": "bunker" }, "signature": result.signature, "transaction": result.transaction }),
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Registration {
    Ready,
    LookupMissing,
    BunkerMissing,
}

fn registration(owner: &Address, found: &[Option<Account>]) -> Result<Registration, ServiceError> {
    let [lookup, control] = found else { return Err(refused("the RPC returned another account count")) };
    if control
        .as_ref()
        .is_some_and(|control| control.owner != BUNKER_PROGRAM || bunker::bunker_owner(&control.data) != Some(*owner))
    {
        return Err(refused("the existing bunker state is invalid"));
    }

    match (lookup, control) {
        (Some(lookup), Some(_)) => {
            if lookup.owner != BUNKER_PROGRAM || bunker::wallet_lookup_owner(&lookup.data) != Some(*owner) {
                return Err(refused("the existing wallet lookup is invalid"));
            }

            Ok(Registration::Ready)
        }
        (Some(_), None) => Err(refused("the wallet lookup has no bunker state")),
        (None, Some(_)) => Ok(Registration::LookupMissing),
        (None, None) => Ok(Registration::BunkerMissing),
    }
}

struct SetupResult {
    signature: Option<String>,
    transaction: Option<Value>,
}

struct WalletSetup {
    message: WireMessage,
    last_valid_block_height: u64,
}

async fn setup_transaction(
    service: &Service,
    payer: Address,
    owner: &Address,
    opened: bool,
) -> Result<WalletSetup, ServiceError> {
    let transaction = Transaction {
        fee_payer: payer,
        priority_fee_lamports: 0,
        budget: Budget {
            compute_unit_limit: 200_000,
            heap_size: 32 * 1024,
            loaded_accounts_data_size_limit: 1_000_000,
        },
        instructions: bunker::wallet_registration(&payer, owner, opened).map_err(refused)?,
    };
    let recent = service.chain.latest_blockhash().await?;
    let message = WireMessage::compile(&transaction, recent.blockhash, MessageVersion::V1, &[]).map_err(refused)?;

    Ok(WalletSetup { message, last_valid_block_height: recent.last_valid_block_height })
}

fn setup_payer(service: &Service, execution: Execution, payers: Option<&SetupPayers>) -> Result<Address, ServiceError> {
    match execution {
        Execution::Wallet => payers
            .and_then(|payers| from_base58(&payers.fee))
            .ok_or_else(|| ServiceError::invalid_request("wallet setup requires payers.fee or relay execution")),
        Execution::Relay { relay: Relay::LocalKora } => {
            let payer = service
                .bunker_relay
                .as_ref()
                .ok_or_else(|| ServiceError::not_found("relayDisabled", "local-kora is unavailable"))?
                .payer();
            if payers.is_some_and(|payers| from_base58(&payers.fee) != Some(payer)) {
                return Err(ServiceError::invalid_request("payers.fee conflicts with the selected relay"));
            }

            Ok(payer)
        }
    }
}

fn refused(error: impl core::fmt::Display) -> ServiceError {
    ServiceError::refused("wallet", error.to_string())
}
