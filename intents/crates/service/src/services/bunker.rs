//! The wallet resolver supplies the bunker's authority from chain state.
//! Each step requests the authority's text signature. The service then builds the transaction.
//! Relay execution submits through the configured relay. Wallet execution returns the transaction for the fee payer.

use serde_json::{json, Value};

use sdp_intents_chain::Freshness;
use sdp_intents_client::bunker::{self, BunkerCall, BunkerState};
use sdp_intents_client::json::{base58, base64, from_base58, instruction};
use sdp_intents_client::message::WireMessage;
use sdp_intents_client::remote;
use sdp_intents_client::MessageVersion;
use sdp_intents_planner::{Instruction, Plan};
use sdp_intents_spec::Address;

use crate::error::ServiceError;
use crate::intents::progress::TextStep;
use crate::Service;

const DEFAULT_CLUSTER: &str = "mainnet";

/// The owner's bunker: its account, its vault, and its nonce, which is `null` before `open`.
pub async fn of(service: &Service, owner: &str) -> Result<Value, ServiceError> {
    let owner = address(Some(&json!(owner)), "owner")?;
    let addresses = bunker::addresses(&owner).map_err(refused)?;
    let lookup = bunker::wallet_lookup_address(&addresses.vault).map_err(refused)?;
    let found = service.chain.accounts(&[addresses.bunker, lookup], Freshness::Live).await?;
    let [account, lookup] = found.as_slice() else {
        return Err(refused("the RPC returned another account count"));
    };
    let nonce = account
        .as_ref()
        .map(|account| bunker::nonce(&account.data).ok_or_else(|| refused("the bunker's account is not a bunker")))
        .transpose()?;

    Ok(json!({
        "owner": base58(&owner),
        "bunker": base58(&addresses.bunker),
        "vault": base58(&addresses.vault),
        "book": base58(&sdp_intents_registry_client::labels_address(&addresses.vault, "").map_err(|error| refused(error.to_string()))?),
        "maxMessageAgeSeconds": lookup.as_ref().map(|lookup| bunker::wallet_maximum(&lookup.data).ok_or_else(|| refused("the wallet policy is invalid"))).transpose()?.unwrap_or(bunker::MessageAge::DEFAULT).seconds(),
        "nonce": nonce.map(|nonce| nonce.to_string()),
        "walletRegistered": lookup.as_ref().is_some_and(|lookup| lookup.owner == bunker::BUNKER_PROGRAM
            && bunker::wallet_lookup_owner(&lookup.data) == Some(owner)),
        "relay": service.bunker_relay.as_ref().map(|relay| relay.quote()),
    }))
}

/// Bunker requests use the vault's book and fund rent from the vault unless another payer is explicit.
pub(crate) fn configure_request(
    request: &mut crate::requests::plan::PlanRequest,
    owner: &Address,
    maximum: bunker::MessageAge,
) -> Result<(), ServiceError> {
    let vault = bunker::addresses(owner).map_err(refused)?.vault;
    let book = sdp_intents_registry_client::labels_address(&vault, "").map_err(|error| refused(error.to_string()))?;
    let options = request.options.get_or_insert_default();
    let age = options
        .valid_for_seconds
        .get_or_insert(crate::requests::plan::JsonInteger::Number(u64::from(maximum.seconds())));
    if age.number()? > u64::from(maximum.seconds()) {
        return Err(refused("validForSeconds exceeds the wallet's maximum message lifetime"));
    }

    request.labels.get_or_insert_with(|| base58(&book));
    request.payers.get_or_insert_default().rent.get_or_insert_with(|| base58(&vault));

    Ok(())
}

/// The text that the owner signs for `plan`, whose signer input is the vault of the owner's bunker,
/// and the bunker's call that runs it. `request` names the cluster, which the text states.
pub(crate) async fn text_step(
    service: &Service,
    plan: &Plan,
    signer: &crate::wallets::Signer,
    request: &crate::requests::plan::PlanRequest,
) -> Result<TextStep, ServiceError> {
    let owner = signer.owner();
    let addresses = bunker::addresses(owner).map_err(refused)?;
    let issued_at = now(service).await?;
    let nonce = signer.nonce();
    let cluster = request.cluster.as_deref().unwrap_or(DEFAULT_CLUSTER);
    let state = BunkerState { owner, nonce: Some(nonce), cluster, issued_at, maximum: signer.maximum() };
    let relay = match signer.execution() {
        crate::wallets::Execution::Wallet => None,
        crate::wallets::Execution::Relay { .. } => {
            Some(service.bunker_relay.as_ref().ok_or_else(|| refused("the selected relay is unavailable"))?)
        }
    };
    let fee = relay.map(|relay| relay.fee());
    if let Some(relay) = relay {
        if plan.transaction.fee_payer != relay.payer() {
            return Err(refused("a relayed bunker plan names Kora's signer as payers.fee"));
        }
    }
    let tokens = match fee {
        Some(fee) if fee.mint != Address([0; 32]) => {
            let mint = service
                .chain
                .accounts(&[fee.mint], Freshness::Live)
                .await?
                .into_iter()
                .next()
                .flatten()
                .ok_or_else(|| refused("the relay fee mint does not exist"))?;
            let ata = |owner: &Address| {
                sdp_intents_engine::associated_token_account(owner, &fee.mint, &mint.owner)
                    .ok_or_else(|| refused("the relay fee has no associated token account"))
            };
            Some(bunker::RelayTokenAccounts {
                source: ata(&addresses.vault)?,
                destination: ata(&fee.recipient)?,
                token_program: mint.owner,
            })
        }
        _ => None,
    };
    let call = BunkerCall::from_plan_with_fee(plan, &state, fee.as_ref(), tokens.as_ref()).map_err(refused)?;

    Ok(TextStep {
        step: json!({
            "signer": base58(owner),
            "text": call.text,
            "bunker": { "account": base58(&addresses.bunker), "vault": base58(&addresses.vault), "nonce": nonce.to_string() },
            "display": plan.intents.iter().map(|intent| intent.display.clone()).collect::<Vec<_>>(),
        }),
        call: call_json(&call),
        expires_at: call.expires_at,
    })
}

