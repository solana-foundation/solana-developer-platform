//! A request whose `signer` is a bunker (`programs/bunker`): the loop of `intents` plans each step
//! with the bunker's vault as its signer, and asks the owner to sign the step's text. Then it builds
//! the transaction that carries that signature, for the fee payer to sign and send. The service
//! holds no key, and the bunker refuses any text but the one that its call renders.
//! `GET /v1/bunker/{owner}` names the owner's bunker and vault.

use base64::Engine as _;
use serde_json::{json, Value};

use sdp_intents_chain::Freshness;
use sdp_intents_client::bunker::{self, BunkerCall, BunkerState};
use sdp_intents_client::json::{base58, base64, instruction};
use sdp_intents_client::message::WireMessage;
use sdp_intents_client::MessageVersion;
use sdp_intents_planner::{AccountMeta, Instruction, Plan};
use sdp_intents_spec::{AccountRole, Address};

use crate::error::ServiceError;
use crate::intents::progress::TextStep;
use crate::Service;

const DEFAULT_CLUSTER: &str = "mainnet";

/// The owner's bunker: its account, its vault, and its nonce, which is `null` before `open`.
pub async fn of(service: &Service, owner: &str) -> Result<Value, ServiceError> {
    let owner = address(Some(&json!(owner)), "owner")?;
    let addresses = bunker::addresses(&owner).map_err(refused)?;
    let nonce = nonce(service, &addresses.bunker).await?;

    Ok(json!({
        "owner": base58(&owner),
        "bunker": base58(&addresses.bunker),
        "vault": base58(&addresses.vault),
        "nonce": nonce.map(|nonce| nonce.to_string()),
    }))
}

async fn nonce(service: &Service, bunker_account: &Address) -> Result<Option<u64>, ServiceError> {
    let account = service.chain.accounts(&[*bunker_account], Freshness::Live).await?.into_iter().next().flatten();

    account
        .map(|account| bunker::nonce(&account.data).ok_or_else(|| refused("the bunker's account is not a bunker")))
        .transpose()
}

/// The text that the owner signs for `plan`, whose signer input is the vault of the owner's bunker,
/// and the bunker's call that runs it. `request` names the cluster, which the text states.
pub(crate) async fn text_step(
    service: &Service,
    plan: &Plan,
    owner: &str,
    request: &Value,
) -> Result<TextStep, ServiceError> {
    let owner = address(Some(&json!(owner)), "signer.bunker")?;
    let addresses = bunker::addresses(&owner).map_err(refused)?;
    let [bunker_account, slot_hashes] = service
        .chain
        .accounts(&[addresses.bunker, bunker::SLOT_HASHES_SYSVAR], Freshness::Live)
        .await?
        .try_into()
        .map_err(|_| refused("the RPC answered another number of accounts"))?;
    let nonce = bunker_account
        .map(|account| bunker::nonce(&account.data).ok_or_else(|| refused("the bunker's account is not a bunker")))
        .transpose()?;
    let recent = slot_hashes
        .and_then(|account| bunker::RecentSlot::newest(&account.data))
        .ok_or_else(|| refused("the SlotHashes sysvar holds no slot"))?;
    let cluster = request.get("cluster").and_then(Value::as_str).unwrap_or(DEFAULT_CLUSTER);
    let state = BunkerState { owner: &owner, nonce, cluster, recent };
    let call = BunkerCall::from_plan(plan, &state).map_err(refused)?;

    Ok(TextStep {
        step: json!({
            "signer": base58(&owner),
            "text": call.text,
            "bunker": { "account": base58(&addresses.bunker), "vault": base58(&addresses.vault), "nonce": nonce.unwrap_or(0).to_string() },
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

/// The transaction that carries the owner's signature of the text in an Ed25519 instruction, then
/// the bunker's call. The bunker checks the text against the intent onchain, so no instruction is
/// in a segment that a verifier checks.
pub(crate) async fn signed_step(
    service: &Service,
    text: &TextStep,
    owner: &str,
    signature: &str,
    fee_payer: &str,
) -> Result<SignedStep, ServiceError> {
    let owner = address(Some(&json!(owner)), "signer.bunker")?;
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

    let transaction = bunker::signed_transaction(&call, &owner, &signature, &fee_payer).map_err(refused)?;
    let recent = service.chain.latest_blockhash().await?;
    let message = WireMessage::compile(&transaction, recent.blockhash, MessageVersion::V1, &[])
        .map_err(|error| refused(error.to_string()))?;
    let instructions: Vec<usize> = (0..transaction.instructions.len()).collect();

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
            "unverified": instructions,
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
    let accounts = value.get("accounts")?.as_array()?.iter().map(|meta| {
        let role = AccountRole::try_from(u8::try_from(meta.get("role")?.as_u64()?).ok()?).ok()?;

        Some(AccountMeta { address: decode(meta.get("address")?)?, role })
    });

    Some(Instruction {
        program: decode(value.get("programAddress")?)?,
        accounts: accounts.collect::<Option<Vec<_>>>()?,
        data: base64::engine::general_purpose::STANDARD.decode(value.get("data")?.as_str()?).ok()?,
    })
}

fn decode(value: &Value) -> Option<Address> {
    Some(Address(bs58::decode(value.as_str()?).into_vec().ok()?.try_into().ok()?))
}

fn address(value: Option<&Value>, name: &str) -> Result<Address, ServiceError> {
    value.and_then(decode).ok_or_else(|| ServiceError::invalid_request(format!("`{name}` is not a base58 address")))
}

fn refused(message: impl Into<String>) -> ServiceError {
    ServiceError::refused("bunker", message)
}