/// The transaction that runs a signed text, for the fee payer to sign and send.
pub(crate) struct SignedStep {
    pub json: Value,
    pub last_valid_block_height: u64,
}

/// The registry verifies the text signature against the compact invocation. The payer signs only the outer transaction.
pub(crate) async fn signed_step(
    service: &Service,
    text: &TextStep,
    owner: &Address,
    signature: &str,
    fee_payer: &str,
) -> Result<SignedStep, ServiceError> {
    let fee_payer = address(Some(&json!(fee_payer)), "payers.fee")?;
    let call = call_of(&text.call)?;
    let signature: [u8; 64] = bs58::decode(signature)
        .into_vec()
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| ServiceError::invalid_request("the text's signature is not a base58 Ed25519 signature"))?;

    if !solana_signature::Signature::from(signature).verify(&owner.0, call.text.as_bytes()) {
        return Err(refused("the signature is not the owner's signature of the text"));
    }

    let transaction = bunker::signed_transaction(&call, &signature, &fee_payer).map_err(refused)?;
    let recent = service.chain.latest_blockhash().await?;
    let message = WireMessage::compile(&transaction, recent.blockhash, MessageVersion::V1, &[])
        .map_err(|error| refused(error.to_string()))?;
    Ok(SignedStep {
        json: json!({
            "message": call.text,
            "transaction": {
                "version": message.version().json(),
                "messageBytes": base64(message.bytes()),
                "lastValidBlockHeight": recent.last_valid_block_height.to_string(),
                "presigned": [],
            },
            "checkedBy": "bunker",
        }),
        last_valid_block_height: recent.last_valid_block_height,
    })
}

fn call_json(call: &BunkerCall) -> Value {
    json!({
        "text": call.text,
        "expiresAt": call.expires_at.to_string(),
        "computeUnitLimit": call.compute_unit_limit,
        "loadedAccountsDataSizeLimit": call.loaded_accounts_data_size_limit,
        "instructions": call.instructions.iter().map(instruction).collect::<Vec<_>>(),
    })
}

fn call_of(value: &Value) -> Result<BunkerCall, ServiceError> {
    let bad = || ServiceError::invalid_request("`call` is not a call that `prepare` answered");
    let number = |key: &str| value.get(key).and_then(Value::as_u64).and_then(|number| u32::try_from(number).ok());
    let instructions = value.get("instructions").and_then(Value::as_array).ok_or_else(bad)?;

    Ok(BunkerCall {
        text: value.get("text").and_then(Value::as_str).ok_or_else(bad)?.to_owned(),
        expires_at: value
            .get("expiresAt")
            .and_then(Value::as_str)
            .and_then(|text| text.parse().ok())
            .ok_or_else(bad)?,
        compute_unit_limit: number("computeUnitLimit").ok_or_else(bad)?,
        loaded_accounts_data_size_limit: number("loadedAccountsDataSizeLimit").ok_or_else(bad)?,
        instructions: instructions.iter().map(instruction_of).collect::<Option<Vec<_>>>().ok_or_else(bad)?,
    })
}

/// An instruction in the shape that [`instruction`] writes.
pub(crate) fn instruction_of(value: &Value) -> Option<Instruction> {
    remote::instruction(value).ok()
}

fn address(value: Option<&Value>, name: &str) -> Result<Address, ServiceError> {
    value
        .and_then(Value::as_str)
        .and_then(from_base58)
        .ok_or_else(|| ServiceError::invalid_request(format!("`{name}` is not a base58 address")))
}

fn refused(message: impl Into<String>) -> ServiceError {
    ServiceError::refused("bunker", message)
}

pub(crate) async fn now(service: &Service) -> Result<u64, ServiceError> {
    let clock =
        Address(solana_address::Address::from_str_const("SysvarC1ock11111111111111111111111111111111").to_bytes());
    let accounts = service.chain.accounts(&[clock], Freshness::Live).await?;
    let bytes = accounts
        .first()
        .and_then(Option::as_ref)
        .and_then(|clock| clock.data.get(32..40))
        .and_then(|bytes| bytes.first_chunk::<8>())
        .ok_or_else(|| refused("the Clock sysvar is invalid"))?;

    u64::try_from(i64::from_le_bytes(*bytes)).map_err(|_| refused("the Clock sysvar time is invalid"))
}
